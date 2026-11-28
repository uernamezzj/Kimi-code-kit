import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths, sha256 } from './paths.mjs';
import { verifyBundleIntegrity } from './bundle_verify.mjs';

const MARKER_PREFIX = '<!-- kimicode-ext:';
const PLACEHOLDER_RE = /\{\{DAIMON_[A-Z0-9_]+\}\}/g;

const FILE_WEIGHTS = {
  'tool-use.md': '工具使用规则（最核心的行为规范）',
  'skills.md': '技能调度索引（含 DAIMON 占位符）',
  'plugins.md': '插件系统说明（含 DAIMON 占位符）',
  'constraints.md': '行为约束条款',
  'persistence.md': '记忆与持久化策略',
  'harness-spec.md': 'Harness 上下文规范',
  'identity-prompt.md': '人格与产品定位',
  'memory-recall.md': '记忆召回策略（条件注入）',
  'capybara-signoff.md': '特定签收话术（条件触发）',
  'agents-instructions.md': 'AGENTS.md 注入引导',
  'client-instructions.md': '客户端追加指令',
  'long-term-profile-header.md': '长期画像表头（条件注入）',
  'vault-user-profile.md': '用户画像（条件注入）',
  'available-skills.md': '可用技能列表占位',
};

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function makeBlock(id, content) {
  const body = String(content).replace(/\r\n/g, '\n').trim();
  return `<!-- kimicode-ext:${id}:begin -->\n${body}\n<!-- kimicode-ext:${id}:end -->`;
}

export function extractMarkerIds(text) {
  const ids = [];
  const re = /<!--\s*kimicode-ext:([a-zA-Z0-9._-]+):begin\s*-->/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

export function extractPlaceholders(text) {
  const matches = text.match(PLACEHOLDER_RE);
  return matches ? [...new Set(matches)].sort() : [];
}

export function assertPlaceholdersPreserved(beforeText, afterText, fileName) {
  const required = extractPlaceholders(beforeText);
  const missing = required.filter((ph) => !afterText.includes(ph));
  if (missing.length > 0) {
    throw new Error(`Placeholder guard blocked write to ${fileName}: missing ${missing.join(', ')}`);
  }
}

export function listPromptFiles(promptDir) {
  if (!fs.existsSync(promptDir)) {
    throw new Error(`Prompt directory not found: ${promptDir}`);
  }
  return fs.readdirSync(promptDir).filter((name) => name.endsWith('.md')).sort();
}

function resolveExistingPromptFile(paths, fileName) {
  if (!fileName || typeof fileName !== 'string') {
    throw new Error('Prompt filename is required');
  }
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..') || !fileName.endsWith('.md')) {
    throw new Error(`Invalid _common prompt filename (must be a plain .md basename): ${fileName}`);
  }
  const files = listPromptFiles(paths.promptDir);
  if (!files.includes(fileName)) {
    throw new Error(`Target .md does not exist in _common (adding/renaming files is prohibited): ${fileName}`);
  }
  return path.join(paths.promptDir, fileName);
}

function readStampText(paths) {
  for (const p of [
    path.join(paths.bundleDir, '.daimon-bundle-stamp'),
    path.join(paths.bundleDir, '.daimon-bundle-extracted'),
    paths.stampSrc,
  ]) {
    try {
      const txt = fs.readFileSync(p, 'utf8').trim();
      if (txt) return txt;
    } catch {
      // ignore missing stamp file
    }
  }
  return '';
}

function buildManifest(paths, type) {
  const files = listPromptFiles(paths.promptDir);
  const entries = {};
  for (const name of files) {
    const content = fs.readFileSync(path.join(paths.promptDir, name), 'utf8');
    entries[name] = {
      bytes: Buffer.byteLength(content, 'utf8'),
      sha256: sha256(content),
      placeholders: extractPlaceholders(content),
    };
  }
  return {
    type,
    createdAt: new Date().toISOString(),
    stamp: readStampText(paths),
    fileCount: files.length,
    files: entries,
  };
}

