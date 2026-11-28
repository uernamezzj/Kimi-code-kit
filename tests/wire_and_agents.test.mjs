import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolvePaths, sha256 } from '../src/paths.mjs';
import { diffWires, inspectWire, listWireFiles, resolveWirePath } from '../src/wire.mjs';
import {
  applyAgentsBlock,
  exportOverrideBaseline,
  getAgentsAndSkillsStatus,
  removeAgentsBlock,
  validateSkill,
} from '../src/agents_ext.mjs';

function makeWire(filePath, lines, mtimeSec) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
  if (mtimeSec) {
    const dt = new Date(mtimeSec * 1000);
    fs.utimesSync(filePath, dt, dt);
  }
}

test('wire.mjs resolves --latest, verifies hashes, detects mismatches, and diffs sections', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-wire-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const sessionsRoot = path.join(root, 'sessions');
  const pOld = path.join(sessionsRoot, 'ws1', 'conv-old', 'agents', 'main', 'wire.jsonl');
  const pNew = path.join(sessionsRoot, 'ws1', 'conv-new', 'agents', 'main', 'wire.jsonl');
  const pBad = path.join(sessionsRoot, 'ws1', 'conv-bad', 'agents', 'main', 'wire.jsonl');

  const sysA = '# Kimi Work\nOriginal identity.\n\n# Constraints\n- Keep clean.\n';
  const sysB = '# Kimi Work\nUpdated identity.\n\n# Constraints\n- Keep clean.\n\n# Added Section\nNew guidance.\n';

  makeWire(
    pOld,
    [
      { type: 'config.update', profileName: 'default', systemPrompt: sysA },
      { type: 'llm.request', model: 'k3-agent', turnStep: 1, messageCount: 2, systemPromptHash: sha256(sysA) },
    ],
    1700000000,
  );

  makeWire(
    pNew,
    [
      { type: 'config.update', profileName: 'default', systemPrompt: sysB },
      { type: 'llm.request', model: 'k3-agent', turnStep: 1, messageCount: 2, systemPromptHash: sha256(sysB) },
    ],
    1700000100,
  );

  makeWire(
    pBad,
    [
      { type: 'config.update', profileName: 'default', systemPrompt: sysA },
      { type: 'llm.request', model: 'k3-agent', turnStep: 1, messageCount: 2, systemPromptHash: 'deadbeef' },
    ],
    1699999000,
  );

  const listed = listWireFiles(sessionsRoot);
  assert.equal(listed.length, 3);
  assert.equal(resolveWirePath('--latest', sessionsRoot), pNew);

  const okInfo = inspectWire(pNew);
  assert.equal(okInfo.hashOk, true);
  assert.equal(okInfo.mismatchCount, 0);
  assert.deepEqual(okInfo.sections, ['# Kimi Work', '# Constraints', '# Added Section']);

  const badInfo = inspectWire(pBad);
  assert.equal(badInfo.hashOk, false);
  assert.equal(badInfo.mismatchCount, 1);

  const df = diffWires(pOld, pNew);
  assert.equal(df.identical, false);
  assert.deepEqual(df.addedSections, ['# Added Section']);
  assert.equal(df.changedSections.length, 1);
  assert.equal(df.changedSections[0].heading, '# Kimi Work');
});

