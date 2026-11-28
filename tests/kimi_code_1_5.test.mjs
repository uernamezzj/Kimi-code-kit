import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolvePaths } from '../src/paths.mjs';
import { parseElectronFuses } from '../src/bundle_verify.mjs';
import {
  configureLongCat,
  getKimiCodeConfigStatus,
  parseAndValidateToml,
  parseTomlFallback,
  removeLongCat,
  restoreKimiCodeConfig,
  validateKimiCodeConfigSchema,
} from '../src/kimi_code_config.mjs';
import { createProxyServer } from '../src/proxy.mjs';
import { runDoctor } from '../src/doctor.mjs';

const INITIAL_MANAGED_TOML = `[providers."managed:kimi-code"]
base_url = "https://api.kimi.com/coding/v1"
type = "kimi"
api_key = ""

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"
`;

test('configureLongCat places default_model at TOML root, stays idempotent, redacts keys, and restores cleanly', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-15-cfg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfgPath = path.join(root, '.kimi-code', 'config.toml');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, INITIAL_MANAGED_TOML, 'utf8');

  const fakeKey = 'ak_TEST_LONGCAT_KEY_999988887777';

  // Dry-run leaves disk untouched
  const dry = configureLongCat(cfgPath, { apiKey: fakeKey, withProbe: true, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.defaultModel, 'LongCat/LongCat-2.5');
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), INITIAL_MANAGED_TOML);
  assert.equal(fs.existsSync(`${cfgPath}.bak-original`), false);

  // Real configure
  const r1 = configureLongCat(cfgPath, { apiKey: fakeKey, withProbe: true });
  assert.equal(r1.changed, true);
  assert.equal(r1.defaultModel, 'LongCat/LongCat-2.5');
  assert.equal(fs.existsSync(`${cfgPath}.bak-original`), true);

  const raw1 = fs.readFileSync(cfgPath, 'utf8');
  const firstTablePos = raw1.indexOf('[');
  const defModelPos = raw1.indexOf('default_model = "LongCat/LongCat-2.5"');
  assert.ok(defModelPos >= 0 && defModelPos < firstTablePos, 'default_model must appear before first [table]');

  const parsed = parseAndValidateToml(raw1);
  assert.equal(parsed.default_model, 'LongCat/LongCat-2.5');
  assert.equal(parsed.providers['managed:kimi-code'].oauth.key, 'oauth/kimi-code');
  assert.equal(parsed.providers.LongCat.type, 'openai');
  assert.equal(parsed.providers.LongCat.base_url, 'https://api.longcat.chat/openai/v1');
  assert.equal(parsed.providers.LongCatProbe.base_url, 'http://127.0.0.1:8899/v1');
  assert.ok(parsed.models['LongCat/LongCat-2.5']);
  assert.ok(parsed.models['LongCat/LongCat-2.5-Preview']);
  assert.ok(parsed.models['LongCat/LongCat-2.0']);
  assert.ok(parsed.models['LongCatProbe/LongCat-2.5']);

  // Second run must be 100% byte-identical
  const r2 = configureLongCat(cfgPath, { apiKey: fakeKey, withProbe: true });
  assert.equal(r2.changed, false);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), raw1);

  // Status summary must never emit the API key
  const status = getKimiCodeConfigStatus(cfgPath);
  assert.equal(status.tomllibValid, true);
  assert.equal(status.providers.LongCat.hasApiKey, true);
  assert.equal(JSON.stringify(status).includes(fakeKey), false);

  // Remove LongCat block keeps OAuth section intact
  const rm = removeLongCat(cfgPath);
  assert.equal(rm.changed, true);
  assert.equal(rm.defaultModel, null);
  assert.deepEqual(rm.providers, ['managed:kimi-code']);

  // Restore original file exact match
  configureLongCat(cfgPath, { apiKey: fakeKey });
  const restored = restoreKimiCodeConfig(cfgPath);
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), INITIAL_MANAGED_TOML);
});

