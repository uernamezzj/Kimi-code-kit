import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolvePaths, sha256 } from '../src/paths.mjs';
import { CRITICAL_BUNDLE_FILES, CRITICAL_BUNDLE_FILES_V2_CORE, verifyBundleIntegrity } from '../src/bundle_verify.mjs';
import {
  applyRecipe,
  createBackup,
  diffPrompts,
  getFactoryBackupDir,
  getPromptStatus,
  removeRecipe,
  replaceInPromptFile,
  restoreBackup,
} from '../src/md_patch.mjs';

const COMMON_FILES = {
  'agents-instructions.md': '# AGENTS.md Instructions\n\nFollow repo instructions.\n',
  'available-skills.md': '# Available skills\n\nList of skills.\n',
  'capybara-signoff.md': '# Signoff\n\nKeep calm.\n',
  'client-instructions.md': '# Client Instructions\n\nFollow additional conversation instructions.\n',
  'constraints.md': '# Constraints\n\n- Put artifacts in workspace.\n',
  'harness-spec.md': '# Harness Spec\n\nContext guide.\n',
  'identity-prompt.md': '# Kimi Work\n\nGeneral-purpose agent.\n',
  'long-term-profile-header.md': '# Profile\n\nHeader.\n',
  'memory-recall.md': '# Memory\n\nRecall.\n',
  'persistence.md': '# How you persist\n\nSessions stored on disk.\n',
  'plugins.md': '# Plugin System\n\nExample: {{DAIMON_PLUGIN_PATH_EXAMPLE}}\n',
  'skills.md': '# Skills\n\nExample: {{DAIMON_SKILL_PATH_EXAMPLE}}\nPython: {{DAIMON_PYTHON_RUNTIME_PATH}}\n',
  'tool-use.md': '# Tool use\n\nAct on observable reality.\n',
  'vault-user-profile.md': '# Vault\n\nUser profile.\n',
};

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-md-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const installDir = path.join(root, 'install');
  const appDataDir = path.join(root, 'appdata');
  const bundleDir = path.join(appDataDir, 'daimon-bundle');
  const backupRoot = path.join(root, 'backups');
  const stampValue = 'test-stamp-sha256-0001';

  const stampSrc = path.join(installDir, 'resources', 'resources', 'daimon-bundle.tar.gz.stamp');
  fs.mkdirSync(path.dirname(stampSrc), { recursive: true });
  fs.writeFileSync(stampSrc, stampValue + '\n', 'utf8');

  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, '.daimon-bundle-extracted'), stampValue, 'utf8');
  fs.writeFileSync(path.join(bundleDir, '.daimon-bundle-stamp'), stampValue, 'utf8');

  for (const rel of CRITICAL_BUNDLE_FILES) {
    const p = path.join(bundleDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '// stub\n', 'utf8');
  }

  // Dynamic layout counts (3 chunks, 6 stable entries under dist/src)
  fs.writeFileSync(
    path.join(bundleDir, 'bundle.json'),
    JSON.stringify({
      schemaVersion: 1,
      version: '0.9.9-test',
      createdAt: '2026-11-28T00:00:00.000Z',
      javascript: { firstPartyLayout: 'opaque-first-party-chunks' },
      dependencyBundling: {
        firstPartyLayout: 'opaque-first-party-chunks',
        chunkCount: 3,
        stableEntryCount: 6,
      },
    }),
    'utf8',
  );

  const internalDir = path.join(bundleDir, 'app', 'daimon', 'dist', '_internal');
  fs.mkdirSync(internalDir, { recursive: true });
  for (const ch of ['c-AAA.js', 'c-BBB.js', 'a-CCC.js']) {
    fs.writeFileSync(path.join(internalDir, ch), '// chunk\n', 'utf8');
  }

  const extraStable = path.join(bundleDir, 'app', 'daimon', 'dist', 'src', 'extra', 'helper.js');
  fs.mkdirSync(path.dirname(extraStable), { recursive: true });
  fs.writeFileSync(extraStable, '// helper\n', 'utf8');

  const promptDir = path.join(bundleDir, 'app', 'daimon', 'dist', 'src', 'core', 'runtime', 'system-prompt', 'prompts', '_common');
  fs.mkdirSync(promptDir, { recursive: true });
  for (const [fn, body] of Object.entries(COMMON_FILES)) {
    fs.writeFileSync(path.join(promptDir, fn), body, 'utf8');
  }

  const paths = resolvePaths({
    USERPROFILE: root,
    LOCALAPPDATA: path.join(root, 'localappdata'),
    APPDATA: path.join(root, 'roaming'),
    KIMI_INSTALL_DIR: installDir,
    KIMI_APPDATA_DIR: appDataDir,
    KIMI_BUNDLE_DIR: bundleDir,
    KIMI_BACKUP_DIR: backupRoot,
  }, root);

  return { root, paths, stampSrc, bundleDir, promptDir, backupRoot };
}

