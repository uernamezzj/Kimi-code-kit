import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from './paths.mjs';

/**
 * Exact priority table qo from Kimi Code 1.5.1 controller-*.cjs.
 */
export const AGENT_PRIORITIES = {
  builtin: 0,
  plugin: 5,
  user: 10,
  extra: 20,
  workspace: 30,
  explicit: 40,
};

export const KEBAB_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function stripQuotes(s) {
  const t = String(s).trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // fall back to simple quote stripping
    }
    return t.slice(1, -1);
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

function parseScalar(raw, key = '') {
  const t = String(raw).trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((item) => stripQuotes(item));
  }
  const isQuoted =
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2)
    || (t.startsWith("'") && t.endsWith("'") && t.length >= 2);
  if (!isQuoted && /(?:^|\S):\s|:$/.test(t)) {
    throw new Error(`Unquoted YAML scalar for "${key}" contains ": " or trailing ":" (bad indentation of a mapping entry); wrap the value in quotes`);
  }
  return stripQuotes(t);
}

/**
 * Lightweight deterministic YAML frontmatter parser for Agent Profile Markdown files.
 */
function parseFrontmatterMapping(yamlText) {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const map = {};
  let currentListKey = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;

    const listMatch = rawLine.match(/^\s+-\s*(.*)$/);
    if (listMatch) {
      if (!currentListKey) {
        throw new Error('Frontmatter top level must be a key-value mapping');
      }
      map[currentListKey].push(stripQuotes(listMatch[1]));
      continue;
    }

    currentListKey = null;
    const kvMatch = rawLine.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!kvMatch) {
      throw new Error(`Invalid frontmatter line: ${rawLine.trim()}`);
    }
    const [, key, rest] = kvMatch;
    if (rest.trim() === '') {
      map[key] = [];
      currentListKey = key;
    } else {
      map[key] = parseScalar(rest, key);
    }
  }
  return map;
}

function normalizeStringList(val, fieldName, filePath, errors) {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string') {
    return val.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(val)) {
    errors.push(`Frontmatter field "${fieldName}" in ${filePath} must be a comma-separated string or a list of strings`);
    return undefined;
  }
  const out = [];
  for (const item of val) {
    if (typeof item !== 'string' || item.trim() === '') {
      errors.push(`Frontmatter field "${fieldName}" in ${filePath} must contain only non-empty strings`);
      return undefined;
    }
    out.push(item.trim());
  }
  return out;
}

/**
 * Parse and validate an Agent Profile Markdown file strictly matching Kimi Code 1.5.1 zo().
 */
export function parseAgentProfile(text, filePath = 'agent.md', source = 'user') {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  const fmMatch = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  const errors = [];

  if (!fmMatch) {
    return {
      ok: false,
      path: filePath,
      source,
      errors: [`Missing frontmatter in ${filePath}`],
    };
  }

  let data;
  try {
    data = parseFrontmatterMapping(fmMatch[1]);
  } catch (err) {
    return {
      ok: false,
      path: filePath,
      source,
      errors: [`Invalid frontmatter in ${filePath}: ${err.message}`],
    };
  }

  let name;
  if (data.name !== undefined && data.name !== null) {
    if (typeof data.name !== 'string' || data.name.trim() === '') {
      errors.push(`Frontmatter field "name" in ${filePath} must be a non-empty string`);
    } else {
      name = data.name.trim();
    }
  } else {
    const base = path.basename(filePath).replace(/\.[^.]*$/, '').trim();
    name = base || undefined;
  }

  if (!name) {
    errors.push(`Missing required frontmatter field "name" in ${filePath}`);
  } else if (!KEBAB_NAME_RE.test(name)) {
    errors.push(`Invalid agent name "${name}" in ${filePath}: expected kebab-case (e.g. "code-reviewer")`);
  }

  let description;
  if (typeof data.description !== 'string' || data.description.trim() === '') {
    errors.push(`Missing required non-empty frontmatter field "description" in ${filePath}`);
  } else {
    description = data.description.trim();
  }

  let override = false;
  if (data.override !== undefined && data.override !== null) {
    if (typeof data.override !== 'boolean') {
      errors.push(`Frontmatter field "override" in ${filePath} must be a boolean`);
    } else {
      override = data.override;
    }
  }

  const whenToUse = typeof data.whenToUse === 'string' && data.whenToUse.trim() ? data.whenToUse.trim() : undefined;
  const rawTools = normalizeStringList(data.tools, 'tools', filePath, errors);
  const tools = rawTools && rawTools.length === 1 && rawTools[0] === '*' ? undefined : rawTools;
  const disallowedTools = normalizeStringList(data.disallowedTools, 'disallowedTools', filePath, errors);
  const subagents = normalizeStringList(data.subagents, 'subagents', filePath, errors);

  const body = (fmMatch[2] || '').trim();
  if (!body) {
    errors.push(`Missing prompt body in ${filePath}`);
  }

  if (errors.length > 0) {
    return { ok: false, path: filePath, source, errors };
  }

  return {
    ok: true,
    profile: {
      name,
      description,
      whenToUse,
      override,
      tools,
      disallowedTools,
      subagents,
      usesBasePrompt: body.includes('${base_prompt}'),
      prompt: body,
      path: filePath,
      source,
    },
  };
}

