import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePaths, sha256 } from '../src/paths.mjs';
import {
  TEMPLATE_VARIABLES,
  applySystemMd,
  backupSystemMd,
  extractBuiltinPromptsFromAsar,
  inspectSystemMd,
  removeSystemMdBlock,
  renderSystemMdPreview,
  restoreSystemMd,
} from '../src/system_md.mjs';
import {
  AGENT_PRIORITIES,
  discoverAgentProfiles,
  parseAgentProfile,
  scaffoldAgentProfile,
} from '../src/custom_agents.mjs';
import {
  CONFIG_HOOK_EVENTS,
  evaluateHookOutput,
  runHookDryTest,
  validateHooksConfig,
} from '../src/hooks_ext.mjs';
import {
  configureDeepSeek,
  configureLongCat,
  getKimiCodeConfigStatus,
  parseAndValidateToml,
  removeDeepSeek,
  removeLongCat,
  validateKimiCodeConfigSchema,
} from '../src/kimi_code_config.mjs';
import { inspectWire, resolveWirePath } from '../src/wire.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('system_md.mjs extracts 5 built-in templates from app.asar and manages SYSTEM.md idempotently', (t) => {
  const paths = resolvePaths();
  assert.equal(TEMPLATE_VARIABLES.length, 20);

  let extracted = null;
  if (fs.existsSync(paths.kimiCodeAsar)) {
    extracted = extractBuiltinPromptsFromAsar(paths.kimiCodeAsar);
    assert.ok(extracted.controllerFile.startsWith('out/controller-'));
    for (const key of [
      'mainTemplate',
      'codingSection',
      'deliveringWorkSection',
      'deliveringWorkReadOnlySection',
      'projectInfoSection',
    ]) {
      assert.ok(typeof extracted.templates[key] === 'string' && extracted.templates[key].length > 100, `missing ${key}`);
    }
    assert.ok(extracted.templates.mainTemplate.includes('${product_name}'));
    assert.ok(extracted.templates.mainTemplate.includes('# Tool use'));
    assert.ok(extracted.templates.mainTemplate.includes('# Risky actions'));
    assert.ok(extracted.templates.mainTemplate.includes('# Environment'));
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-sysmd-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sysPath = path.join(root, 'SYSTEM.md');

  // Empty or whitespace SYSTEM.md is disabled per ode()
  fs.writeFileSync(sysPath, '   \n\n', 'utf8');
  assert.equal(inspectSystemMd(sysPath).mode, 'disabled');

  // Clean up and start fresh with extend mode preserving ${base_prompt}
  fs.unlinkSync(sysPath);
  const dry = applySystemMd(sysPath, { mode: 'extend', blockId: 'team', content: '- Always verify tests.', dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.usesBasePrompt, true);
  assert.equal(fs.existsSync(sysPath), false);

  const r1 = applySystemMd(sysPath, { mode: 'extend', blockId: 'team', content: '- Always verify tests.' });
  assert.equal(r1.changed, true);
  assert.equal(r1.usesBasePrompt, true);
  const afterR1 = fs.readFileSync(sysPath, 'utf8');
  assert.ok(afterR1.startsWith('${base_prompt}'));
  assert.ok(afterR1.includes('<!-- kimicode-ext:team:begin -->'));

  // Idempotent second apply
  const r2 = applySystemMd(sysPath, { mode: 'extend', blockId: 'team', content: '- Always verify tests.' });
  assert.equal(r2.changed, false);
  assert.equal(fs.readFileSync(sysPath, 'utf8'), afterR1);

  // Render preview expands ${base_prompt}, ${os}, and ${cwd}
  const preview = renderSystemMdPreview(afterR1, {
    builtinTemplates: extracted
      ? extracted.templates
      : { mainTemplate: '# Builtin\n${product_name}\n# Risky actions\n${cwd}\n' },
    vars: { cwd: 'D:/demo/repo', agents_md: 'Use Vitest.' },
  });
  assert.equal(preview.includes('${base_prompt}'), false);
  assert.ok(preview.includes('D:/demo/repo'));
  assert.ok(preview.includes('# Risky actions'));
  assert.ok(preview.includes('- Always verify tests.'));

  // Lock original baseline after setting user custom content, then test replace & restore
  fs.writeFileSync(sysPath, '${base_prompt}\n\n# User Original Rule\n', 'utf8');
  const b1 = backupSystemMd(sysPath);
  assert.equal(b1.kind, 'bak-original');

  const rep = applySystemMd(sysPath, { mode: 'replace', content: '# Minimal Custom Agent\nOnly answer concisely.' });
  assert.equal(rep.usesBasePrompt, false);
  assert.ok(rep.warnings.length >= 2);

  const restored = restoreSystemMd(sysPath);
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(sysPath, 'utf8'), '${base_prompt}\n\n# User Original Rule\n');

  // Remove managed block from extend mode
  const sysExtend = path.join(root, 'SYSTEM-ext.md');
  applySystemMd(sysExtend, { mode: 'extend', blockId: 'only', content: '- Rule 1' });
  const rm1 = removeSystemMdBlock(sysExtend, 'only');
  assert.equal(rm1.onlyBasePromptRemaining, true);
  assert.equal(rm1.deleted, false);
  const rm2 = removeSystemMdBlock(sysExtend, 'other');
  assert.equal(rm2.changed, false);
  applySystemMd(sysExtend, { mode: 'extend', blockId: 'only', content: '- Rule 1' });
  const rmDel = removeSystemMdBlock(sysExtend, 'only', { deleteIfEmpty: true });
  assert.equal(rmDel.deleted, true);
  assert.equal(fs.existsSync(sysExtend), false);
});

