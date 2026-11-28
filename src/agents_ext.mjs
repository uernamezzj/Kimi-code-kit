import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from './paths.mjs';
import { extractMarkerIds, listPromptFiles } from './md_patch.mjs';
import { inspectWire, resolveWirePath } from './wire.mjs';

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeAgentsBlock(id, content) {
  return `<!-- kimicode-ext:${id}:begin -->\n${String(content).replace(/\r\n/g, '\n').trim()}\n<!-- kimicode-ext:${id}:end -->`;
}

/**
 * Validate a Skill directory's SKILL.md frontmatter (name + description).
 */
export function validateSkill(skillDir) {
  const resolved = path.resolve(skillDir);
  const skillMdPath = path.join(resolved, 'SKILL.md');
  const issues = [];
  if (!fs.existsSync(skillMdPath)) {
    return { valid: false, skillDir: resolved, name: null, description: null, issues: ['SKILL.md not found'] };
  }
  const raw = fs.readFileSync(skillMdPath, 'utf8');
  if (raw.includes('\uFFFD')) {
    issues.push('contains UTF-8 replacement character (U+FFFD)');
  }
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    issues.push('missing YAML frontmatter block (--- ... ---)');
    return { valid: false, skillDir: resolved, name: null, description: null, issues };
  }
  const fmText = fmMatch[1];
  const nameMatch = fmText.match(/^name:\s*(.+)$/m);
  const descMatch = fmText.match(/^description:\s*(.+)$/m);
  const name = nameMatch ? nameMatch[1].trim().replace(/^['"]|['"]$/g, '') : null;
  const description = descMatch ? descMatch[1].trim().replace(/^['"]|['"]$/g, '') : null;
  if (!name) issues.push('frontmatter missing non-empty "name"');
  if (!description) issues.push('frontmatter missing non-empty "description"');

  return {
    valid: issues.length === 0,
    skillDir: resolved,
    name,
    description,
    issues,
  };
}

export function getAgentsAndSkillsStatus(paths) {
  const slots = [
    { slot: 'kimiCodeHome', path: paths.kimiCodeAgentsMd },
    { slot: 'brandHome', path: paths.brandAgentsMd },
    { slot: 'genericHome', path: paths.genericAgentsMd },
    { slot: 'workspace', path: paths.workspaceAgentsMd },
  ].map((entry) => {
    const exists = Boolean(entry.path && fs.existsSync(entry.path));
    let bytes = 0;
    let markers = [];
    if (exists) {
      const content = fs.readFileSync(entry.path, 'utf8');
      bytes = Buffer.byteLength(content, 'utf8');
      markers = extractMarkerIds(content);
    }
    return { slot: entry.slot, path: entry.path, exists, bytes, markers };
  });

  let managedSet = new Set();
  const managedJson = path.join(paths.skillsRoot, '.daimon-managed-builtin-skills.json');
  if (fs.existsSync(managedJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(managedJson, 'utf8'));
      const keys = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.skills)
          ? parsed.skills
          : (parsed && typeof parsed.skills === 'object' && parsed.skills ? Object.keys(parsed.skills) : Object.keys(parsed || {}));
      managedSet = new Set(keys);
    } catch {
      // ignore invalid metadata
    }
  }

  const skills = [];
  if (fs.existsSync(paths.skillsRoot)) {
    for (const entry of fs.readdirSync(paths.skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(paths.skillsRoot, entry.name);
      const check = validateSkill(dir);
      skills.push({
        dirName: entry.name,
        builtin: managedSet.has(entry.name),
        ...check,
      });
    }
  }

  let kimiCodeSkills = [];
  if (paths.kimiCodeSkillsRoot && fs.existsSync(paths.kimiCodeSkillsRoot)) {
    for (const entry of fs.readdirSync(paths.kimiCodeSkillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(paths.kimiCodeSkillsRoot, entry.name);
      kimiCodeSkills.push({ dirName: entry.name, ...validateSkill(dir) });
    }
  }

  return {
    agentsSlots: slots,
    skillsRoot: paths.skillsRoot,
    totalSkills: skills.length,
    customSkills: skills.filter((s) => !s.builtin),
    invalidSkills: skills.filter((s) => !s.valid),
    kimiCodeSkillsRoot: paths.kimiCodeSkillsRoot,
    kimiCodeSkills,
  };
}

/**
 * Idempotently inject or update a marked extension block in AGENTS.md without overwriting user text.
 */
export function applyAgentsBlock(targetPath, content, { id = 'default', dryRun = false } = {}) {
  if (!targetPath) throw new Error('Target AGENTS.md path is required');
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`Invalid marker id: ${id}`);
  if (typeof content !== 'string' || !content.trim()) throw new Error('Content must be non-empty');

  const existed = fs.existsSync(targetPath);
  const before = existed ? fs.readFileSync(targetPath, 'utf8') : '';
  const block = makeAgentsBlock(id, content);
  const re = new RegExp(
    `<!--\\s*kimicode-ext:${escapeRegExp(id)}:begin\\s*-->[\\s\\S]*?<!--\\s*kimicode-ext:${escapeRegExp(id)}:end\\s*-->`,
    'g',
  );

  let after;
  if (re.test(before)) {
    after = before.replace(re, block);
  } else {
    const trimmed = before.replace(/(?:\r?\n)+$/, '');
    after = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }

  const changed = after !== before || !existed;
  if (changed && !dryRun) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, after, 'utf8');
  }
  return { ok: true, dryRun, targetPath, id, existed, changed };
}

