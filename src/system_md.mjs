import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths, sha256 } from './paths.mjs';
import { extractMarkerIds, makeBlock } from './md_patch.mjs';

/**
 * All 20 template variables injected by Kimi Code 1.5.1's Vue() in out/controller-*.cjs.
 */
export const TEMPLATE_VARIABLES = [
  'base_prompt',
  'product_name',
  'role_additional',
  'reply_style_guide',
  'notify_user_guidance',
  'todo_list_guidance',
  'coding_section',
  'delivering_work_section',
  'os',
  'windows_notes',
  'shell',
  'cwd',
  'cwd_listing',
  'agents_md',
  'agents_section',
  'additional_dirs_info',
  'additional_dirs_section',
  'skills',
  'skills_section',
  'plugin_sections',
];

const TEMPLATE_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTs(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function collectAsarFiles(node, prefix = '', acc = []) {
  const files = node?.files;
  if (!files || typeof files !== 'object') return acc;
  for (const [name, entry] of Object.entries(files)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry && entry.files) {
      collectAsarFiles(entry, rel, acc);
    } else if (entry) {
      acc.push({ path: rel, entry });
    }
  }
  return acc;
}

/**
 * Read a file from a Chromium Electron ASAR archive strictly read-only.
 * Supports either an exact relative path (e.g. 'package.json') or a RegExp (e.g. /^out\/controller-.*\.cjs$/).
 */