function walkAgentMarkdownFiles(dir, depth = 0, acc = []) {
  if (depth > 8 || !dir || !fs.existsSync(dir)) return acc;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAgentMarkdownFiles(full, depth + 1, acc);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      acc.push(full);
    }
  }
  return acc;
}

function addUniqueRoot(roots, seenRealpaths, candidateDir, source) {
  if (!candidateDir || !fs.existsSync(candidateDir)) return;
  try {
    const st = fs.statSync(candidateDir);
    if (!st.isDirectory()) return;
    const real = fs.realpathSync(candidateDir).replaceAll('\\', '/');
    if (seenRealpaths.has(real)) return;
    seenRealpaths.add(real);
    roots.push({ path: real, rawPath: candidateDir, source });
  } catch {
    // skip unreadable dir
  }
}

/**
 * Scan user / extra / workspace custom agent profile roots and compute priority-resolved winners.
 */
export function discoverAgentProfiles(
  paths,
  { workspaceDir = null, extraAgentDirs = [], builtinNames = ['agent'] } = {},
) {
  const roots = [];
  const seen = new Set();

  addUniqueRoot(roots, seen, paths?.kimiCodeAgentsDir, 'user');
  addUniqueRoot(roots, seen, paths?.kimiCodeGenericAgentsDir, 'user');

  for (const dir of extraAgentDirs || []) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const resolved = dir === '~'
      ? paths.homeDir
      : dir.startsWith('~/')
        ? path.join(paths.homeDir || '', dir.slice(2))
        : path.isAbsolute(dir)
          ? dir
          : path.resolve(workspaceDir || process.cwd(), dir);
    addUniqueRoot(roots, seen, resolved, 'extra');
  }

  if (workspaceDir) {
    addUniqueRoot(roots, seen, path.join(workspaceDir, '.kimi-code', 'agents'), 'workspace');
    addUniqueRoot(roots, seen, path.join(workspaceDir, '.agents', 'agents'), 'workspace');
  }

  const profiles = [];
  const invalidFiles = [];
  const seenPerSource = new Set();

  for (const root of roots) {
    for (const filePath of walkAgentMarkdownFiles(root.rawPath)) {
      const text = fs.readFileSync(filePath, 'utf8');
      const parsed = parseAgentProfile(text, filePath, root.source);
      if (!parsed.ok) {
        invalidFiles.push({ path: filePath, source: root.source, errors: parsed.errors });
        continue;
      }
      const dedupKey = `${root.source}:${parsed.profile.name}`;
      if (seenPerSource.has(dedupKey)) continue;
      seenPerSource.add(dedupKey);
      profiles.push(parsed.profile);
    }
  }

  const builtinSet = new Set(builtinNames);
  const winners = new Map();
  const blockedByBuiltinRule = [];

  const sortedByPriority = profiles
    .slice()
    .sort((a, b) => (AGENT_PRIORITIES[b.source] || 0) - (AGENT_PRIORITIES[a.source] || 0));

  for (const prof of sortedByPriority) {
    if (builtinSet.has(prof.name) && prof.source !== 'builtin' && prof.override !== true) {
      blockedByBuiltinRule.push({
        name: prof.name,
        source: prof.source,
        path: prof.path,
        reason: 'Conflicts with built-in profile without override: true',
      });
      continue;
    }
    if (!winners.has(prof.name)) {
      winners.set(prof.name, prof);
    }
  }

  const effective = [...winners.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    scannedRoots: roots.map((r) => ({ path: r.rawPath, source: r.source })),
    profiles,
    effective,
    invalidFiles,
    blockedByBuiltinRule,
  };
}

/**
 * Generate a valid Agent Profile Markdown string and self-check it with parseAgentProfile().
 */