/**
 * Precisely remove the marked extension block from AGENTS.md, keeping all user-authored text intact.
 */
export function removeAgentsBlock(targetPath, { id = 'default', dryRun = false, deleteIfEmpty = false } = {}) {
  if (!fs.existsSync(targetPath)) {
    return { ok: true, dryRun, targetPath, id, changed: false, existed: false };
  }
  const before = fs.readFileSync(targetPath, 'utf8');
  const re = new RegExp(
    `(?:\\r?\\n)*<!--\\s*kimicode-ext:${escapeRegExp(id)}:begin\\s*-->[\\s\\S]*?<!--\\s*kimicode-ext:${escapeRegExp(id)}:end\\s*-->(?:\\r?\\n)*`,
    'g',
  );
  if (!re.test(before)) {
    return { ok: true, dryRun, targetPath, id, changed: false, existed: true };
  }
  const stripped = before.replace(re, (_m, offset, full) => {
    const atStart = offset === 0;
    const atEnd = offset + _m.length >= full.length;
    if (atStart || atEnd) return '';
    return '\n\n';
  }).replace(/(?:\r?\n)+$/, '');

  const after = stripped ? `${stripped}\n` : '';
  const changed = after !== before;
  if (changed && !dryRun) {
    if (!after && deleteIfEmpty) {
      fs.unlinkSync(targetPath);
    } else {
      fs.writeFileSync(targetPath, after, 'utf8');
    }
  }
  return { ok: true, dryRun, targetPath, id, changed, existed: true, deleted: Boolean(!after && deleteIfEmpty && !dryRun) };
}

const COMMON_COMPOSITION_ORDER = [
  'identity-prompt.md',
  'harness-spec.md',
  'persistence.md',
  'plugins.md',
  'tool-use.md',
  'constraints.md',
  'client-instructions.md',
  'skills.md',
  'available-skills.md',
  'agents-instructions.md',
];

/**
 * Export an editable System Prompt Override baseline either from latest wire.jsonl or _common/*.md.
 */
