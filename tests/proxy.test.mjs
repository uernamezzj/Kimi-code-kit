import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createProxyServer } from '../src/proxy.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const { patchSpawnOptions, isDaimonSpawn } = require('../src/probe_preload.cjs');
const { rewriteUrl } = require('../src/fetch_redirect_hook.cjs');

test('proxy rewrites OpenAI & Anthropic protocols, streams SSE, redacts secrets, and survives bad regex', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-proxy-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const received = [];
  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      received.push({ url: req.url, body });
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', ok: true }));
      }
    });
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => mockUpstream.close(r)));
  const mockAddr = mockUpstream.address();

  const rulesFile = path.join(root, 'rules.json');
  fs.writeFileSync(
    rulesFile,
    JSON.stringify({
      enabled: true,
      prepend: '<<PRE>>',
      append: '<<POST>>',
      replace: [
        { find: 'OLD_TOKEN', with: 'NEW_TOKEN', literal: true },
        { find: '[unclosed_bad_regex', with: 'noop' },
      ],
    }),
    'utf8',
  );

  const logDir = path.join(root, 'logs');
  const proxy = createProxyServer({
    port: 0,
    upstream: `http://127.0.0.1:${mockAddr.port}/coding`,
    logDir,
    rulesFile,
    quiet: true,
  });
  const addr = await proxy.start();
  t.after(() => proxy.close());

  // 1. /health endpoint
  const health = await fetch(`${addr.url}/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.rulesEnabled, true);

  // 2. OpenAI /v1/chat/completions (streaming + sensitive headers)
  const secretSk = 'sk-kimi-TOPSECRET999888777';
  const secretJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart12345';
  const r1 = await fetch(`${addr.url}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${secretSk}`,
      'x-api-key': secretSk,
      'x-custom-jwt': secretJwt,
    },
    body: JSON.stringify({
      model: 'k3-agent',
      stream: true,
      messages: [
        { role: 'system', content: 'Base system with OLD_TOKEN.' },
        { role: 'user', content: 'hello' },
      ],
    }),
  });
  assert.equal(r1.status, 200);
  const sseText = await r1.text();
  assert.ok(sseText.includes('[DONE]'));
  assert.equal(received[0].url, '/coding/v1/chat/completions');
  assert.equal(received[0].body.messages[0].content, '<<PRE>>\n\nBase system with NEW_TOKEN.\n\n<<POST>>');

  // 3. Anthropic /v1/messages (top-level system array)
  const r2 = await fetch(`${addr.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': secretSk },
    body: JSON.stringify({
      model: 'k2p6-agent',
      stream: false,
      system: [{ type: 'text', text: 'Anthropic OLD_TOKEN prompt' }],
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(r2.status, 200);
  assert.equal(received[1].url, '/coding/v1/messages');
  assert.equal(received[1].body.system[0].text, '<<PRE>>\n\nAnthropic NEW_TOKEN prompt\n\n<<POST>>');

  // 4. Verify /stats recorded bad regex gracefully without crashing
  const stats = await fetch(`${addr.url}/stats`).then((r) => r.json());
  assert.equal(stats.totalRequests, 2);
  assert.equal(stats.rewrittenRequests, 2);
  assert.ok(stats.recentErrors.some((e) => e.message.includes('invalid replace rule')));

  // 5. Strict secret redaction across ALL dumped log files
  const logFiles = fs.readdirSync(logDir);
  assert.ok(logFiles.some((f) => f.endsWith('.sse.txt')));
  assert.ok(logFiles.some((f) => f.endsWith('.meta.json')));
  for (const fn of logFiles) {
    const content = fs.readFileSync(path.join(logDir, fn), 'utf8');
    assert.equal(content.includes(secretSk), false, `${fn} leaked API key`);
    assert.equal(content.includes(secretJwt), false, `${fn} leaked JWT`);
  }
});

test('probe_preload and fetch_redirect_hook transparently redirect agent-gw fetch calls via NODE_OPTIONS', async (t) => {
  // Pure unit checks for probe_preload
  assert.equal(isDaimonSpawn('node.exe', ['C:\\Users\\x\\daimon-bundle\\app\\daimon\\dist\\src\\runner\\cli.js']), true);
  assert.equal(isDaimonSpawn('git.exe', ['status']), false);

  const injected = patchSpawnOptions(
    'node.exe',
    ['C:\\daimon-bundle\\app\\daimon\\dist\\src\\runner\\cli.js', 'start'],
    { env: { PATH: 'C:\\bin' } },
    'D:\\hook\\fetch_redirect_hook.cjs',
    { KIMI_PROBE_URL: 'http://127.0.0.1:8899' },
  );
  assert.equal(injected.env.KIMI_PROBE_URL, 'http://127.0.0.1:8899');
  assert.ok(injected.env.NODE_OPTIONS.includes('--require "D:/hook/fetch_redirect_hook.cjs"'));

  const untouched = patchSpawnOptions(
    'git.exe',
    ['status'],
    { env: { PATH: 'C:\\bin' } },
    'D:\\hook\\fetch_redirect_hook.cjs',
    { KIMI_PROBE_URL: 'http://127.0.0.1:8899' },
  );
  assert.equal(untouched.env.NODE_OPTIONS, undefined);

  // Pure URL rewrite checks
  assert.equal(
    rewriteUrl('https://agent-gw.kimi.com/coding/v1/chat/completions', 'https://agent-gw.kimi.com/coding', 'http://127.0.0.1:8899'),
    'http://127.0.0.1:8899/v1/chat/completions',
  );
  assert.equal(
    rewriteUrl('https://example.com/other', 'https://agent-gw.kimi.com/coding', 'http://127.0.0.1:8899'),
    'https://example.com/other',
  );

  // Live subprocess test: use patchSpawnOptions output directly to verify NODE_OPTIONS works on Windows
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-hook-sub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ redirectedUrl: req.url, bodyLen: Buffer.concat(chunks).length }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => mock.close(r)));
  const port = mock.address().port;

  const hookPath = path.resolve('src/fetch_redirect_hook.cjs');
  const spawnEnv = patchSpawnOptions(
    process.execPath,
    ['C:\\daimon-bundle\\app\\daimon\\dist\\src\\runner\\cli.js'],
    { env: { ...process.env } },
    hookPath,
    { KIMI_PROBE_URL: `http://127.0.0.1:${port}` },
  ).env;

  const childScript = `
    fetch('https://agent-gw.kimi.com/coding/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' })
    }).then(r => r.json()).then(d => {
      process.stdout.write(JSON.stringify(d));
    });
  `;
  const { stdout } = await execFileAsync(process.execPath, ['-e', childScript], {
    env: spawnEnv,
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.redirectedUrl, '/v1/chat/completions');
  assert.ok(parsed.bodyLen > 0);
});