export function readAsarFile(asarPath, relOrRegex) {
  if (!asarPath || !fs.existsSync(asarPath)) {
    throw new Error(`ASAR archive not found: ${asarPath}`);
  }
  const fd = fs.openSync(asarPath, 'r');
  try {
    const pre = Buffer.alloc(16);
    fs.readSync(fd, pre, 0, 16, 0);
    const dataOffset = 8 + pre.readUInt32LE(4);
    const jsonLen = pre.readUInt32LE(12);
    if (dataOffset < 16 || jsonLen <= 0) {
      throw new Error(`Invalid ASAR header layout in ${asarPath}`);
    }

    const headerBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, headerBuf, 0, jsonLen, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));
    const allEntries = collectAsarFiles(header);

    let matched = null;
    if (relOrRegex instanceof RegExp) {
      matched = allEntries.find((item) => relOrRegex.test(item.path)) || null;
    } else {
      const target = String(relOrRegex || '').replaceAll('\\', '/').replace(/^\/+/, '');
      matched = allEntries.find((item) => item.path === target) || null;
    }

    if (!matched) {
      throw new Error(`Entry matching ${String(relOrRegex)} not found in ${asarPath}`);
    }
    if (matched.entry.unpacked) {
      throw new Error(`Entry ${matched.path} is unpacked outside ASAR`);
    }

    const size = Number(matched.entry.size || 0);
    const offset = Number(matched.entry.offset || 0);
    const out = Buffer.alloc(size);
    if (size > 0) {
      fs.readSync(fd, out, 0, size, dataOffset + offset);
    }
    return {
      path: matched.path,
      size,
      text: out.toString('utf8'),
      buffer: out,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function unescapeJsLiteralChar(quote, next) {
  if (next === 'n') return '\n';
  if (next === 'r') return '\r';
  if (next === 't') return '\t';
  if (next === '$' && quote === '`') return '$';
  if (next === '\\' || next === '`' || next === '"' || next === "'") return next;
  return next ?? '';
}

function extractJsStringLiteral(src, anchorCandidates) {
  let idx = -1;
  for (const anchor of anchorCandidates) {
    idx = src.indexOf(anchor);
    if (idx !== -1) break;
  }
  if (idx === -1) return null;

  let start = idx;
  while (start > 0) {
    const ch = src[start - 1];
    if (ch === '`' || ch === '"' || ch === "'") {
      let bs = 0;
      let p = start - 2;
      while (p >= 0 && src[p] === '\\') {
        bs++;
        p--;
      }
      if (bs % 2 === 0) {
        start -= 1;
        break;
      }
    }
    start--;
  }

  const quote = src[start];
  if (quote !== '`' && quote !== '"' && quote !== "'") return null;

  let out = '';
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === quote) {
      return { quote, start, end: i, text: out };
    }
    if (ch === '\\') {
      out += unescapeJsLiteralChar(quote, src[i + 1]);
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return null;
}

const PROMPT_ANCHORS = {
  mainTemplate: [
    'You are \\${product_name}, an interactive general AI agent',
    'You are ${product_name}, an interactive general AI agent',
  ],
  codingSection: [
    '# Coding\n\nWrite code that fits',
    '# Coding\\n\\nWrite code that fits',
  ],
  deliveringWorkSection: [
    '# Delivering work\n\nDo what was asked. Goals',
    '# Delivering work\\n\\nDo what was asked. Goals',
  ],
  deliveringWorkReadOnlySection: [
    '# Delivering work\n\nDo what was asked. Find causes',
    '# Delivering work\\n\\nDo what was asked. Find causes',
  ],
  projectInfoSection: [
    '# Project information\\n\\nWhen working in subdirectories',
    '# Project information\n\nWhen working in subdirectories',
  ],
};

/**
 * Extract all 5 built-in system prompt templates read-only from Kimi Code app.asar controller bundle.
 */
export function extractBuiltinPromptsFromAsar(asarPath) {
  const stat = fs.statSync(asarPath);
  const controller = readAsarFile(asarPath, /^out\/controller-.*\.cjs$/);
  const templates = {};
  const missing = [];

  for (const [key, anchors] of Object.entries(PROMPT_ANCHORS)) {
    const res = extractJsStringLiteral(controller.text, anchors);
    if (!res || !res.text.trim()) {
      missing.push(key);
    } else {
      templates[key] = res.text;
    }
  }
  if (missing.length > 0) {
    throw new Error(`Failed to extract built-in prompt templates (${missing.join(', ')}) from ${controller.path}`);
  }

  const totalChars = Object.values(templates).reduce((acc, s) => acc + s.length, 0);
  const combinedHash = sha256(JSON.stringify(templates));

  return {
    controllerFile: controller.path,
    asarSizeBytes: stat.size,
    templates,
    totalChars,
    sha256: combinedHash,
  };
}

function extractTemplateVars(text) {
  const found = [];
  let m;
  TEMPLATE_VAR_RE.lastIndex = 0;
  while ((m = TEMPLATE_VAR_RE.exec(String(text || ''))) !== null) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

/**
 * Inspect ~/.kimi-code/SYSTEM.md matching Kimi Code 1.5.1 ode() activation semantics.
 */
export function inspectSystemMd(systemMdPath) {
  const exists = Boolean(systemMdPath && fs.existsSync(systemMdPath));
  const bakOriginalExists = Boolean(systemMdPath && fs.existsSync(`${systemMdPath}.bak-original`));
  if (!exists) {
    return {
      exists: false,
      path: systemMdPath || null,
      bytes: 0,
      chars: 0,
      sha256: null,
      mtimeMs: null,
      mtimeIso: null,
      mode: 'disabled',
      usesBasePrompt: false,
      templateVarsUsed: [],
      managedBlocks: [],
      bakOriginalExists,
    };
  }

  const stat = fs.statSync(systemMdPath);
  const raw = fs.readFileSync(systemMdPath, 'utf8');
  const trimmed = raw.trim();
  const usesBasePrompt = raw.includes('${base_prompt}');
  const mode = trimmed.length === 0 ? 'disabled' : usesBasePrompt ? 'extends-base' : 'full-replace';

  return {
    exists: true,
    path: systemMdPath,
    bytes: Buffer.byteLength(raw, 'utf8'),
    chars: raw.length,
    sha256: sha256(raw),
    mtimeMs: stat.mtimeMs,
    mtimeIso: new Date(stat.mtimeMs).toISOString(),
    mode,
    usesBasePrompt,
    templateVarsUsed: extractTemplateVars(raw),
    managedBlocks: extractMarkerIds(raw),
    bakOriginalExists,
  };
}

export function backupSystemMd(systemMdPath, { dryRun = false } = {}) {
  if (!systemMdPath || !fs.existsSync(systemMdPath)) {
    return { ok: true, dryRun, skipped: true, reason: 'SYSTEM.md does not exist' };
  }
  const bakOriginal = `${systemMdPath}.bak-original`;
  const current = fs.readFileSync(systemMdPath, 'utf8');
  if (!fs.existsSync(bakOriginal)) {
    if (extractMarkerIds(current).length > 0) {
      throw new Error('Refusing to lock dirty SYSTEM.md.bak-original: file already contains kimicode-ext block');
    }
    if (!dryRun) {
      fs.copyFileSync(systemMdPath, bakOriginal);
    }
    return { ok: true, dryRun, kind: 'bak-original', dest: bakOriginal };
  }

  let snapPath = `${systemMdPath}.bak-${formatTs()}`;
  let seq = 1;
  while (fs.existsSync(snapPath)) {
    snapPath = `${systemMdPath}.bak-${formatTs()}-${seq++}`;
  }
  if (!dryRun) {
    fs.copyFileSync(systemMdPath, snapPath);
  }
  return { ok: true, dryRun, kind: 'snapshot', dest: snapPath };
}

function ensureOriginalBackup(systemMdPath) {
  const bakOriginal = `${systemMdPath}.bak-original`;
  if (!fs.existsSync(systemMdPath) || fs.existsSync(bakOriginal)) {
    return { created: false, dest: bakOriginal };
  }
  const current = fs.readFileSync(systemMdPath, 'utf8');
  if (extractMarkerIds(current).length > 0) {
    return { created: false, warning: 'SYSTEM.md already contains kimicode-ext block without bak-original' };
  }
  fs.copyFileSync(systemMdPath, bakOriginal);
  return { created: true, dest: bakOriginal };
}

/**
 * Apply an extension or replacement to ~/.kimi-code/SYSTEM.md cleanly and idempotently.
 */
export function applySystemMd(systemMdPath, { mode = 'extend', content, blockId = 'custom', dryRun = false } = {}) {
  if (!systemMdPath) throw new Error('Target SYSTEM.md path is required');
  if (mode !== 'extend' && mode !== 'replace') {
    throw new Error(`Invalid mode "${mode}": expected "extend" or "replace"`);
  }
  if (!blockId || !/^[a-zA-Z0-9._-]+$/.test(blockId)) {
    throw new Error(`Invalid blockId: ${blockId}`);
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Content must be a non-empty string');
  }

  const existed = fs.existsSync(systemMdPath);
  const before = existed ? fs.readFileSync(systemMdPath, 'utf8') : '';
  const warnings = [];
  let next;

  if (mode === 'extend') {
    const block = makeBlock(blockId, content);
    const re = new RegExp(
      `<!--\\s*kimicode-ext:${escapeRegExp(blockId)}:begin\\s*-->[\\s\\S]*?<!--\\s*kimicode-ext:${escapeRegExp(blockId)}:end\\s*-->`,
      'g',
    );
    const normalizedBefore = before.replace(/\r\n/g, '\n');
    if (!existed || !normalizedBefore.trim()) {
      next = `\${base_prompt}\n\n${block}\n`;
    } else {
      let working = normalizedBefore;
      if (!working.includes('${base_prompt}')) {
        working = `\${base_prompt}\n\n${working.replace(/^\n+/, '')}`;
        warnings.push('Prepended missing ${base_prompt} to keep extend mode intact.');
      }
      if (re.test(working)) {
        next = working.replace(re, block).replace(/\n*$/, '\n');
      } else {
        next = `${working.replace(/\n+$/, '')}\n\n${block}\n`;
      }
    }
  } else {
    next = `${content.replace(/\r\n/g, '\n').replace(/\n*$/, '')}\n`;
    if (!next.includes('${base_prompt}')) {
      warnings.push('usesBasePrompt=false: full replacement suppresses built-in system prompt unless ${base_prompt} is included.');
      for (const criticalVar of ['${agents_section}', '${skills_section}', '${plugin_sections}']) {
        if (!next.includes(criticalVar)) {
          warnings.push(`Missing dynamic placeholder ${criticalVar} in replace mode.`);
        }
      }
    }
  }

  const changed = !existed || next !== before;
  let backup = null;
  if (changed && !dryRun) {
    if (existed) {
      backup = ensureOriginalBackup(systemMdPath);
    }
    fs.mkdirSync(path.dirname(systemMdPath), { recursive: true });
    fs.writeFileSync(systemMdPath, next, 'utf8');
  }

  const usesBasePrompt = next.includes('${base_prompt}');
  return {
    ok: true,
    dryRun,
    path: systemMdPath,
    mode,
    existed,
    changed,
    usesBasePrompt,
    backup,
    warnings,
    bytes: Buffer.byteLength(next, 'utf8'),
    sha256: sha256(next),
  };
}

export function removeSystemMdBlock(systemMdPath, blockId = 'custom', { dryRun = false, deleteIfEmpty = false } = {}) {
  if (!systemMdPath || !fs.existsSync(systemMdPath)) {
    return { ok: true, dryRun, path: systemMdPath, blockId, existed: false, changed: false, deleted: false };
  }
  const before = fs.readFileSync(systemMdPath, 'utf8');
  const re = new RegExp(
    `(?:\\r?\\n)*<!--\\s*kimicode-ext:${escapeRegExp(blockId)}:begin\\s*-->[\\s\\S]*?<!--\\s*kimicode-ext:${escapeRegExp(blockId)}:end\\s*-->(?:\\r?\\n)*`,
    'g',
  );
  if (!re.test(before)) {
    return { ok: true, dryRun, path: systemMdPath, blockId, existed: true, changed: false, deleted: false };
  }

  const replaced = before.replace(re, (_m, offset, full) => {
    if (offset === 0 || offset + _m.length >= full.length) return '';
    return '\n\n';
  }).replace(/(?:\r?\n)+$/, '');
  const next = replaced ? `${replaced}\n` : '';
  const strippedBase = next.replaceAll('${base_prompt}', '').trim();
  const onlyBasePromptRemaining = next.trim().length > 0 && strippedBase.length === 0;
  const shouldDelete = Boolean(deleteIfEmpty && (!next.trim() || onlyBasePromptRemaining));

  if (!dryRun) {
    if (shouldDelete) {
      fs.unlinkSync(systemMdPath);
    } else {
      fs.writeFileSync(systemMdPath, next, 'utf8');
    }
  }

  return {
    ok: true,
    dryRun,
    path: systemMdPath,
    blockId,
    existed: true,
    changed: true,
    onlyBasePromptRemaining,
    deleted: shouldDelete,
    note: onlyBasePromptRemaining && !shouldDelete
      ? 'Only ${base_prompt} remains; pass --delete-if-empty to remove SYSTEM.md cleanly.'
      : null,
  };
}

export function restoreSystemMd(systemMdPath, { dryRun = false } = {}) {
  const bakOriginal = `${systemMdPath}.bak-original`;
  if (!fs.existsSync(bakOriginal)) {
    throw new Error(`Original backup not found: ${bakOriginal}`);
  }
  const content = fs.readFileSync(bakOriginal, 'utf8');
  if (!dryRun) {
    fs.copyFileSync(bakOriginal, systemMdPath);
  }
  return {
    ok: true,
    dryRun,
    path: systemMdPath,
    restoredFrom: bakOriginal,
    bytes: Buffer.byteLength(content, 'utf8'),
    sha256: sha256(content),
  };
}

/**
 * Safely revert SYSTEM.md to factory default:
 * - If SYSTEM.md.bak-original exists, restore it.
 * - Otherwise, save a timestamped snapshot and unlink the single SYSTEM.md file so ode() falls back to built-in templates.
 */
export function disableSystemMd(systemMdPath, { dryRun = false } = {}) {
  if (!systemMdPath || !fs.existsSync(systemMdPath)) {
    return { ok: true, dryRun, path: systemMdPath, action: 'noop', reason: 'SYSTEM.md does not exist' };
  }
  const bakOriginal = `${systemMdPath}.bak-original`;
  if (fs.existsSync(bakOriginal)) {
    const res = restoreSystemMd(systemMdPath, { dryRun });
    return { ...res, action: 'restored-original' };
  }
  let snapPath = `${systemMdPath}.bak-${formatTs()}`;
  let seq = 1;
  while (fs.existsSync(snapPath)) {
    snapPath = `${systemMdPath}.bak-${formatTs()}-${seq++}`;
  }
  if (!dryRun) {
    fs.copyFileSync(systemMdPath, snapPath);
    fs.unlinkSync(systemMdPath);
  }
  return {
    ok: true,
    dryRun,
    path: systemMdPath,
    action: 'backed-up-and-removed',
    snapshot: snapPath,
  };
}

function interpolateZo(template, vars) {
  return String(template || '').replace(TEMPLATE_VAR_RE, (full, name) => {
    const val = vars[name];
    if (typeof val === 'string') return val;
    if (typeof val === 'number') return String(val);
    return full;
  });
}

/**
 * Render a SYSTEM.md preview replicating Kimi Code 1.5.1 Zo() / Vue() / Hue() expansion.
 */
export function renderSystemMdPreview(templateText, { builtinTemplates = null, vars = {} } = {}) {
  const defaults = {
    product_name: 'Kimi Code CLI',
    role_additional: '',
    reply_style_guide:
      "Your text replies render as Markdown in the user's terminal. Keep structure light and shallow.",
    notify_user_guidance: '',
    todo_list_guidance: '',
    os: process.platform === 'win32' ? 'Windows' : process.platform,
    windows_notes:
      process.platform === 'win32'
        ? '\n\nIMPORTANT: You are on Windows. The Bash tool runs through Git Bash.\n\n'
        : '',
    shell: 'bash (`/bin/bash`)',
    cwd: process.cwd(),
    cwd_listing: '(workspace files)',
    agents_md: '',
    agents_section: '',
    additional_dirs_info: '',
    additional_dirs_section: '',
    skills: '',
    skills_section: '',
    plugin_sections: '',
    coding_section: builtinTemplates?.codingSection ? `${builtinTemplates.codingSection}\n` : '# Coding\n\n',
    delivering_work_section: builtinTemplates?.deliveringWorkSection
      ? `${interpolateZo(builtinTemplates.deliveringWorkSection, { plan_mode_guidance: '', todo_list_guidance: '', ...vars })}\n`
      : '# Delivering work\n\n',
  };

  const merged = { ...defaults, ...vars };
  if (!vars.agents_section && merged.agents_md && builtinTemplates?.projectInfoSection) {
    merged.agents_section = interpolateZo(builtinTemplates.projectInfoSection, {
      agents_md: merged.agents_md,
      agents_md_update: " If you change anything an `AGENTS.md` documents, update that `AGENTS.md` to match.",
    });
  }

  if (merged.base_prompt === undefined && builtinTemplates?.mainTemplate) {
    merged.base_prompt = interpolateZo(builtinTemplates.mainTemplate, merged);
  }

  return interpolateZo(templateText, merged);
}

function parseCliArgs(argv) {
  const flags = {
    dryRun: false,
    deleteIfEmpty: false,
    mode: 'extend',
    id: 'custom',
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--delete-if-empty') flags.deleteIfEmpty = true;
    else if (a === '--file') flags.file = argv[++i];
    else if (a === '--mode') flags.mode = argv[++i];
    else if (a === '--id') flags.id = argv[++i];
    else if (a === '--out') flags.out = argv[++i];
    else if (a === '--asar') flags.asar = argv[++i];
    else if (a === '--target') flags.target = argv[++i];
    else if (a === '--cwd') flags.cwd = argv[++i];
    else pos.push(a);
  }
  return { cmd: pos[0], flags, args: pos.slice(1) };
}

function writeBuiltinExtract(extracted, outTarget) {
  const target = path.resolve(outTarget);
  if (target.endsWith('.json')) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(extracted, null, 2), 'utf8');
    return { format: 'json', outPath: target };
  }
  fs.mkdirSync(target, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(extracted.templates)) {
    const fileOut = path.join(target, `${name}.md`);
    fs.writeFileSync(fileOut, content, 'utf8');
    written.push(fileOut);
  }
  const metaOut = path.join(target, '_manifest.json');
  fs.writeFileSync(
    metaOut,
    JSON.stringify(
      {
        controllerFile: extracted.controllerFile,
        asarSizeBytes: extracted.asarSizeBytes,
        totalChars: extracted.totalChars,
        sha256: extracted.sha256,
        templateVariables: TEMPLATE_VARIABLES,
      },
      null,
      2,
    ),
    'utf8',
  );
  written.push(metaOut);
  return { format: 'dir', outPath: target, files: written };
}