export function exportOverrideBaseline(paths, outFile, { from = 'auto' } = {}) {
  let sourceKind = null;
  let sourcePath = null;
  let content = null;

  if (from === 'wire' || from === 'auto') {
    try {
      const wirePath = resolveWirePath('--latest', paths.sessionsRoot);
      const info = inspectWire(wirePath);
      if (info.bestSystemPrompt) {
        sourceKind = 'wire.jsonl';
        sourcePath = wirePath;
        content = info.bestSystemPrompt;
      }
    } catch (err) {
      if (from === 'wire') throw err;
    }
  }

  if (!content) {
    const avail = new Set(listPromptFiles(paths.promptDir));
    const parts = [];
    for (const name of COMMON_COMPOSITION_ORDER) {
      if (avail.has(name)) {
        parts.push(fs.readFileSync(path.join(paths.promptDir, name), 'utf8').trim());
      }
    }
    sourceKind = '_common';
    sourcePath = paths.promptDir;
    content = parts.join('\n\n') + '\n';
  }

  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, content, 'utf8');
  return {
    ok: true,
    sourceKind,
    sourcePath,
    outFile: path.resolve(outFile),
    chars: content.length,
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

function parseFlags(argv) {
  const flags = { dryRun: false, id: 'default', from: 'auto', deleteIfEmpty: false };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--delete-if-empty') flags.deleteIfEmpty = true;
    else if (a === '--target') flags.target = argv[++i];
    else if (a === '--id') flags.id = argv[++i];
    else if (a === '--from-wire') flags.from = 'wire';
    else if (a === '--from-common') flags.from = 'common';
    else pos.push(a);
  }
  return { flags, cmd: pos[0], args: pos.slice(1) };
}

function resolveAgentsTarget(paths, targetArg) {
  if (!targetArg || targetArg === 'kimi-code') return paths.kimiCodeAgentsMd;
  if (targetArg === 'brand') return paths.brandAgentsMd;
  if (targetArg === 'generic') return paths.genericAgentsMd;
  if (targetArg === 'workspace') return paths.workspaceAgentsMd;
  return path.resolve(targetArg);
}

function main() {
  const paths = resolvePaths();
  const { flags, cmd, args } = parseFlags(process.argv.slice(2));

  try {
    switch (cmd) {
      case 'status':
        console.log(JSON.stringify(getAgentsAndSkillsStatus(paths), null, 2));
        break;
      case 'apply-agents': {
        if (!args[0]) throw new Error('用法: node src/agents_ext.mjs apply-agents <content.md> [--target brand|generic|workspace|<path>] [--id <id>] [--dry-run]');
        const content = fs.readFileSync(args[0], 'utf8');
        const target = resolveAgentsTarget(paths, flags.target);
        console.log(JSON.stringify(applyAgentsBlock(target, content, flags), null, 2));
        break;
      }
      case 'remove-agents': {
        const target = resolveAgentsTarget(paths, flags.target);
        console.log(JSON.stringify(removeAgentsBlock(target, flags), null, 2));
        break;
      }
      case 'validate-skill': {
        if (!args[0]) throw new Error('用法: node src/agents_ext.mjs validate-skill <skillDir>');
        const res = validateSkill(args[0]);
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.valid ? 0 : 1);
      }
      case 'export-override': {
        if (!args[0]) throw new Error('用法: node src/agents_ext.mjs export-override <out.md> [--from-wire|--from-common]');
        const res = exportOverrideBaseline(paths, args[0], { from: flags.from });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      default:
        console.log([
          'agents_ext.mjs —— Kimi Code / Kimi Desktop 官方零侵入扩展工具 (AGENTS.md / Skills / Override 基线)',
          '',
          '  node src/agents_ext.mjs status',
          '  node src/agents_ext.mjs apply-agents <file.md> [--target kimi-code|brand|generic|workspace|<path>] [--id <id>] [--dry-run]',
          '  node src/agents_ext.mjs remove-agents [--target kimi-code|brand|generic|workspace|<path>] [--id <id>] [--dry-run]',
          '  node src/agents_ext.mjs validate-skill <skillDir>',
          '  node src/agents_ext.mjs export-override <out.md> [--from-wire|--from-common]',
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