export function scaffoldAgentProfile({
  name,
  description,
  whenToUse,
  override = false,
  tools,
  disallowedTools,
  subagents,
  extendsBase = false,
  body,
} = {}) {
  if (!name || !KEBAB_NAME_RE.test(String(name).trim())) {
    throw new Error(`Invalid agent name "${name}": expected kebab-case (e.g. "code-reviewer")`);
  }
  if (!description || !String(description).trim()) {
    throw new Error('Agent "description" is required');
  }

  const fm = ['---', `name: ${name.trim()}`, `description: ${JSON.stringify(String(description).trim())}`];
  if (whenToUse && String(whenToUse).trim()) {
    fm.push(`whenToUse: ${JSON.stringify(String(whenToUse).trim())}`);
  }
  if (override) {
    fm.push('override: true');
  }
  if (Array.isArray(tools) && tools.length > 0) {
    fm.push(`tools: [${tools.map((t) => t.trim()).join(', ')}]`);
  } else if (typeof tools === 'string' && tools.trim()) {
    fm.push(`tools: ${tools.trim()}`);
  }
  if (Array.isArray(disallowedTools) && disallowedTools.length > 0) {
    fm.push(`disallowedTools: [${disallowedTools.map((t) => t.trim()).join(', ')}]`);
  } else if (typeof disallowedTools === 'string' && disallowedTools.trim()) {
    fm.push(`disallowedTools: ${disallowedTools.trim()}`);
  }
  if (Array.isArray(subagents) && subagents.length > 0) {
    fm.push(`subagents: [${subagents.map((t) => t.trim()).join(', ')}]`);
  } else if (typeof subagents === 'string' && subagents.trim()) {
    fm.push(`subagents: ${subagents.trim()}`);
  }
  fm.push('---', '');

  const promptBody = String(body || `# ${name.trim()}\n\nFollow the assigned task carefully and report verified results.`).trim();
  const full = extendsBase
    ? `${fm.join('\n')}\${base_prompt}\n\n${promptBody}\n`
    : `${fm.join('\n')}${promptBody}\n`;

  const check = parseAgentProfile(full, `${name.trim()}.md`, 'user');
  if (!check.ok) {
    throw new Error(`Scaffold self-validation failed: ${check.errors.join('; ')}`);
  }
  return full;
}

function parseCliArgs(argv) {
  const flags = { override: false, extendsBase: false, extra: [] };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--override') flags.override = true;
    else if (a === '--extends-base') flags.extendsBase = true;
    else if (a === '--workspace') flags.workspace = argv[++i];
    else if (a === '--extra') flags.extra.push(argv[++i]);
    else if (a === '--description') flags.description = argv[++i];
    else if (a === '--when-to-use') flags.whenToUse = argv[++i];
    else if (a === '--out') flags.out = argv[++i];
    else if (a === '--tools') flags.tools = argv[++i];
    else if (a === '--disallowed-tools') flags.disallowedTools = argv[++i];
    else if (a === '--subagents') flags.subagents = argv[++i];
    else if (a === '--body') flags.body = argv[++i];
    else pos.push(a);
  }
  return { cmd: pos[0], args: pos.slice(1), flags };
}

function main() {
  const paths = resolvePaths();
  const { cmd, args, flags } = parseCliArgs(process.argv.slice(2));

  try {
    switch (cmd) {
      case 'list': {
        const res = discoverAgentProfiles(paths, {
          workspaceDir: flags.workspace || process.cwd(),
          extraAgentDirs: flags.extra,
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case 'validate': {
        const target = args[0];
        if (!target) throw new Error('用法: node src/custom_agents.mjs validate <file.md>');
        const resolved = path.resolve(target);
        const text = fs.readFileSync(resolved, 'utf8');
        const res = parseAgentProfile(text, resolved, 'explicit');
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exit(1);
        break;
      }
      case 'init': {
        const name = args[0];
        if (!name || !flags.description) {
          throw new Error('用法: node src/custom_agents.mjs init <name> --description <desc> [--out <file>]');
        }
        const md = scaffoldAgentProfile({
          name,
          description: flags.description,
          whenToUse: flags.whenToUse,
          override: flags.override,
          tools: flags.tools,
          disallowedTools: flags.disallowedTools,
          subagents: flags.subagents,
          extendsBase: flags.extendsBase,
          body: flags.body,
        });
        if (flags.out) {
          const outPath = path.resolve(flags.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, md, 'utf8');
          console.log(JSON.stringify({ ok: true, outPath, bytes: Buffer.byteLength(md, 'utf8') }, null, 2));
        } else {
          process.stdout.write(md);
        }
        break;
      }
      default:
        console.log([
          'custom_agents.mjs —— Kimi Code 1.5.x 自定义 Agent Profile 管理器',
          '',
          '  node src/custom_agents.mjs list [--workspace <dir>] [--extra <dir>]',
          '  node src/custom_agents.mjs validate <agent-file.md>',
          '  node src/custom_agents.mjs init <kebab-name> --description <desc> [--out <file>] [--override] [--extends-base]',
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