function main() {
  const paths = resolvePaths();
  const { cmd, flags } = parseCliArgs(process.argv.slice(2));
  const systemMdPath = flags.target ? path.resolve(flags.target) : paths.kimiCodeSystemMd;
  const asarPath = flags.asar ? path.resolve(flags.asar) : paths.kimiCodeAsar;

  try {
    switch (cmd) {
      case 'status': {
        const status = inspectSystemMd(systemMdPath);
        let builtin = null;
        if (asarPath && fs.existsSync(asarPath)) {
          const ex = extractBuiltinPromptsFromAsar(asarPath);
          builtin = {
            controllerFile: ex.controllerFile,
            asarSizeBytes: ex.asarSizeBytes,
            templateCount: Object.keys(ex.templates).length,
            totalChars: ex.totalChars,
            sha256: ex.sha256,
          };
        }
        console.log(JSON.stringify({ systemMd: status, builtin, supportedVariables: TEMPLATE_VARIABLES }, null, 2));
        break;
      }
      case 'extract-builtin': {
        const extracted = extractBuiltinPromptsFromAsar(asarPath);
        if (flags.out) {
          const saved = writeBuiltinExtract(extracted, flags.out);
          console.log(JSON.stringify({
            ok: true,
            controllerFile: extracted.controllerFile,
            totalChars: extracted.totalChars,
            sha256: extracted.sha256,
            ...saved,
          }, null, 2));
        } else {
          console.log(JSON.stringify({
            controllerFile: extracted.controllerFile,
            asarSizeBytes: extracted.asarSizeBytes,
            totalChars: extracted.totalChars,
            sha256: extracted.sha256,
            lengths: Object.fromEntries(Object.entries(extracted.templates).map(([k, v]) => [k, v.length])),
            supportedVariables: TEMPLATE_VARIABLES,
          }, null, 2));
        }
        break;
      }
      case 'apply': {
        if (!flags.file) throw new Error('请使用 --file <markdown-file> 指定待写入内容');
        const content = fs.readFileSync(path.resolve(flags.file), 'utf8');
        const res = applySystemMd(systemMdPath, {
          mode: flags.mode,
          content,
          blockId: flags.id,
          dryRun: flags.dryRun,
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'remove': {
        const res = removeSystemMdBlock(systemMdPath, flags.id, {
          dryRun: flags.dryRun,
          deleteIfEmpty: flags.deleteIfEmpty,
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'preview': {
        const builtin = asarPath && fs.existsSync(asarPath) ? extractBuiltinPromptsFromAsar(asarPath).templates : null;
        const raw = flags.file
          ? fs.readFileSync(path.resolve(flags.file), 'utf8')
          : fs.existsSync(systemMdPath)
            ? fs.readFileSync(systemMdPath, 'utf8')
            : '${base_prompt}';
        const rendered = renderSystemMdPreview(raw, {
          builtinTemplates: builtin,
          vars: flags.cwd ? { cwd: flags.cwd } : {},
        });
        console.log(rendered);
        break;
      }
      case 'backup': {
        console.log(JSON.stringify(backupSystemMd(systemMdPath, { dryRun: flags.dryRun }), null, 2));
        break;
      }
      case 'restore': {
        console.log(JSON.stringify(restoreSystemMd(systemMdPath, { dryRun: flags.dryRun }), null, 2));
        break;
      }
      case 'disable': {
        console.log(JSON.stringify(disableSystemMd(systemMdPath, { dryRun: flags.dryRun }), null, 2));
        break;
      }
      default:
        console.log([
          'system_md.mjs —— Kimi Code 1.5.x 原生 SYSTEM.md 提示词管理器',
          '',
          '  node src/system_md.mjs status',
          '  node src/system_md.mjs extract-builtin [--out <dir|file.json>]',
          '  node src/system_md.mjs apply --file <md> [--mode extend|replace] [--id <id>] [--dry-run]',
          '  node src/system_md.mjs remove [--id <id>] [--delete-if-empty] [--dry-run]',
          '  node src/system_md.mjs preview [--file <md>] [--cwd <dir>]',
          '  node src/system_md.mjs backup [--dry-run]',
          '  node src/system_md.mjs restore [--dry-run]',
          '  node src/system_md.mjs disable [--dry-run]',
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