function formatTs(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function getFactoryBackupDir(paths) {
  return path.join(paths.backupRoot, 'factory-original');
}

export function hasPatchedMarkersInDir(promptDir) {
  const files = listPromptFiles(promptDir);
  const hits = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(promptDir, f), 'utf8');
    if (text.includes(MARKER_PREFIX)) {
      hits.push({ file: f, ids: extractMarkerIds(text) });
    }
  }
  return hits;
}

/**
 * Create factory-original backup (once, refusing if already patched) or a timestamped snapshot
 * if factory-original already exists.
 */
export function createBackup(paths, { dryRun = false } = {}) {
  const factoryDir = getFactoryBackupDir(paths);
  const factoryManifestPath = path.join(factoryDir, '_manifest.json');
  const factoryExists = fs.existsSync(factoryManifestPath);

  if (!factoryExists) {
    const dirtyHits = hasPatchedMarkersInDir(paths.promptDir);
    if (dirtyHits.length > 0) {
      const desc = dirtyHits.map((h) => `${h.file}(${h.ids.join(',')})`).join(', ');
      throw new Error(
        `Refusing to create dirty factory-original baseline: _common already contains extension markers [${desc}]`,
      );
    }
    const manifest = buildManifest(paths, 'factory-original');
    if (dryRun) {
      return { ok: true, dryRun: true, kind: 'factory-original', dest: factoryDir, fileCount: manifest.fileCount };
    }
    fs.mkdirSync(factoryDir, { recursive: true });
    for (const f of Object.keys(manifest.files)) {
      fs.copyFileSync(path.join(paths.promptDir, f), path.join(factoryDir, f));
    }
    fs.writeFileSync(factoryManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    return { ok: true, dryRun: false, kind: 'factory-original', dest: factoryDir, fileCount: manifest.fileCount };
  }

  let snapName = `snapshot-${formatTs()}`;
  let snapDir = path.join(paths.backupRoot, snapName);
  let seq = 1;
  while (fs.existsSync(snapDir)) {
    snapDir = path.join(paths.backupRoot, `${snapName}-${seq++}`);
  }
  const manifest = buildManifest(paths, 'snapshot');
  if (dryRun) {
    return { ok: true, dryRun: true, kind: 'snapshot', dest: snapDir, fileCount: manifest.fileCount };
  }
  fs.mkdirSync(snapDir, { recursive: true });
  for (const f of Object.keys(manifest.files)) {
    fs.copyFileSync(path.join(paths.promptDir, f), path.join(snapDir, f));
  }
  fs.writeFileSync(path.join(snapDir, '_manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { ok: true, dryRun: false, kind: 'snapshot', dest: snapDir, fileCount: manifest.fileCount };
}

function ensureFactoryBackup(paths, { dryRun = false } = {}) {
  const factoryManifestPath = path.join(getFactoryBackupDir(paths), '_manifest.json');
  if (fs.existsSync(factoryManifestPath)) {
    return { created: false, path: getFactoryBackupDir(paths) };
  }
  const dirtyHits = hasPatchedMarkersInDir(paths.promptDir);
  if (dirtyHits.length > 0) {
    const desc = dirtyHits.map((h) => `${h.file}(${h.ids.join(',')})`).join(', ');
    throw new Error(
      `Missing factory-original baseline and _common is already patched [${desc}]. Cannot safely lock clean factory state.`,
    );
  }
  if (dryRun) {
    return { created: false, wouldCreateFactory: true, path: getFactoryBackupDir(paths) };
  }
  const res = createBackup(paths, { dryRun: false });
  return { created: true, path: res.dest };
}

function upsertMarkedBlock(originalText, id, content, position) {
  const block = makeBlock(id, content);
  const blockRe = new RegExp(
    `<!--\\s*kimicode-ext:${escapeRegExp(id)}:begin\\s*-->[\\s\\S]*?<!--\\s*kimicode-ext:${escapeRegExp(id)}:end\\s*-->`,
    'g',
  );
  if (blockRe.test(originalText)) {
    return originalText.replace(blockRe, block);
  }
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = eol === '\r\n' ? block.replace(/\n/g, '\r\n') : block;
  if (position === 'prepend') {
    const trimmedStart = originalText.replace(/^(?:\r?\n)+/, '');
    return `${normalizedBlock}${eol}${eol}${trimmedStart}`;
  }
  const trimmedEnd = originalText.replace(/(?:\r?\n)+$/, '');
  return `${trimmedEnd}${eol}${eol}${normalizedBlock}${eol}`;
}

function removeMarkedBlock(originalText, id) {
  const blockRe = new RegExp(
    `(?:\\r?\\n)*<!--\\s*kimicode-ext:${escapeRegExp(id)}:begin\\s*-->[\\s\\S]*?<!--\\s*kimicode-ext:${escapeRegExp(id)}:end\\s*-->(?:\\r?\\n)*`,
    'g',
  );
  if (!blockRe.test(originalText)) {
    return originalText;
  }
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const next = originalText.replace(blockRe, (match, offset, full) => {
    const atStart = offset === 0;
    const atEnd = offset + match.length >= full.length;
    if (atStart || atEnd) return '';
    return `${eol}${eol}`;
  });
  const trimmed = next.replace(/(?:\r?\n)+$/, '');
  return trimmed ? `${trimmed}${eol}` : '';
}

function applySingleOperation(beforeText, op, recipeId) {
  const mode = op.mode;
  if (mode === 'append' || mode === 'prepend') {
    if (typeof op.content !== 'string' || !op.content.trim()) {
      throw new Error(`Operation ${mode} on ${op.file} requires non-empty string "content"`);
    }
    return {
      nextText: upsertMarkedBlock(beforeText, recipeId, op.content, mode),
      status: 'upserted',
    };
  }
  if (mode === 'replaceLiteral') {
    if (typeof op.find !== 'string' || !op.find) {
      throw new Error(`Operation replaceLiteral on ${op.file} requires non-empty "find"`);
    }
    if (typeof op.replace !== 'string') {
      throw new Error(`Operation replaceLiteral on ${op.file} requires string "replace"`);
    }
    const count = beforeText.split(op.find).length - 1;
    if (count === 1) {
      return {
        nextText: beforeText.replace(op.find, op.replace),
        status: 'replaced',
      };
    }
    if (count > 1) {
      throw new Error(`replaceLiteral target in ${op.file} appeared ${count} times (must be unique)`);
    }
    if (op.replace && beforeText.includes(op.replace)) {
      return { nextText: beforeText, status: 'already-applied' };
    }
    throw new Error(`replaceLiteral target not found in ${op.file}`);
  }
  throw new Error(`Unsupported operation mode "${mode}" on ${op.file}`);
}

export function applyRecipe(paths, recipeOrPath, { dryRun = false } = {}) {
  const recipe = typeof recipeOrPath === 'string'
    ? JSON.parse(fs.readFileSync(recipeOrPath, 'utf8'))
    : recipeOrPath;

  if (!recipe || typeof recipe !== 'object') {
    throw new Error('Recipe must be a JSON object');
  }
  if (!recipe.id || !/^[a-zA-Z0-9._-]+$/.test(recipe.id)) {
    throw new Error(`Invalid recipe.id "${recipe.id}" (must match [a-zA-Z0-9._-]+)`);
  }
  if (!Array.isArray(recipe.operations) || recipe.operations.length === 0) {
    throw new Error('Recipe must contain a non-empty operations array');
  }

  ensureFactoryBackup(paths, { dryRun });

  // Stage all edits in memory first so any guard failure aborts atomically before touching disk.
  const staged = new Map();
  const opResults = [];

  for (const op of recipe.operations) {
    const filePath = resolveExistingPromptFile(paths, op.file);
    const original = staged.has(op.file)
      ? staged.get(op.file).current
      : fs.readFileSync(filePath, 'utf8');
    const diskOriginal = staged.has(op.file)
      ? staged.get(op.file).diskOriginal
      : original;

    const { nextText, status } = applySingleOperation(original, op, recipe.id);
    if (op.preservePlaceholders !== false) {
      assertPlaceholdersPreserved(diskOriginal, nextText, op.file);
    }

    staged.set(op.file, { filePath, diskOriginal, current: nextText });
    opResults.push({ file: op.file, mode: op.mode, status });
  }

  const changedFiles = [];
  const unchangedFiles = [];
  for (const [fileName, entry] of staged.entries()) {
    if (entry.current !== entry.diskOriginal) {
      changedFiles.push(fileName);
      if (!dryRun) {
        fs.writeFileSync(entry.filePath, entry.current, 'utf8');
      }
    } else {
      unchangedFiles.push(fileName);
    }
  }

  return {
    ok: true,
    dryRun,
    id: recipe.id,
    changedFiles,
    unchangedFiles,
    operations: opResults,
  };
}

export function removeRecipe(paths, recipeOrId, { dryRun = false } = {}) {
  let id = recipeOrId;
  if (typeof recipeOrId === 'string' && recipeOrId.endsWith('.json') && fs.existsSync(recipeOrId)) {
    const parsed = JSON.parse(fs.readFileSync(recipeOrId, 'utf8'));
    id = parsed.id;
  }
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error(`Invalid recipe id: ${id}`);
  }

  const changedFiles = [];
  for (const fileName of listPromptFiles(paths.promptDir)) {
    const filePath = path.join(paths.promptDir, fileName);
    const before = fs.readFileSync(filePath, 'utf8');
    const after = removeMarkedBlock(before, id);
    if (after !== before) {
      assertPlaceholdersPreserved(before, after, fileName);
      changedFiles.push(fileName);
      if (!dryRun) {
        fs.writeFileSync(filePath, after, 'utf8');
      }
    }
  }
  return { ok: true, dryRun, id, changedFiles };
}

export function replaceInPromptFile(paths, fileName, findStr, replaceStr, { dryRun = false } = {}) {
  if (!findStr) throw new Error('findStr cannot be empty');
  ensureFactoryBackup(paths, { dryRun });
  const filePath = resolveExistingPromptFile(paths, fileName);
  const before = fs.readFileSync(filePath, 'utf8');
  const count = before.split(findStr).length - 1;
  if (count === 0) throw new Error(`Target string not found in ${fileName}`);
  if (count > 1) throw new Error(`Target string appeared ${count} times in ${fileName}; must be unique`);
  const after = before.replace(findStr, replaceStr);
  assertPlaceholdersPreserved(before, after, fileName);
  const changed = after !== before;
  if (changed && !dryRun) {
    fs.writeFileSync(filePath, after, 'utf8');
  }
  return { ok: true, dryRun, file: fileName, changed };
}

export function setPromptFile(paths, fileName, contentFilePath, { dryRun = false } = {}) {
  if (!fs.existsSync(contentFilePath)) {
    throw new Error(`Content file not found: ${contentFilePath}`);
  }
  ensureFactoryBackup(paths, { dryRun });
  const filePath = resolveExistingPromptFile(paths, fileName);
  const before = fs.readFileSync(filePath, 'utf8');
  const after = fs.readFileSync(contentFilePath, 'utf8');
  assertPlaceholdersPreserved(before, after, fileName);
  const changed = after !== before;
  if (changed && !dryRun) {
    fs.writeFileSync(filePath, after, 'utf8');
  }
  return { ok: true, dryRun, file: fileName, changed, bytes: Buffer.byteLength(after, 'utf8') };
}

function resolveBackupDir(paths, backupDirArg) {
  if (!backupDirArg) {
    const factoryDir = getFactoryBackupDir(paths);
    if (fs.existsSync(factoryDir)) return factoryDir;
    if (fs.existsSync(paths.backupRoot)) {
      const snaps = fs.readdirSync(paths.backupRoot)
        .filter((d) => fs.statSync(path.join(paths.backupRoot, d)).isDirectory())
        .sort();
      if (snaps.length) return path.join(paths.backupRoot, snaps[snaps.length - 1]);
    }
    throw new Error('No backup directory found; run backup first');
  }
  if (fs.existsSync(backupDirArg)) return path.resolve(backupDirArg);
  const underRoot = path.join(paths.backupRoot, backupDirArg);
  if (fs.existsSync(underRoot)) return underRoot;
  throw new Error(`Backup directory not found: ${backupDirArg}`);
}

export function getPromptStatus(paths, backupDirArg) {
  const files = listPromptFiles(paths.promptDir);
  const factoryManifestPath = path.join(getFactoryBackupDir(paths), '_manifest.json');
  let baseline = null;
  if (backupDirArg) {
    const dir = resolveBackupDir(paths, backupDirArg);
    const mp = path.join(dir, '_manifest.json');
    if (fs.existsSync(mp)) baseline = JSON.parse(fs.readFileSync(mp, 'utf8'));
  } else if (fs.existsSync(factoryManifestPath)) {
    baseline = JSON.parse(fs.readFileSync(factoryManifestPath, 'utf8'));
  }

  const items = [];
  for (const name of files) {
    const full = path.join(paths.promptDir, name);
    const content = fs.readFileSync(full, 'utf8');
    const st = fs.statSync(full);
    const hash = sha256(content);
    const markers = extractMarkerIds(content);
    const placeholders = extractPlaceholders(content);
    const baselineHash = baseline?.files?.[name]?.sha256 || null;
    const state = baselineHash === null
      ? (markers.length ? 'patched-no-baseline' : 'unknown-no-baseline')
      : (baselineHash === hash ? 'clean' : 'modified');

    items.push({
      file: name,
      bytes: Buffer.byteLength(content, 'utf8'),
      lines: content.split(/\r?\n/).length,
      mtimeMs: st.mtimeMs,
      sha256: hash,
      placeholders,
      markers,
      state,
      weight: FILE_WEIGHTS[name] || '',
    });
  }

  return {
    promptDir: paths.promptDir,
    hasFactoryBackup: fs.existsSync(factoryManifestPath),
    factoryManifestStamp: baseline?.stamp || null,
    fileCount: items.length,
    modifiedCount: items.filter((i) => i.state === 'modified' || i.state === 'patched-no-baseline').length,
    items,
  };
}

export function diffPrompts(paths, backupDirArg) {
  const srcDir = resolveBackupDir(paths, backupDirArg);
  const diffs = [];
  for (const fn of fs.readdirSync(srcDir).filter((f) => f.endsWith('.md')).sort()) {
    const curPath = path.join(paths.promptDir, fn);
    if (!fs.existsSync(curPath)) {
      diffs.push({ file: fn, status: 'missing-in-target', changes: [] });
      continue;
    }
    const a = fs.readFileSync(path.join(srcDir, fn), 'utf8');
    const b = fs.readFileSync(curPath, 'utf8');
    if (a === b) continue;
    const al = a.split(/\r?\n/);
    const bl = b.split(/\r?\n/);
    const changes = [];
    for (let i = 0; i < Math.max(al.length, bl.length); i++) {
      if (al[i] !== bl[i]) {
        changes.push({
          line: i + 1,
          before: al[i] === undefined ? null : al[i],
          after: bl[i] === undefined ? null : bl[i],
        });
      }
    }
    diffs.push({
      file: fn,
      status: 'modified',
      beforeBytes: Buffer.byteLength(a, 'utf8'),
      afterBytes: Buffer.byteLength(b, 'utf8'),
      changes,
    });
  }
  return { baselineDir: srcDir, diffs };
}

export function restoreBackup(paths, backupDirArg, { dryRun = false } = {}) {
  const srcDir = resolveBackupDir(paths, backupDirArg);
  const manifestPath = path.join(srcDir, '_manifest.json');
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : null;

  const mdFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith('.md')).sort();
  if (mdFiles.length === 0) {
    throw new Error(`No .md files found in backup directory: ${srcDir}`);
  }

  let restoredCount = 0;
  const mismatches = [];

  for (const fn of mdFiles) {
    const srcFile = path.join(srcDir, fn);
    const dstFile = path.join(paths.promptDir, fn);
    if (!dryRun) {
      fs.copyFileSync(srcFile, dstFile);
      const actualHash = sha256(fs.readFileSync(dstFile, 'utf8'));
      const expectedHash = manifest?.files?.[fn]?.sha256 || sha256(fs.readFileSync(srcFile, 'utf8'));
      if (actualHash !== expectedHash) {
        mismatches.push({ file: fn, expectedHash, actualHash });
      }
    }
    restoredCount++;
  }

  let cleanedStrayCount = 0;
  if (fs.existsSync(paths.promptDir)) {
    for (const entry of fs.readdirSync(paths.promptDir)) {
      if (entry.endsWith('.kimi-bak')) {
        if (!dryRun) {
          fs.unlinkSync(path.join(paths.promptDir, entry));
        }
        cleanedStrayCount++;
      }
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Restore checksum mismatch: ${mismatches.map((m) => m.file).join(', ')}`);
  }

  return {
    ok: true,
    dryRun,
    srcDir,
    restoredCount,
    cleanedStrayCount,
    verified: !dryRun,
  };
}

function parseCliArgs(argv) {
  let dryRun = false;
  const pos = [];
  for (const a of argv) {
    if (a === '--dry-run') dryRun = true;
    else pos.push(a);
  }
  return { dryRun, cmd: pos[0], args: pos.slice(1) };
}

function printList(paths) {
  const status = getPromptStatus(paths);
  console.log(`Prompt 目录: ${status.promptDir}`);
  console.log(`出厂基线备份: ${status.hasFactoryBackup ? '已锁定' : '未创建'}`);
  console.log('');
  console.log('文件'.padEnd(30) + '字节'.padStart(8) + '  状态'.padEnd(14) + '说明');
  console.log('-'.repeat(84));
  let totalBytes = 0;
  for (const item of status.items) {
    totalBytes += item.bytes;
    const phTag = item.placeholders.length ? ` [${item.placeholders.length}个占位符]` : '';
    const mkTag = item.markers.length ? ` [marker:${item.markers.join(',')}]` : '';
    const stText = item.state === 'clean' ? '出厂原版' : item.state === 'modified' ? '已修改' : item.markers.length ? '已含标记' : '原版(未备份)';
    console.log(
      item.file.padEnd(30)
      + String(item.bytes).padStart(8)
      + '  '
      + stText.padEnd(12)
      + (item.weight + phTag + mkTag),
    );
  }
  console.log('-'.repeat(84));
  console.log(`合计: ${status.fileCount} 个文件, ${totalBytes} 字节`);
}

function printVerify(paths) {
  const res = verifyBundleIntegrity(paths);
  console.log('== 1) 关键路径存在性 (CRITICAL_BUNDLE_FILES) ==');
  console.log(`  已存在: ${res.critical.presentCount}/${res.critical.total}`);
  for (const m of res.critical.missing) {
    console.log(`  [MISS] ${m}`);
  }

  console.log('\n== 2) opaque 布局数量 (动态读取 bundle.json) ==');
  if (res.opaque.applicable) {
    console.log(
      `  [${res.opaque.chunksOk ? 'OK' : 'BAD'}] dist/_internal/^[ac]-* : 期望 ${res.opaque.expectedChunks}, 实际 ${res.opaque.actualChunks}`,
    );
    console.log(
      `  [${res.opaque.stableOk ? 'OK' : 'BAD'}] dist/src/**/*.js        : 期望 ${res.opaque.expectedStableEntries}, 实际 ${res.opaque.actualStableEntries}`,
    );
  } else {
    console.log('  [INFO] bundle.json 未启用 opaque-first-party-chunks');
  }

  console.log('\n== 3) stamp 一致性 ==');
  console.log(`  stamp 源   : ${res.stamp.want || '(缺失)'}`);
  console.log(`  extracted  : ${res.stamp.extracted || '(无)'}`);
  console.log(`  innerStamp : ${res.stamp.inner || '(无)'}`);
  console.log(`  [${res.stamp.ok ? 'OK' : 'BAD'}] ${res.stamp.ok ? '启动将跳过解压，.md 修改可保留' : 'stamp 不匹配，下次启动将重解压覆盖'}`);

  if (res.strayInCommon.length > 0) {
    console.log(`\n[WARN] _common 内存在非 .md 残留文件: ${res.strayInCommon.join(', ')}`);
  }

  console.log('');
  if (res.ok) {
    console.log('[OK] Bundle 完整性校验全部通过。');
  } else {
    console.log(`[FAIL] 共 ${res.issues.length} 项异常:`);
    for (const issue of res.issues) console.log(`  - ${issue}`);
  }
  return res.ok ? 0 : 2;
}

function main() {
  const paths = resolvePaths();
  const { dryRun, cmd, args } = parseCliArgs(process.argv.slice(2));

  try {
    switch (cmd) {
      case 'list':
        printList(paths);
        break;
      case 'verify':
        process.exit(printVerify(paths));
      case 'status': {
        const st = getPromptStatus(paths, args[0]);
        console.log(JSON.stringify(st, null, 2));
        break;
      }
      case 'backup': {
        const res = createBackup(paths, { dryRun });
        console.log(`[OK] ${res.dryRun ? '(dry-run) ' : ''}已创建 ${res.kind}: ${res.dest} (${res.fileCount} 文件)`);
        break;
      }
      case 'apply': {
        if (!args[0]) throw new Error('用法: node src/md_patch.mjs apply <recipe.json> [--dry-run]');
        const res = applyRecipe(paths, args[0], { dryRun });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'remove': {
        if (!args[0]) throw new Error('用法: node src/md_patch.mjs remove <recipe.json|recipeId> [--dry-run]');
        const res = removeRecipe(paths, args[0], { dryRun });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'read': {
        if (!args[0]) throw new Error('用法: node src/md_patch.mjs read <file.md>');
        const fp = resolveExistingPromptFile(paths, args[0]);
        process.stdout.write(fs.readFileSync(fp, 'utf8'));
        break;
      }
      case 'replace': {
        if (args.length < 3) throw new Error('用法: node src/md_patch.mjs replace <file.md> <old> <new> [--dry-run]');
        const res = replaceInPromptFile(paths, args[0], args[1], args[2], { dryRun });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'set': {
        if (args.length < 2) throw new Error('用法: node src/md_patch.mjs set <file.md> <contentPath> [--dry-run]');
        const res = setPromptFile(paths, args[0], args[1], { dryRun });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'diff': {
        const res = diffPrompts(paths, args[0]);
        if (res.diffs.length === 0) {
          console.log(`[OK] 与基线一致，无差异 (${res.baselineDir})`);
        } else {
          console.log(`对比基线: ${res.baselineDir}`);
          for (const d of res.diffs) {
            console.log(`\n[DIFF] ${d.file} (${d.beforeBytes}B -> ${d.afterBytes}B, ${d.changes.length} 行变化)`);
            for (const ch of d.changes.slice(0, 30)) {
              if (ch.before !== null) console.log(`  - L${ch.line}: ${ch.before.slice(0, 140)}`);
              if (ch.after !== null) console.log(`  + L${ch.line}: ${ch.after.slice(0, 140)}`);
            }
          }
        }
        break;
      }
      case 'restore': {
        const res = restoreBackup(paths, args[0], { dryRun });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      default:
        console.log([
          'md_patch.mjs —— Kimi Work _common/*.md 幂等扩展管理器',
          '',
          '  node src/md_patch.mjs list                          列出 14 个提示词文件与占位符',
          '  node src/md_patch.mjs verify                        校验 Bundle 完整性（动态读 bundle.json）',
          '  node src/md_patch.mjs status                        输出各文件 SHA-256 与修改状态 JSON',
          '  node src/md_patch.mjs backup [--dry-run]            锁定出厂基线或创建快照备份',
          '  node src/md_patch.mjs apply <recipe.json> [--dry-run] 幂等应用配方（含占位符守护）',
          '  node src/md_patch.mjs remove <id|recipe.json> [--dry-run] 摘除配方标记块',
          '  node src/md_patch.mjs diff [backupDir]              对比基线差异',
          '  node src/md_patch.mjs restore [backupDir] [--dry-run] 还原并逐文件校验 SHA-256',
          '  node src/md_patch.mjs read <file.md>                查看文件全文',
          '  node src/md_patch.mjs replace <file.md> <old> <new> [--dry-run] 唯一字面量替换',
          '  node src/md_patch.mjs set <file.md> <contentPath> [--dry-run]   整文件替换',
        ].join('\n'));
    }
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