test('agents_ext manages AGENTS.md non-destructively, validates skills, and exports override baseline', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-agents-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const appDataDir = path.join(root, 'appdata');
  const promptDir = path.join(appDataDir, 'daimon-bundle', 'app', 'daimon', 'dist', 'src', 'core', 'runtime', 'system-prompt', 'prompts', '_common');
  fs.mkdirSync(promptDir, { recursive: true });
  fs.writeFileSync(path.join(promptDir, 'identity-prompt.md'), '# Kimi Work\nBase.\n', 'utf8');
  fs.writeFileSync(path.join(promptDir, 'constraints.md'), '# Constraints\nRule.\n', 'utf8');

  const skillsRoot = path.join(appDataDir, 'daimon-share', 'daimon', 'skills');
  const goodSkill = path.join(skillsRoot, 'my-custom-skill');
  const badSkill = path.join(skillsRoot, 'broken-skill');
  fs.mkdirSync(goodSkill, { recursive: true });
  fs.mkdirSync(badSkill, { recursive: true });
  fs.writeFileSync(
    path.join(goodSkill, 'SKILL.md'),
    '---\nname: my-custom-skill\ndescription: Helps verify custom workflows\n---\n\n# Body\n',
    'utf8',
  );
  fs.writeFileSync(path.join(badSkill, 'SKILL.md'), '---\nname: broken-skill\n---\n', 'utf8');

  const sessionsRoot = path.join(appDataDir, 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home', 'sessions');
  const wireFile = path.join(sessionsRoot, 'ws', 'conv1', 'agents', 'main', 'wire.jsonl');
  makeWire(wireFile, [{ type: 'config.update', systemPrompt: '# Exported From Wire\nHello.\n' }], 1700000200);

  const paths = resolvePaths({
    USERPROFILE: root,
    LOCALAPPDATA: path.join(root, 'local'),
    APPDATA: path.join(root, 'roaming'),
    KIMI_APPDATA_DIR: appDataDir,
    KIMI_PROMPT_DIR: promptDir,
    KIMI_SKILLS_ROOT: skillsRoot,
    KIMI_SESSIONS_ROOT: sessionsRoot,
    KIMI_WORK_DIR: path.join(root, 'work'),
  }, root);

  // AGENTS.md inject + idempotency + clean removal preserving user lines
  const userHeader = '# User Standing Rules\nDo not delete this line.';
  fs.mkdirSync(path.dirname(paths.brandAgentsMd), { recursive: true });
  fs.writeFileSync(paths.brandAgentsMd, userHeader + '\n', 'utf8');

  const r1 = applyAgentsBlock(paths.brandAgentsMd, '## Team Rule\nUse strict tests.', { id: 'team-ext' });
  assert.equal(r1.changed, true);
  const afterApply = fs.readFileSync(paths.brandAgentsMd, 'utf8');
  assert.ok(afterApply.includes(userHeader));
  assert.ok(afterApply.includes('<!-- kimicode-ext:team-ext:begin -->'));

  const r2 = applyAgentsBlock(paths.brandAgentsMd, '## Team Rule\nUse strict tests.', { id: 'team-ext' });
  assert.equal(r2.changed, false);
  assert.equal(fs.readFileSync(paths.brandAgentsMd, 'utf8'), afterApply);

  const status = getAgentsAndSkillsStatus(paths);
  assert.equal(status.agentsSlots.find((s) => s.slot === 'brandHome').markers.includes('team-ext'), true);
  assert.equal(status.totalSkills, 2);
  assert.equal(status.invalidSkills.length, 1);
  assert.equal(validateSkill(goodSkill).valid, true);
  assert.equal(validateSkill(badSkill).valid, false);

  const rm = removeAgentsBlock(paths.brandAgentsMd, { id: 'team-ext' });
  assert.equal(rm.changed, true);
  assert.equal(fs.readFileSync(paths.brandAgentsMd, 'utf8'), userHeader + '\n');

  // Override export from wire and from _common
  const outWire = path.join(root, 'override-wire.md');
  const exp1 = exportOverrideBaseline(paths, outWire, { from: 'wire' });
  assert.equal(exp1.sourceKind, 'wire.jsonl');
  assert.equal(fs.readFileSync(outWire, 'utf8'), '# Exported From Wire\nHello.\n');

  const outCommon = path.join(root, 'override-common.md');
  const exp2 = exportOverrideBaseline(paths, outCommon, { from: 'common' });
  assert.equal(exp2.sourceKind, '_common');
  assert.ok(fs.readFileSync(outCommon, 'utf8').includes('# Kimi Work'));
});