test('verifyBundleIntegrity checks dynamic bundle.json counts, critical paths, and stamp', (t) => {
  const { paths, bundleDir } = createFixture(t);
  const okRes = verifyBundleIntegrity(paths);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.critical.presentCount, CRITICAL_BUNDLE_FILES.length);
  assert.equal(okRes.opaque.expectedChunks, 3);
  assert.equal(okRes.opaque.actualChunks, 3);
  assert.equal(okRes.opaque.expectedStableEntries, 6);
  assert.equal(okRes.opaque.actualStableEntries, 6);
  assert.equal(okRes.stamp.ok, true);

  // Adding an extra .js in dist/src breaks stableEntryCount
  const rogue = path.join(bundleDir, 'app', 'daimon', 'dist', 'src', 'rogue.js');
  fs.writeFileSync(rogue, '// rogue', 'utf8');
  const badCount = verifyBundleIntegrity(paths);
  assert.equal(badCount.ok, false);
  assert.equal(badCount.opaque.stableOk, false);
  fs.unlinkSync(rogue);

  // Stamp mismatch triggers failure
  fs.writeFileSync(path.join(bundleDir, '.daimon-bundle-extracted'), 'stale', 'utf8');
  fs.writeFileSync(path.join(bundleDir, '.daimon-bundle-stamp'), 'stale', 'utf8');
  const badStamp = verifyBundleIntegrity(paths);
  assert.equal(badStamp.ok, false);
  assert.equal(badStamp.stamp.ok, false);
});

test('backup locks factory-original, rejects dirty baseline, and never overwrites baseline', (t) => {
  const { paths, promptDir } = createFixture(t);

  // Dirty check when no factory backup exists
  const ci = path.join(promptDir, 'client-instructions.md');
  const origText = fs.readFileSync(ci, 'utf8');
  fs.writeFileSync(ci, origText + '\n<!-- kimicode-ext:dirty-test:begin -->\nhi\n<!-- kimicode-ext:dirty-test:end -->\n', 'utf8');
  assert.throws(() => createBackup(paths), /dirty factory-original/i);

  // Clean up and lock factory-original
  fs.writeFileSync(ci, origText, 'utf8');
  const b1 = createBackup(paths);
  assert.equal(b1.kind, 'factory-original');
  const factoryManifest = JSON.parse(fs.readFileSync(path.join(getFactoryBackupDir(paths), '_manifest.json'), 'utf8'));
  assert.equal(factoryManifest.fileCount, 14);
  const origHash = factoryManifest.files['client-instructions.md'].sha256;

  // Modify file and run backup again -> must create snapshot without touching factory-original
  fs.writeFileSync(ci, origText + '\n# custom edit\n', 'utf8');
  const b2 = createBackup(paths);
  assert.equal(b2.kind, 'snapshot');
  const factoryManifestAfter = JSON.parse(fs.readFileSync(path.join(getFactoryBackupDir(paths), '_manifest.json'), 'utf8'));
  assert.equal(factoryManifestAfter.files['client-instructions.md'].sha256, origHash);
});

test('applyRecipe supports dry-run, idempotency, placeholder guard, diff, remove, and verified restore', (t) => {
  const { paths, promptDir } = createFixture(t);
  const ciPath = path.join(promptDir, 'client-instructions.md');
  const beforeBytes = fs.readFileSync(ciPath);
  const beforeMtime = fs.statSync(ciPath).mtimeMs;

  const recipe = {
    id: 'test-recipe',
    version: '1.0.0',
    operations: [
      {
        file: 'client-instructions.md',
        mode: 'append',
        content: '## Added Rule\n- Always verify.',
      },
    ],
  };

  // Dry-run must have zero side effects
  const dry = applyRecipe(paths, recipe, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.changedFiles, ['client-instructions.md']);
  assert.equal(fs.existsSync(paths.backupRoot), false);
  assert.deepEqual(fs.readFileSync(ciPath), beforeBytes);
  assert.equal(fs.statSync(ciPath).mtimeMs, beforeMtime);

  // Real apply
  const res1 = applyRecipe(paths, recipe);
  assert.deepEqual(res1.changedFiles, ['client-instructions.md']);
  assert.equal(fs.existsSync(path.join(getFactoryBackupDir(paths), '_manifest.json')), true);
  const afterFirst = fs.readFileSync(ciPath, 'utf8');
  assert.ok(afterFirst.includes('<!-- kimicode-ext:test-recipe:begin -->'));

  // Second apply must be 100% byte-identical and report no changes
  const res2 = applyRecipe(paths, recipe);
  assert.deepEqual(res2.changedFiles, []);
  assert.deepEqual(res2.unchangedFiles, ['client-instructions.md']);
  assert.equal(fs.readFileSync(ciPath, 'utf8'), afterFirst);

  // Zero .kimi-bak stray files inside _common
  assert.equal(fs.readdirSync(promptDir).some((n) => n.endsWith('.kimi-bak')), false);

  // Placeholder guard blocks removing {{DAIMON_SKILL_PATH_EXAMPLE}}
  assert.throws(
    () => replaceInPromptFile(paths, 'skills.md', '{{DAIMON_SKILL_PATH_EXAMPLE}}', '/hardcoded/path'),
    /Placeholder guard/i,
  );

  // Status & Diff check
  const st = getPromptStatus(paths);
  assert.equal(st.modifiedCount, 1);
  const df = diffPrompts(paths);
  assert.equal(df.diffs.length, 1);
  assert.equal(df.diffs[0].file, 'client-instructions.md');

  // Remove recipe leaves original content cleanly
  const rm = removeRecipe(paths, 'test-recipe');
  assert.deepEqual(rm.changedFiles, ['client-instructions.md']);
  assert.equal(fs.readFileSync(ciPath, 'utf8'), beforeBytes.toString('utf8'));

  // Re-apply and verify restore + legacy .kimi-bak cleanup
  applyRecipe(paths, recipe);
  fs.writeFileSync(path.join(promptDir, 'legacy.kimi-bak'), 'dirty', 'utf8');
  const restored = restoreBackup(paths);
  assert.equal(restored.ok, true);
  assert.equal(restored.verified, true);
  assert.equal(restored.restoredCount, 14);
  assert.equal(restored.cleanedStrayCount, 1);
  assert.equal(sha256(fs.readFileSync(ciPath, 'utf8')), sha256(beforeBytes.toString('utf8')));
});