test('custom_agents.mjs enforces zo() frontmatter rules, 6-level qo priorities, and recipe validation', (t) => {
  assert.deepEqual(AGENT_PRIORITIES, { builtin: 0, plugin: 5, user: 10, extra: 20, workspace: 30, explicit: 40 });

  // Validate included recipe example
  const recipePath = path.join(PROJECT_ROOT, 'recipes', 'agent.code-reviewer.example.md');
  const recipeParsed = parseAgentProfile(fs.readFileSync(recipePath, 'utf8'), recipePath, 'user');
  assert.equal(recipeParsed.ok, true, `recipe errors: ${(recipeParsed.errors || []).join('; ')}`);
  assert.equal(recipeParsed.profile.name, 'code-reviewer');
  assert.deepEqual(recipeParsed.profile.tools, ['Read', 'Glob', 'Grep']);
  assert.deepEqual(recipeParsed.profile.disallowedTools, ['Write', 'Edit', 'Bash']);

  // Reject invalid profiles per zo()
  assert.equal(parseAgentProfile('# no frontmatter', 'x.md').ok, false);
  assert.equal(parseAgentProfile('---\nname: BadCaseName\ndescription: ok\n---\nbody\n', 'x.md').ok, false);
  assert.equal(parseAgentProfile('---\nname: good-name\n---\nbody\n', 'x.md').ok, false);
  assert.equal(parseAgentProfile('---\nname: good-name\ndescription: ok\noverride: "yes"\n---\nbody\n', 'x.md').ok, false);
  assert.equal(parseAgentProfile('---\nname: good-name\ndescription: ok\n---\n   \n', 'x.md').ok, false);

  // Wildcard tools=['*'] normalizes to undefined
  const wild = parseAgentProfile('---\nname: helper\ndescription: helper\ntools: "*"\n---\nPrompt body\n', 'helper.md');
  assert.equal(wild.ok, true);
  assert.equal(wild.profile.tools, undefined);

  // Priority & built-in override guard
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-agents-prof-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const homeDir = path.join(root, 'home');
  const kimiHome = path.join(root, '.kimi-code');
  const extraDir = path.join(root, 'extra-agents');
  const wsDir = path.join(root, 'workspace');

  const paths = resolvePaths({ USERPROFILE: homeDir, KIMI_CODE_HOME: kimiHome }, PROJECT_ROOT);

  fs.mkdirSync(paths.kimiCodeAgentsDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, '.kimi-code', 'agents'), { recursive: true });

  fs.writeFileSync(
    path.join(paths.kimiCodeAgentsDir, 'reviewer.md'),
    scaffoldAgentProfile({ name: 'reviewer', description: 'user level', body: 'User body' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(wsDir, '.kimi-code', 'agents', 'reviewer.md'),
    scaffoldAgentProfile({ name: 'reviewer', description: 'workspace level', body: 'Workspace body' }),
    'utf8',
  );
  // Conflicting built-in name "agent" WITHOUT override: true must be blocked
  fs.writeFileSync(
    path.join(wsDir, '.kimi-code', 'agents', 'agent.md'),
    scaffoldAgentProfile({ name: 'agent', description: 'blocked attempt', override: false, body: 'Should be blocked' }),
    'utf8',
  );
  // Extra dir override: true for custom builtin override name "planner"
  fs.writeFileSync(
    path.join(extraDir, 'planner.md'),
    scaffoldAgentProfile({ name: 'planner', description: 'allowed override', override: true, extendsBase: true, body: 'Custom planner' }),
    'utf8',
  );

  const disc = discoverAgentProfiles(paths, {
    workspaceDir: wsDir,
    extraAgentDirs: [extraDir],
    builtinNames: ['agent', 'planner'],
  });
  const revWinner = disc.effective.find((p) => p.name === 'reviewer');
  assert.equal(revWinner?.source, 'workspace');
  assert.equal(disc.effective.some((p) => p.name === 'agent'), false);
  assert.equal(disc.blockedByBuiltinRule.some((b) => b.name === 'agent'), true);
  const planWinner = disc.effective.find((p) => p.name === 'planner');
  assert.equal(planWinner?.override, true);
  assert.equal(planWinner?.usesBasePrompt, true);
});

test('hooks_ext.mjs validates 16 CONFIG_HOOK_EVENTS and executes real subprocess UserPromptSubmit & PreToolUse hooks', (t) => {
  const validAll = validateHooksConfig(
    CONFIG_HOOK_EVENTS.map((ev) => ({ event: ev, command: 'echo ok', timeout: 30 })),
  );
  assert.equal(validAll.valid, true);
  assert.equal(validAll.count, 16);

  assert.equal(validateHooksConfig([{ event: 'BogusEvent', command: 'echo 1' }]).valid, false);
  assert.equal(validateHooksConfig([{ event: 'PreToolUse', command: 'echo 1', timeout: 0 }]).valid, false);
  assert.equal(validateHooksConfig([{ event: 'PreToolUse', command: 'echo 1', timeout: 601 }]).valid, false);
  assert.equal(validateHooksConfig([{ event: 'PreToolUse', command: 'echo 1', matcher: '[unclosed' }]).valid, false);
  assert.equal(validateHooksConfig([{ event: 'PreToolUse', command: 'echo 1', extraField: true }]).valid, false);

  assert.equal(evaluateHookOutput({ event: 'PreToolUse', exitCode: 2, stderr: 'bad command' }).action, 'block');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-hooks-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const injectScript = path.join(root, 'inject-hook.mjs');
  fs.writeFileSync(
    injectScript,
    "import fs from 'node:fs'; const raw = fs.readFileSync(0, 'utf8'); const data = JSON.parse(raw); process.stdout.write(`hook-seen:${data.hook_event_name}:${data.user_tag}`);",
    'utf8',
  );

  const denyScript = path.join(root, 'deny-hook.mjs');
  fs.writeFileSync(
    denyScript,
    "import fs from 'node:fs'; fs.readFileSync(0, 'utf8'); process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'blocked-by-policy' } }));",
    'utf8',
  );

  const subRes = runHookDryTest({
    event: 'UserPromptSubmit',
    command: `"${process.execPath}" "${injectScript}"`,
    inputData: { userTag: 'alpha' },
    cwd: root,
  });
  assert.equal(subRes.action, 'allow');
  assert.equal(
    subRes.injectedContext,
    '<hook_result hook_event="UserPromptSubmit">\nhook-seen:UserPromptSubmit:alpha\n</hook_result>',
  );

  const denyRes = runHookDryTest({
    event: 'PreToolUse',
    matcher: '^Bash$',
    matcherValue: 'Bash',
    command: `"${process.execPath}" "${denyScript}"`,
    cwd: root,
  });
  assert.equal(denyRes.matched, true);
  assert.equal(denyRes.action, 'block');
  assert.equal(denyRes.structuredOutput, true);
  assert.equal(denyRes.reason, 'blocked-by-policy');
});

test('wire.mjs handles Kimi Code 1.5.1 protocol 1.5 profile.bind events and SHA-256 verification', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-wire15-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sessionsRoot = path.join(root, 'sessions');
  const wirePath = path.join(sessionsRoot, 'ws1', 's1', 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(wirePath), { recursive: true });

  const sysPrompt = 'You are Kimi Code CLI.\n\n# Tool use\nVerify outputs.\n';
  const records = [
    { type: 'metadata', protocol_version: '1.5', created_at: 1795817000000, min_protocol_version: '1.5' },
    {
      type: 'profile.bind',
      agentId: 'main',
      modelAlias: 'LongCat/LongCat-2.5',
      profileName: 'agent',
      thinkingEffort: 'high',
      systemPrompt: sysPrompt,
      agentsMdPaths: ['/repo/AGENTS.md'],
      activeToolNames: ['Read', 'Write', 'Bash'],
      disallowedTools: [],
    },
    {
      type: 'llm.request',
      model: 'LongCat/LongCat-2.5',
      turnStep: '1.1',
      messageCount: 2,
      systemPromptHash: sha256(sysPrompt),
    },
    {
      type: 'llm.request',
      model: 'LongCat/LongCat-2.5',
      turnStep: '1.2',
      messageCount: 4,
      systemPromptHash: 'mismatch-hash',
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'content.part', turnId: '1', step: 1, part: { type: 'think', think: 'checking' } },
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'tool.call', toolCallId: 'c1', name: 'FetchURL' },
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'tool.result', toolCallId: 'c1', result: { isError: true, durationMs: 42 } },
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'step.end', turnId: '1', step: 1, finishReason: 'end_turn' },
    },
    {
      type: 'usage.record',
      model: 'LongCat/LongCat-2.5',
      usage: { inputOther: 1200, output: 150, inputCacheRead: 900 },
    },
    {
      type: 'turn.ended',
      turnId: 1,
      reason: 'completed',
      replyModel: { model: 'LongCat-2.5' },
    },
  ];
  fs.writeFileSync(wirePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  assert.equal(resolveWirePath('--latest', sessionsRoot), wirePath);
  const info = inspectWire(wirePath);
  assert.equal(info.protocolVersion, '1.5');
  assert.equal(info.profileBindCount, 1);
  assert.equal(info.configUpdateCount, 0);
  assert.equal(info.bestEventType, 'profile.bind');
  assert.equal(info.bestModelAlias, 'LongCat/LongCat-2.5');
  assert.equal(info.bestActiveToolCount, 3);
  assert.deepEqual(info.bestAgentsMdPaths, ['/repo/AGENTS.md']);
  assert.equal(info.loopStepCount, 1);
  assert.equal(info.toolCallCount, 1);
  assert.equal(info.toolErrorCount, 1);
  assert.equal(info.thinkBlockCount, 1);
  assert.deepEqual(info.modelsUsed, ['LongCat/LongCat-2.5', 'LongCat-2.5']);
  assert.deepEqual(info.usageTotal, { inputOther: 1200, output: 150, inputCacheRead: 900 });
  assert.equal(info.checkedCount, 2);
  assert.equal(info.mismatchCount, 1);
  assert.equal(info.hashOk, false);
});