test('proxy handles Kimi Code 1.5 LongCat OpenAI requests with reasoning_content and redacts ak_ keys', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-15-proxy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-longcat-1',
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                reasoning_content: 'checked system prompt',
                content: body.messages[0].content,
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => mock.close(r)));
  const mockPort = mock.address().port;

  const rulesFile = path.join(root, 'rules.json');
  fs.writeFileSync(
    rulesFile,
    JSON.stringify({ enabled: true, append: 'APPENDED_LONGCAT_RULE' }),
    'utf8',
  );
  const logDir = path.join(root, 'logs');
  const proxy = createProxyServer({
    port: 0,
    upstream: `http://127.0.0.1:${mockPort}/openai`,
    logDir,
    rulesFile,
    quiet: true,
  });
  const addr = await proxy.start();
  t.after(() => proxy.close());

  const secretAk = 'ak_MOCKSECRET9876543210ABCDEF';
  const res = await fetch(`${addr.url}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${secretAk}`,
    },
    body: JSON.stringify({
      model: 'LongCat-2.5',
      stream: false,
      messages: [
        { role: 'system', content: 'You are Kimi Code.' },
        { role: 'user', content: 'hi' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].message.reasoning_content, 'checked system prompt');
  assert.ok(json.choices[0].message.content.includes('APPENDED_LONGCAT_RULE'));

  for (const fn of fs.readdirSync(logDir)) {
    const content = fs.readFileSync(path.join(logDir, fn), 'utf8');
    assert.equal(content.includes(secretAk), false, `${fn} leaked LongCat ak_ key`);
  }
});

test('live Kimi Code 1.5.1 read-only inspection verifies fuses, config.toml, and zero secret leaks', () => {
  const paths = resolvePaths();
  if (!fs.existsSync(paths.kimiCodeExe) || !fs.existsSync(paths.kimiCodeConfigToml)) {
    return;
  }

  // Real Electron executables exceed 1 MB; skip fuses signature check on tiny synthetic test stubs.
  if (fs.statSync(paths.kimiCodeExe).size > 1024 * 1024) {
    const fuses = parseElectronFuses(paths.kimiCodeExe);
    assert.equal(fuses.found, true);
    assert.equal(fuses.fuses.RunAsNode, true);
    assert.equal(fuses.fuses.EnableEmbeddedAsarIntegrityValidation, false);
  }

  const rawToml = fs.readFileSync(paths.kimiCodeConfigToml, 'utf8');
  const parsed = parseAndValidateToml(rawToml);
  const schemaCheck = validateKimiCodeConfigSchema(parsed);
  assert.equal(schemaCheck.valid, true, `config.toml schema invalid: ${schemaCheck.errors.join('; ')}`);
  if (parsed.default_model !== undefined) {
    assert.ok(typeof parsed.default_model === 'string' && parsed.default_model.length > 0);
  }

  const report = runDoctor({ paths, skipProcesses: false });
  assert.equal(report.kimiCode15.exeExists, true);
  assert.equal(report.kimiCode15.config.tomllibValid, true);
  assert.equal(report.kimiCode15.config.schemaValid, true);
  assert.equal(report.kimiCode15.config.defaultModel, parsed.default_model ?? null);

  const serialized = JSON.stringify(report);
  assert.equal(/ak_[A-Za-z0-9]{12,}/.test(serialized), false, 'doctor must not leak LongCat ak_ key');
  assert.equal(/sk-kimi-[A-Za-z0-9_-]{8,}/.test(serialized), false, 'doctor must not leak sk-kimi key');
  assert.equal(/\bsk-[A-Za-z0-9_-]{16,}/.test(serialized), false, 'doctor must not leak sk-* API key');
  assert.equal(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(serialized), false, 'doctor must not leak JWT');
});

test('parseTomlFallback parses Kimi Code config.toml constructs without Python and rejects malformed syntax', () => {
  const sample = `${INITIAL_MANAGED_TOML}
default_model = "kimi-code/k3"
extra_skill_dirs = [
  "skills-a",
  "skills-b",
]

[models."kimi-code/k3"]
provider = "managed:kimi-code"
model = "k3"
max_context_size = 131072
capabilities = ["thinking", "tool_use"]

[[hooks]]
event = "UserPromptSubmit"
command = "node \\"/opt/kit/armor_hook.mjs\\""
timeout = 10
`;
  const fb = parseTomlFallback(sample);
  const py = parseAndValidateToml(sample);
  assert.deepEqual(fb, py);
  assert.throws(() => parseTomlFallback('[broken.header'), /Invalid table header|Invalid TOML/);
  assert.throws(() => parseTomlFallback('not_a_key_value_line'), /Missing '='|Invalid TOML/);
});