test('verifyBundleIntegrity supports schema v2 split daimon-package-manifest.json', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-v2-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const installDir = path.join(root, 'install');
  const appDataDir = path.join(root, 'appdata');
  const bundleDir = path.join(appDataDir, 'daimon-bundle');
  const stampValue = '1.0.15-test-stamp';

  const packageManifestPath = path.join(installDir, 'resources', 'resources', 'daimon-package-manifest.json');
  fs.mkdirSync(path.dirname(packageManifestPath), { recursive: true });
  fs.writeFileSync(
    packageManifestPath,
    JSON.stringify({
      schemaVersion: 2,
      bundleStamp: stampValue,
      components: { core: {}, git: {} },
    }),
    'utf8',
  );

  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, '.daimon-bundle-extracted'), stampValue, 'utf8');
  fs.writeFileSync(path.join(bundleDir, '.daimon-bundle-stamp'), stampValue, 'utf8');
  fs.writeFileSync(path.join(bundleDir, '.daimon-component-core'), stampValue, 'utf8');
  fs.writeFileSync(path.join(bundleDir, '.daimon-component-git'), stampValue, 'utf8');

  for (const rel of CRITICAL_BUNDLE_FILES_V2_CORE) {
    const p = path.join(bundleDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '// stub\n', 'utf8');
  }

  for (const pkg of ['@daimon/kis', 'yazl']) {
    const p = path.join(bundleDir, 'app', 'daimon', 'node_modules', ...pkg.split('/'), 'package.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ name: pkg }), 'utf8');
  }

  fs.writeFileSync(
    path.join(bundleDir, 'bundle.json'),
    JSON.stringify({
      schemaVersion: 1,
      version: '1.0.15-test',
      createdAt: '2026-11-28T00:00:00.000Z',
      javascript: { firstPartyLayout: 'opaque-first-party-chunks' },
      dependencyBundling: {
        firstPartyLayout: 'opaque-first-party-chunks',
        chunkCount: 2,
        stableEntryCount: 4,
        retainedPackageNames: ['@daimon/kis', 'yazl'],
      },
    }),
    'utf8',
  );

  const internalDir = path.join(bundleDir, 'app', 'daimon', 'dist', '_internal');
  fs.mkdirSync(internalDir, { recursive: true });
  for (const ch of ['c-AAA.js', 'a-BBB.js']) {
    fs.writeFileSync(path.join(internalDir, ch), '// chunk\n', 'utf8');
  }

  const paths = resolvePaths({
    USERPROFILE: root,
    LOCALAPPDATA: path.join(root, 'localappdata'),
    APPDATA: path.join(root, 'roaming'),
    KIMI_INSTALL_DIR: installDir,
    KIMI_APPDATA_DIR: appDataDir,
    KIMI_BUNDLE_DIR: bundleDir,
  }, root);

  const okRes = verifyBundleIntegrity(paths);
  assert.equal(okRes.ok, true, `unexpected v2 issues: ${okRes.issues.join('; ')}`);
  assert.equal(okRes.bundleSchema, 2);
  assert.equal(okRes.critical.missing.length, 0);
  assert.equal(okRes.stamp.ok, true);

  fs.unlinkSync(path.join(bundleDir, '.daimon-component-git'));
  const missingComp = verifyBundleIntegrity(paths);
  assert.equal(missingComp.ok, false);
  assert.equal(missingComp.critical.missing.includes('.daimon-component-git'), true);
});