test('kimi_code_config.mjs schema validator verifies live config.toml, rejects invalid Zod fields, and validates recipes', () => {
  const paths = resolvePaths();
  if (fs.existsSync(paths.kimiCodeConfigToml)) {
    const liveParsed = parseAndValidateToml(fs.readFileSync(paths.kimiCodeConfigToml, 'utf8'));
    const liveCheck = validateKimiCodeConfigSchema(liveParsed);
    assert.equal(liveCheck.valid, true, `live schema errors: ${liveCheck.errors.join('; ')}`);
  }

  // Invalid Zod cases matching lcn/Psn/Isn
  const badProv = validateKimiCodeConfigSchema({
    providers: { p1: { type: 'invalid-proto' } },
  });
  assert.equal(badProv.valid, false);

  const badCtx = validateKimiCodeConfigSchema({
    models: { 'p1/m1': { provider: 'p1', model: 'm1', max_context_size: 0 } },
  });
  assert.equal(badCtx.valid, false);

  const badPerm = validateKimiCodeConfigSchema({
    default_permission_mode: 'always',
  });
  assert.equal(badPerm.valid, false);

  // Validate new recipes
  const hooksToml = fs.readFileSync(path.join(PROJECT_ROOT, 'recipes', 'hooks.example.toml'), 'utf8');
  const hooksParsed = parseAndValidateToml(hooksToml);
  const hooksCheck = validateHooksConfig(hooksParsed.hooks);
  assert.equal(hooksCheck.valid, true, `hooks recipe invalid: ${hooksCheck.errors.join('; ')}`);
  assert.equal(hooksCheck.count, 2);

  const sysExtend = fs.readFileSync(path.join(PROJECT_ROOT, 'recipes', 'SYSTEM.extend.example.md'), 'utf8');
  assert.ok(sysExtend.includes('${base_prompt}'));
});

test('configureDeepSeek and removeDeepSeek/removeLongCat preserve interleaved kimi-code/* tables and pass Zod schema', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-ds-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfgPath = path.join(root, '.kimi-code', 'config.toml');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

  // Simulate Kimi Code injecting [models."kimi-code/k3"] right inside our longcat block
  const interleavedToml = `default_model = "kimi-code/kimi-for-coding"

[providers."managed:kimi-code"]
base_url = "https://api.kimi.com/coding/v1"
type = "kimi"
api_key = ""

[providers."managed:kimi-code".oauth]
storage = "file"
key = "oauth/kimi-code"

# --- kimicode-ext:longcat:begin ---
[providers.LongCat]
base_url = "https://api.longcat.chat/openai/v1"
type = "openai"
api_key = "ak_MOCKKEYFORTESTING1234567890"

[models."LongCat/LongCat-2.5"]
provider = "LongCat"
model = "LongCat-2.5"
max_context_size = 1048576

[models."kimi-code/k3"]
provider = "managed:kimi-code"
model = "k3"
max_context_size = 1048576

[providers.LongCatProbe]
base_url = "http://127.0.0.1:8899/v1"
type = "openai"
api_key = "ak_MOCKKEYFORTESTING1234567890"
# --- kimicode-ext:longcat:end ---
`;
  fs.writeFileSync(cfgPath, interleavedToml, 'utf8');

  const fakeDsKey = 'sk-mockdeepseekkeyfortest1234567890';

  // Dry-run check
  const dry = configureDeepSeek(cfgPath, { apiKey: fakeDsKey, withProbe: true, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), interleavedToml);

  // Real configure
  const r1 = configureDeepSeek(cfgPath, { apiKey: fakeDsKey, withProbe: true });
  assert.equal(r1.changed, true);
  assert.equal(r1.defaultModel, 'DeepSeek/deepseek-v4-pro');

  const raw1 = fs.readFileSync(cfgPath, 'utf8');
  assert.equal(raw1.indexOf('default_model = "DeepSeek/deepseek-v4-pro"') < raw1.indexOf('['), true);
  const parsed1 = parseAndValidateToml(raw1);
  assert.equal(validateKimiCodeConfigSchema(parsed1).valid, true);
  assert.ok(parsed1.models['kimi-code/k3'], 'interleaved kimi-code/k3 must survive configureDeepSeek');
  assert.ok(parsed1.models['DeepSeek/deepseek-v4-pro']);
  assert.ok(parsed1.models['DeepSeek/deepseek-flash']);
  assert.ok(parsed1.models['DeepSeek/deepseek-chat']);
  assert.ok(parsed1.models['DeepSeekProbe/deepseek-v4-pro']);

  // Idempotent second run
  const r2 = configureDeepSeek(cfgPath, { apiKey: fakeDsKey, withProbe: true });
  assert.equal(r2.changed, false);

  // Redacted status check
  const st = getKimiCodeConfigStatus(cfgPath);
  assert.equal(st.schemaValid, true);
  assert.equal(st.providers.DeepSeek.hasApiKey, true);
  assert.equal(st.providers.DeepSeekProbe.hasApiKey, true);
  assert.equal(JSON.stringify(st).includes(fakeDsKey), false);

  // Configure LongCat cleanly rescues kimi-code/k3 too
  const lc = configureLongCat(cfgPath, { apiKey: 'ak_MOCKKEYFORTESTING1234567890', withProbe: true, keepDefaultModel: true });
  assert.ok(lc.models.includes('kimi-code/k3'));
  assert.ok(lc.models.includes('DeepSeek/deepseek-v4-pro'));

  // Remove LongCat -> kimi-code/k3 and DeepSeek remain intact
  const rmLc = removeLongCat(cfgPath);
  assert.equal(rmLc.providers.includes('LongCat'), false);
  assert.equal(rmLc.providers.includes('LongCatProbe'), false);
  assert.ok(rmLc.providers.includes('DeepSeek'));
  assert.ok(rmLc.models.includes('kimi-code/k3'));

  // Remove DeepSeek -> kimi-code/k3 and managed:kimi-code remain intact
  const rmDs = removeDeepSeek(cfgPath);
  assert.equal(rmDs.providers.includes('DeepSeek'), false);
  assert.equal(rmDs.providers.includes('DeepSeekProbe'), false);
  assert.deepEqual(rmDs.providers, ['managed:kimi-code']);
  assert.ok(rmDs.models.includes('kimi-code/k3'));
});
