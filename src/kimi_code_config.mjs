import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactText, resolvePaths } from './paths.mjs';
import { validateHooksConfig } from './hooks_ext.mjs';

export const DEFAULT_LONGCAT_KEY_FILE = process.env.LONGCAT_KEY_FILE || '';
export const DEFAULT_LONGCAT_BASE_URL = 'https://api.longcat.chat/openai/v1';
export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_PROBE_BASE_URL = 'http://127.0.0.1:8899/v1';
export const LONGCAT_BLOCK_ID = 'longcat';
export const DEEPSEEK_BLOCK_ID = 'deepseek';

export const VALID_PROVIDER_TYPES = [
  'anthropic',
  'openai',
  'kimi',
  'google-genai',
  'openai_responses',
  'bedrock',
  'vertexai',
];

export const VALID_PERMISSION_MODES = ['yolo', 'manual', 'auto'];

export const VALID_MODEL_PROTOCOLS = ['anthropic', 'openai', 'openai_responses'];

export const VALID_CAPABILITIES = [
  'image_in',
  'video_in',
  'audio_in',
  'thinking',
  'always_thinking',
  'tool_use',
  'dynamically_loaded_tools',
];

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tomlStr(val) {
  return JSON.stringify(String(val));
}

function formatTs(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

let cachedTomllibPython;

function resolveTomllibPython() {
  if (cachedTomllibPython !== undefined) return cachedTomllibPython;
  const candidates = [];
  if (process.env.PYTHON) candidates.push({ cmd: process.env.PYTHON, baseArgs: [] });
  if (process.platform === 'win32') {
    candidates.push({ cmd: 'python', baseArgs: [] }, { cmd: 'py', baseArgs: ['-3'] }, { cmd: 'python3', baseArgs: [] });
  } else {
    candidates.push(
      { cmd: 'python3', baseArgs: [] },
      { cmd: '/opt/homebrew/bin/python3', baseArgs: [] },
      { cmd: '/usr/local/bin/python3', baseArgs: [] },
      { cmd: '/usr/bin/python3', baseArgs: [] },
      { cmd: 'python', baseArgs: [] },
    );
  }

  for (const cand of candidates) {
    try {
      execFileSync(cand.cmd, [...cand.baseArgs, '-c', 'import tomllib'], {
        stdio: 'ignore',
        timeout: 3000,
        windowsHide: true,
      });
      cachedTomllibPython = cand;
      return cand;
    } catch {
      // try next candidate
    }
  }
  cachedTomllibPython = null;
  return null;
}

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlKeyPath(raw) {
  const parts = [];
  let i = 0;
  const s = raw.trim();
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === '"') {
      let j = i + 1;
      let val = '';
      while (j < s.length) {
        if (s[j] === '\\' && j + 1 < s.length) {
          val += JSON.parse(`"${s.slice(j, j + 2)}"`);
          j += 2;
          continue;
        }
        if (s[j] === '"') break;
        val += s[j++];
      }
      if (s[j] !== '"') throw new Error(`Unterminated quoted key: ${raw}`);
      parts.push(val);
      i = j + 1;
    } else if (s[i] === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) throw new Error(`Unterminated literal key: ${raw}`);
      parts.push(s.slice(i + 1, end));
      i = end + 1;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) throw new Error(`Invalid key token near: ${s.slice(i)}`);
      parts.push(m[0]);
      i += m[0].length;
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== '.') throw new Error(`Expected '.' in key path: ${raw}`);
      i++;
    }
  }
  if (parts.length === 0) throw new Error('Empty key path');
  return parts;
}

function splitTopLevelToml(text, delimiter = ',') {
  const items = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === delimiter && bracketDepth === 0 && braceDepth === 0) {
      items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (inDouble || inSingle || bracketDepth !== 0 || braceDepth !== 0) {
    throw new Error(`Unbalanced TOML delimiter in value: ${text.slice(0, 60)}`);
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) throw new Error('Empty TOML value');
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"')) {
    return JSON.parse(s);
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelToml(inner, ',').map(parseTomlValue);
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const entry of splitTopLevelToml(inner, ',')) {
      const eq = entry.indexOf('=');
      if (eq === -1) throw new Error(`Invalid inline table entry: ${entry}`);
      const keyParts = parseTomlKeyPath(entry.slice(0, eq));
      setTomlPath(obj, keyParts, parseTomlValue(entry.slice(eq + 1)));
    }
    return obj;
  }
  if (/^[+-]?\d(?:_?\d)*$/.test(s)) return Number(s.replace(/_/g, ''));
  if (/^[+-]?\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d+)?$/.test(s)) return Number(s.replace(/_/g, ''));
  throw new Error(`Unsupported TOML value: ${s.slice(0, 60)}`);
}

function setTomlPath(target, parts, value) {
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] == null || typeof cur[k] !== 'object' || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function resolveTableTarget(root, parts, isArrayTable) {
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] === undefined) cur[k] = {};
    cur = Array.isArray(cur[k]) ? cur[k][cur[k].length - 1] : cur[k];
    if (!cur || typeof cur !== 'object') throw new Error(`Invalid table path: ${parts.join('.')}`);
  }
  const leaf = parts[parts.length - 1];
  if (isArrayTable) {
    if (!Array.isArray(cur[leaf])) {
      if (cur[leaf] !== undefined) throw new Error(`Conflicting array table: ${parts.join('.')}`);
      cur[leaf] = [];
    }
    const item = {};
    cur[leaf].push(item);
    return item;
  }
  if (cur[leaf] === undefined) cur[leaf] = {};
  if (typeof cur[leaf] !== 'object' || Array.isArray(cur[leaf])) {
    throw new Error(`Conflicting table name: ${parts.join('.')}`);
  }
  return cur[leaf];
}

function balanceDelta(text) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let delta = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '[' || ch === '{') delta++;
    else if (ch === ']' || ch === '}') delta--;
  }
  return delta;
}

export function parseTomlFallback(tomlText) {
  const root = {};
  let current = root;
  const lines = String(tomlText || '').split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    let line = stripTomlComment(lines[idx]).trim();
    if (!line) continue;

    if (line.startsWith('[[')) {
      if (!line.endsWith(']]')) throw new Error(`Invalid array table header at line ${idx + 1}`);
      const parts = parseTomlKeyPath(line.slice(2, -2));
      current = resolveTableTarget(root, parts, true);
      continue;
    }
    if (line.startsWith('[')) {
      if (!line.endsWith(']')) throw new Error(`Invalid table header at line ${idx + 1}`);
      const parts = parseTomlKeyPath(line.slice(1, -1));
      current = resolveTableTarget(root, parts, false);
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) throw new Error(`Missing '=' at line ${idx + 1}: ${line.slice(0, 60)}`);
    const keyParts = parseTomlKeyPath(line.slice(0, eqIdx));
    let valPart = line.slice(eqIdx + 1).trim();
    let depth = balanceDelta(valPart);
    while (depth > 0 && idx + 1 < lines.length) {
      idx++;
      const cont = stripTomlComment(lines[idx]).trim();
      if (cont) {
        valPart += ` ${cont}`;
        depth += balanceDelta(cont);
      }
    }
    if (depth !== 0) throw new Error(`Unclosed value near line ${idx + 1}`);
    setTomlPath(current, keyParts, parseTomlValue(valPart));
  }

  return root;
}

/**
 * Parse and validate TOML strictly using Python 3.11+ stdlib `tomllib` when available,
 * with a pure-JS TOML fallback when running in a Python-less Node environment.
 */
export function parseAndValidateToml(tomlText) {
  try {
    const pySpec = resolveTomllibPython();
    if (pySpec) {
      const out = execFileSync(
        pySpec.cmd,
        [...pySpec.baseArgs, '-c', 'import sys, json, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'],
        { input: String(tomlText || ''), encoding: 'utf8', windowsHide: true },
      );
      return JSON.parse(out);
    }
    return parseTomlFallback(tomlText);
  } catch (err) {
    const detail = redactText((err.stderr || err.message || 'TOML syntax error').toString().trim());
    throw new Error(`Invalid TOML syntax: ${detail}`);
  }
}

export function validateTomlSyntax(tomlText) {
  parseAndValidateToml(tomlText);
  return true;
}

/**
 * Insert or update a top-level TOML key STRICTLY before the first `[table]` header
 * so it never falls inside a trailing `[providers.*]` sub-table.
 */
export function upsertTopLevelKey(tomlText, key, formattedValue) {
  const normalized = String(tomlText || '').replace(/\r\n/g, '\n');
  const lines = normalized ? normalized.split('\n') : [];
  let firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTableIdx === -1) firstTableIdx = lines.length;

  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  for (let i = 0; i < firstTableIdx; i++) {
    if (keyRe.test(lines[i])) {
      lines[i] = `${key} = ${formattedValue}`;
      return lines.join('\n').replace(/\n*$/, '\n');
    }
  }

  const head = lines.slice(0, firstTableIdx);
  while (head.length > 0 && head[head.length - 1].trim() === '') {
    head.pop();
  }
  const tail = lines.slice(firstTableIdx);
  const nextHead = [...head, `${key} = ${formattedValue}`];
  const combined = tail.length > 0 ? [...nextHead, '', ...tail] : nextHead;
  return combined.join('\n').replace(/\n*$/, '\n');
}

/**
 * Remove a top-level TOML key strictly before the first `[table]` header.
 */
export function removeTopLevelKey(tomlText, key, valuePrefixFilter = null) {
  const normalized = String(tomlText || '').replace(/\r\n/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  let firstTableIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstTableIdx === -1) firstTableIdx = lines.length;

  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*(.*)$`);
  const keptHead = [];
  for (let i = 0; i < firstTableIdx; i++) {
    const m = lines[i].match(keyRe);
    if (m) {
      if (valuePrefixFilter && !m[1].trim().startsWith(`"${valuePrefixFilter}`)) {
        keptHead.push(lines[i]);
      }
      continue;
    }
    keptHead.push(lines[i]);
  }
  while (keptHead.length > 0 && keptHead[keptHead.length - 1].trim() === '') {
    keptHead.pop();
  }
  const tail = lines.slice(firstTableIdx);
  while (keptHead.length === 0 && tail.length > 0 && tail[0].trim() === '') {
    tail.shift();
  }
  const combined = keptHead.length > 0 && tail.length > 0 ? [...keptHead, '', ...tail] : [...keptHead, ...tail];
  return combined.join('\n').replace(/\n*$/, '\n');
}

export function extractManagedBlocks(tomlText) {
  const ids = [];
  const re = /^#\s*---\s*kimicode-ext:([a-zA-Z0-9._-]+):begin\s*---$/gm;
  let m;
  while ((m = re.exec(String(tomlText || ''))) !== null) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

export function upsertManagedBlock(tomlText, blockId, blockBody) {
  const begin = `# --- kimicode-ext:${blockId}:begin ---`;
  const end = `# --- kimicode-ext:${blockId}:end ---`;
  const block = `${begin}\n${String(blockBody).replace(/\r\n/g, '\n').trim()}\n${end}`;
  const normalized = String(tomlText || '').replace(/\r\n/g, '\n');

  const re = new RegExp(
    `#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:begin\\s*---[\\s\\S]*?#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:end\\s*---`,
    'g',
  );
  if (re.test(normalized)) {
    return normalized.replace(re, block).replace(/\n*$/, '\n');
  }
  const trimmed = normalized.replace(/\n+$/, '');
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function removeManagedBlock(tomlText, blockId) {
  const normalized = String(tomlText || '').replace(/\r\n/g, '\n');
  const re = new RegExp(
    `(?:\\n)*#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:begin\\s*---[\\s\\S]*?#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:end\\s*---(?:\\n)*`,
    'g',
  );
  if (!re.test(normalized)) {
    return normalized;
  }
  const next = normalized.replace(re, (_m, offset, full) => {
    if (offset === 0 || offset + _m.length >= full.length) return '';
    return '\n\n';
  }).replace(/\n+$/, '');
  return next ? `${next}\n` : '';
}

export function backupKimiCodeConfig(configPath, { dryRun = false } = {}) {
  if (!configPath || !fs.existsSync(configPath)) {
    return { ok: true, dryRun, skipped: true, reason: 'config.toml does not exist' };
  }
  const bakOriginal = `${configPath}.bak-original`;
  const currentText = fs.readFileSync(configPath, 'utf8');
  if (!fs.existsSync(bakOriginal)) {
    if (extractManagedBlocks(currentText).length > 0) {
      throw new Error('Refusing to lock dirty config.toml.bak-original: config already contains kimicode-ext block');
    }
    if (!dryRun) {
      fs.copyFileSync(configPath, bakOriginal);
    }
    return { ok: true, dryRun, kind: 'bak-original', dest: bakOriginal };
  }

  let snapPath = `${configPath}.bak-${formatTs()}`;
  let seq = 1;
  while (fs.existsSync(snapPath)) {
    snapPath = `${configPath}.bak-${formatTs()}-${seq++}`;
  }
  if (!dryRun) {
    fs.copyFileSync(configPath, snapPath);
  }
  return { ok: true, dryRun, kind: 'snapshot', dest: snapPath };
}

function ensureOriginalBackup(configPath, { dryRun = false } = {}) {
  if (!configPath || !fs.existsSync(configPath)) return { created: false };
  const bakOriginal = `${configPath}.bak-original`;
  if (fs.existsSync(bakOriginal)) return { created: false, dest: bakOriginal };
  const currentText = fs.readFileSync(configPath, 'utf8');
  if (extractManagedBlocks(currentText).length > 0) {
    return { created: false, warning: 'config already patched without bak-original' };
  }
  if (!dryRun) {
    fs.copyFileSync(configPath, bakOriginal);
  }
  return { created: !dryRun, dest: bakOriginal };
}

function isOwnedProviderOrModelHeader(header, providerNames) {
  for (const name of providerNames) {
    const qName = escapeRegExp(name);
    if (new RegExp(`^providers\\.(?:"${qName}"|${qName})(?:\\.|$)`, 'i').test(header)) {
      return true;
    }
    if (new RegExp(`^models\\."?${qName}\\/`, 'i').test(header)) {
      return true;
    }
  }
  return false;
}

/**
 * Safely remove TOML tables matching `tableNamePredicate` without deleting interleaved foreign tables.
 */
export function removeTomlTables(tomlText, tableNamePredicate) {
  const normalized = String(tomlText || '').replace(/\r\n/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const out = [];
  let skipping = false;

  for (const line of lines) {
    if (/^#\s*---\s*kimicode-ext:[a-zA-Z0-9._-]+:(?:begin|end)\s*---$/.test(line)) {
      skipping = false;
      out.push(line);
      continue;
    }
    const tblMatch = line.match(/^\s*\[\[?\s*(.+?)\s*\]?\]\s*(?:#.*)?$/);
    if (tblMatch && !line.trim().startsWith('#')) {
      const header = tblMatch[1].trim();
      skipping = Boolean(tableNamePredicate(header));
      if (skipping) continue;
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out.join('\n');
}

function stripManagedCommentMarkers(tomlText, blockId) {
  const beginRe = new RegExp(`^#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:(?:begin|end)\\s*---$`);
  const kept = String(tomlText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !beginRe.test(line));
  const collapsed = kept.join('\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n').replace(/\n+$/, '');
  return collapsed ? `${collapsed}\n` : '';
}

function hasForeignTablesInsideBlock(tomlText, blockId, predicate) {
  const re = new RegExp(
    `#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:begin\\s*---([\\s\\S]*?)#\\s*---\\s*kimicode-ext:${escapeRegExp(blockId)}:end\\s*---`,
  );
  const m = String(tomlText || '').match(re);
  if (!m) return false;
  for (const line of m[1].split(/\r?\n/)) {
    const tblMatch = line.match(/^\s*\[\[?\s*(.+?)\s*\]?\]\s*(?:#.*)?$/);
    if (tblMatch && !predicate(tblMatch[1].trim())) {
      return true;
    }
  }
  return false;
}

function resolveLongCatApiKey(options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  const paths = resolvePaths();
  const candidates = [
    options.keyFile,
    DEFAULT_LONGCAT_KEY_FILE,
    paths.kimiCodeHome ? path.join(paths.kimiCodeHome, 'longcat.key.json') : '',
  ].filter(Boolean);
  for (const keyFile of candidates) {
    if (fs.existsSync(keyFile)) {
      const parsed = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      const k = parsed?.api?.key || parsed?.apiKey || parsed?.key;
      if (typeof k === 'string' && k.trim()) {
        return k.trim();
      }
    }
  }
  if (typeof process.env.LONGCAT_KEY === 'string' && process.env.LONGCAT_KEY.trim()) {
    return process.env.LONGCAT_KEY.trim();
  }
  throw new Error('LongCat API key not provided and could not be loaded from config or LONGCAT_KEY');
}

function resolveDeepSeekApiKey(options = {}) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim()) {
    return options.apiKey.trim();
  }
  if (typeof process.env.DEEPSEEK_API_KEY === 'string' && process.env.DEEPSEEK_API_KEY.trim()) {
    return process.env.DEEPSEEK_API_KEY.trim();
  }
  throw new Error('DeepSeek API key not provided and DEEPSEEK_API_KEY is not set');
}

function buildLongCatTomlSection({ apiKey, baseUrl, withProbe, probeUrl }) {
  const lines = [
    '[providers.LongCat]',
    `base_url = ${tomlStr(baseUrl)}`,
    'type = "openai"',
    `api_key = ${tomlStr(apiKey)}`,
    '',
    '[models."LongCat/LongCat-2.5"]',
    'provider = "LongCat"',
    'model = "LongCat-2.5"',
    'max_context_size = 1048576',
    'max_output_size = 262144',
    'capabilities = [ "thinking", "image_in", "video_in", "tool_use" ]',
    'display_name = "LongCat 2.5"',
    'reasoning_key = "reasoning_content"',
    '',
    '[models."LongCat/LongCat-2.5-Preview"]',
    'provider = "LongCat"',
    'model = "LongCat-2.5-Preview"',
    'max_context_size = 1048576',
    'max_output_size = 262144',
    'capabilities = [ "thinking", "image_in", "tool_use" ]',
    'display_name = "LongCat 2.5 Preview"',
    'reasoning_key = "reasoning_content"',
    '',
    '[models."LongCat/LongCat-2.0"]',
    'provider = "LongCat"',
    'model = "LongCat-2.0"',
    'max_context_size = 1048576',
    'max_output_size = 131072',
    'capabilities = [ "tool_use" ]',
    'display_name = "LongCat 2.0"',
  ];

  if (withProbe) {
    lines.push(
      '',
      '[providers.LongCatProbe]',
      `base_url = ${tomlStr(probeUrl)}`,
      'type = "openai"',
      `api_key = ${tomlStr(apiKey)}`,
      '',
      '[models."LongCatProbe/LongCat-2.5"]',
      'provider = "LongCatProbe"',
      'model = "LongCat-2.5"',
      'max_context_size = 1048576',
      'max_output_size = 262144',
      'capabilities = [ "thinking", "image_in", "video_in", "tool_use" ]',
      'display_name = "LongCat 2.5 (本地观测代理)"',
      'reasoning_key = "reasoning_content"',
    );
  }
  return lines.join('\n');
}

function buildDeepSeekTomlSection({ apiKey, baseUrl, withProbe, probeUrl }) {
  const lines = [
    '[providers.DeepSeek]',
    `base_url = ${tomlStr(baseUrl)}`,
    'type = "openai"',
    `api_key = ${tomlStr(apiKey)}`,
    '',
    '[models."DeepSeek/deepseek-v4-pro"]',
    'provider = "DeepSeek"',
    'model = "deepseek-v4-pro"',
    'max_context_size = 1048576',
    'max_output_size = 393216',
    'capabilities = [ "thinking", "image_in", "tool_use" ]',
    'display_name = "DeepSeek V4 Pro"',
    'reasoning_key = "reasoning_content"',
    'support_efforts = [ "low", "high", "max" ]',
    'default_effort = "high"',
    'off_effort = "none"',
    '',
    '[models."DeepSeek/deepseek-flash"]',
    'provider = "DeepSeek"',
    'model = "deepseek-flash"',
    'max_context_size = 1048576',
    'max_output_size = 393216',
    'capabilities = [ "thinking", "image_in", "tool_use" ]',
    'display_name = "DeepSeek V4.1 Flash"',
    'reasoning_key = "reasoning_content"',
    'support_efforts = [ "low", "high", "max" ]',
    'default_effort = "high"',
    'off_effort = "none"',
    '',
    '[models."DeepSeek/deepseek-chat"]',
    'provider = "DeepSeek"',
    'model = "deepseek-chat"',
    'max_context_size = 1048576',
    'max_output_size = 393216',
    'capabilities = [ "image_in", "tool_use" ]',
    'display_name = "DeepSeek Chat"',
  ];

  if (withProbe) {
    lines.push(
      '',
      '[providers.DeepSeekProbe]',
      `base_url = ${tomlStr(probeUrl)}`,
      'type = "openai"',
      `api_key = ${tomlStr(apiKey)}`,
      '',
      '[models."DeepSeekProbe/deepseek-v4-pro"]',
      'provider = "DeepSeekProbe"',
      'model = "deepseek-v4-pro"',
      'max_context_size = 1048576',
      'max_output_size = 393216',
      'capabilities = [ "thinking", "image_in", "tool_use" ]',
      'display_name = "DeepSeek V4 Pro (本地观测代理)"',
      'reasoning_key = "reasoning_content"',
      'support_efforts = [ "low", "high", "max" ]',
      'default_effort = "high"',
      'off_effort = "none"',
    );
  }
  return lines.join('\n');
}

function configureManagedProvider(configPath, spec, options = {}) {
  if (!configPath) throw new Error('Target config.toml path is required');
  const apiKey = spec.resolveKey(options);
  const baseUrl = String(options.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, '');
  const probeUrl = String(options.probeUrl || DEFAULT_PROBE_BASE_URL).replace(/\/+$/, '');
  const defaultModel = options.defaultModel || spec.defaultModel;
  const withProbe = Boolean(options.withProbe);
  const keepDefaultModel = Boolean(options.keepDefaultModel);
  const dryRun = Boolean(options.dryRun);

  const existed = fs.existsSync(configPath);
  const before = existed ? fs.readFileSync(configPath, 'utf8') : '';
  let next = before;

  const isOwned = (header) => isOwnedProviderOrModelHeader(header, spec.providerNames);
  if (hasForeignTablesInsideBlock(next, spec.blockId, isOwned)) {
    next = stripManagedCommentMarkers(removeTomlTables(next, isOwned), spec.blockId);
  }

  if (!keepDefaultModel) {
    next = upsertTopLevelKey(next, 'default_model', tomlStr(defaultModel));
  }
  const sectionBody = spec.buildSection({ apiKey, baseUrl, withProbe, probeUrl });
  next = upsertManagedBlock(next, spec.blockId, sectionBody);

  const parsed = parseAndValidateToml(next);
  const schemaCheck = validateKimiCodeConfigSchema(parsed);
  if (!schemaCheck.valid) {
    throw new Error(`Generated config failed Zod schema validation: ${schemaCheck.errors.join('; ')}`);
  }
  const changed = next !== before || !existed;

  let backup = null;
  if (changed && !dryRun) {
    backup = ensureOriginalBackup(configPath, { dryRun: false });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, next, 'utf8');
  }

  return {
    ok: true,
    dryRun,
    configPath,
    changed,
    backup,
    defaultModel: parsed.default_model || null,
    providers: Object.keys(parsed.providers || {}),
    models: Object.keys(parsed.models || {}),
    withProbe,
  };
}

function removeManagedProvider(configPath, spec, { dryRun = false } = {}) {
  if (!configPath || !fs.existsSync(configPath)) {
    return { ok: true, dryRun, configPath, changed: false, existed: false };
  }
  const before = fs.readFileSync(configPath, 'utf8');
  const isOwned = (header) => isOwnedProviderOrModelHeader(header, spec.providerNames);
  let next = removeTomlTables(before, isOwned);
  next = stripManagedCommentMarkers(next, spec.blockId);
  next = removeTopLevelKey(next, 'default_model', spec.modelPrefix);

  const parsedWithoutDefault = parseAndValidateToml(next);
  if (!parsedWithoutDefault.default_model) {
    const bakOriginal = `${configPath}.bak-original`;
    if (fs.existsSync(bakOriginal)) {
      const origParsed = parseAndValidateToml(fs.readFileSync(bakOriginal, 'utf8'));
      if (origParsed.default_model) {
        next = upsertTopLevelKey(next, 'default_model', tomlStr(origParsed.default_model));
      }
    }
  }

  const parsed = parseAndValidateToml(next);
  const changed = next !== before;
  if (changed && !dryRun) {
    fs.writeFileSync(configPath, next, 'utf8');
  }
  return {
    ok: true,
    dryRun,
    configPath,
    changed,
    defaultModel: parsed.default_model || null,
    providers: Object.keys(parsed.providers || {}),
    models: Object.keys(parsed.models || {}),
  };
}

const LONGCAT_SPEC = {
  blockId: LONGCAT_BLOCK_ID,
  defaultBaseUrl: DEFAULT_LONGCAT_BASE_URL,
  defaultModel: 'LongCat/LongCat-2.5',
  modelPrefix: 'LongCat',
  providerNames: ['LongCat', 'LongCatProbe'],
  resolveKey: resolveLongCatApiKey,
  buildSection: buildLongCatTomlSection,
};

const DEEPSEEK_SPEC = {
  blockId: DEEPSEEK_BLOCK_ID,
  defaultBaseUrl: DEFAULT_DEEPSEEK_BASE_URL,
  defaultModel: 'DeepSeek/deepseek-v4-pro',
  modelPrefix: 'DeepSeek',
  providerNames: ['DeepSeek', 'DeepSeekProbe'],
  resolveKey: resolveDeepSeekApiKey,
  buildSection: buildDeepSeekTomlSection,
};

/**
 * Configure LongCat provider & models in Kimi Code `config.toml` idempotently.
 */
export function configureLongCat(configPath, options = {}) {
  return configureManagedProvider(configPath, LONGCAT_SPEC, options);
}

export function removeLongCat(configPath, options = {}) {
  return removeManagedProvider(configPath, LONGCAT_SPEC, options);
}

/**
 * Configure DeepSeek provider & models in Kimi Code `config.toml` idempotently.
 */
export function configureDeepSeek(configPath, options = {}) {
  return configureManagedProvider(configPath, DEEPSEEK_SPEC, options);
}

export function removeDeepSeek(configPath, options = {}) {
  return removeManagedProvider(configPath, DEEPSEEK_SPEC, options);
}

export function restoreKimiCodeConfig(configPath, { dryRun = false } = {}) {
  const bakOriginal = `${configPath}.bak-original`;
  if (!fs.existsSync(bakOriginal)) {
    throw new Error(`Original backup not found: ${bakOriginal}`);
  }
  const origText = fs.readFileSync(bakOriginal, 'utf8');
  const parsed = parseAndValidateToml(origText);
  if (!dryRun) {
    fs.copyFileSync(bakOriginal, configPath);
  }
  return {
    ok: true,
    dryRun,
    configPath,
    restoredFrom: bakOriginal,
    defaultModel: parsed.default_model || null,
    providers: Object.keys(parsed.providers || {}),
  };
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate parsed config.toml against Kimi Code 1.5.1 Zod schemas (lcn / Psn / Isn).
 */
export function validateKimiCodeConfigSchema(parsed) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(parsed)) {
    return { valid: false, errors: ['config.toml root must be a TOML table'], warnings };
  }

  const providerSet = new Set();
  if (parsed.providers !== undefined) {
    if (!isPlainObject(parsed.providers)) {
      errors.push('providers must be a table of [providers.<name>] entries');
    } else {
      for (const [name, p] of Object.entries(parsed.providers)) {
        providerSet.add(name);
        if (!isPlainObject(p)) {
          errors.push(`providers.${name} must be a table`);
          continue;
        }
        if (typeof p.type !== 'string' || !VALID_PROVIDER_TYPES.includes(p.type)) {
          errors.push(`providers.${name}.type "${p.type}" is invalid; expected one of ${VALID_PROVIDER_TYPES.join(', ')}`);
        }
        if (p.base_url !== undefined && typeof p.base_url !== 'string') {
          errors.push(`providers.${name}.base_url must be a string`);
        }
        if (p.oauth !== undefined) {
          if (!isPlainObject(p.oauth)) {
            errors.push(`providers.${name}.oauth must be a table`);
          } else {
            if (!['file', 'keyring'].includes(p.oauth.storage)) {
              errors.push(`providers.${name}.oauth.storage must be "file" or "keyring"`);
            }
            if (typeof p.oauth.key !== 'string' || !p.oauth.key.trim()) {
              errors.push(`providers.${name}.oauth.key must be a non-empty string`);
            }
          }
        }
      }
    }
  }

  if (parsed.models !== undefined) {
    if (!isPlainObject(parsed.models)) {
      errors.push('models must be a table of [models.<name>] entries');
    } else {
      for (const [name, m] of Object.entries(parsed.models)) {
        if (!isPlainObject(m)) {
          errors.push(`models."${name}" must be a table`);
          continue;
        }
        if (typeof m.provider !== 'string' || !m.provider.trim()) {
          errors.push(`models."${name}".provider must be a non-empty string`);
        } else if (parsed.providers !== undefined && !providerSet.has(m.provider)) {
          warnings.push(`models."${name}" references undefined provider "${m.provider}"`);
        }
        if (typeof m.model !== 'string' || !m.model.trim()) {
          errors.push(`models."${name}".model must be a non-empty string`);
        }
        if (!Number.isInteger(m.max_context_size) || m.max_context_size < 1) {
          errors.push(`Model "${name}" must define a positive integer max_context_size in config.toml`);
        }
        if (m.max_input_size !== undefined && (!Number.isInteger(m.max_input_size) || m.max_input_size < 1)) {
          errors.push(`models."${name}".max_input_size must be a positive integer`);
        }
        if (m.max_output_size !== undefined && (!Number.isInteger(m.max_output_size) || m.max_output_size < 1)) {
          errors.push(`models."${name}".max_output_size must be a positive integer`);
        }
        if (m.protocol !== undefined && !VALID_MODEL_PROTOCOLS.includes(m.protocol)) {
          errors.push(`models."${name}".protocol "${m.protocol}" must be one of ${VALID_MODEL_PROTOCOLS.join(', ')}`);
        }
        if (m.capabilities !== undefined) {
          if (!Array.isArray(m.capabilities) || !m.capabilities.every((c) => typeof c === 'string')) {
            errors.push(`models."${name}".capabilities must be an array of strings`);
          } else {
            for (const cap of m.capabilities) {
              if (!VALID_CAPABILITIES.includes(cap.trim().toLowerCase())) {
                warnings.push(`models."${name}".capabilities has unrecognized capability "${cap}"`);
              }
            }
          }
        }
      }
    }
  }

  if (parsed.default_permission_mode !== undefined && !VALID_PERMISSION_MODES.includes(parsed.default_permission_mode)) {
    errors.push(`default_permission_mode "${parsed.default_permission_mode}" must be one of ${VALID_PERMISSION_MODES.join(', ')}`);
  }
  if (parsed.default_model !== undefined && (typeof parsed.default_model !== 'string' || !parsed.default_model.trim())) {
    errors.push('default_model must be a non-empty string');
  }
  if (parsed.extra_skill_dirs !== undefined && (!Array.isArray(parsed.extra_skill_dirs) || !parsed.extra_skill_dirs.every((d) => typeof d === 'string'))) {
    errors.push('extra_skill_dirs must be an array of strings');
  }
  if (parsed.extra_agent_dirs !== undefined && (!Array.isArray(parsed.extra_agent_dirs) || !parsed.extra_agent_dirs.every((d) => typeof d === 'string'))) {
    errors.push('extra_agent_dirs must be an array of strings');
  }

  if (parsed.hooks !== undefined) {
    const hookRes = validateHooksConfig(parsed.hooks);
    if (!hookRes.valid) {
      errors.push(...hookRes.errors);
    }
  }

  return {
    valid: errors.length === 0,
    errors: errors.map((e) => redactText(e)),
    warnings: warnings.map((w) => redactText(w)),
  };
}

/**
 * Inspect Kimi Code `config.toml` and return a strictly redacted summary (never emits api_key).
 */
export function getKimiCodeConfigStatus(configPath) {
  const exists = Boolean(configPath && fs.existsSync(configPath));
  const bakOriginalExists = Boolean(configPath && fs.existsSync(`${configPath}.bak-original`));
  if (!exists) {
    return {
      exists: false,
      configPath,
      bakOriginalExists,
      tomllibValid: false,
      schemaValid: false,
      schemaErrors: [],
      schemaWarnings: [],
      defaultModel: null,
      defaultPermissionMode: null,
      hookCount: 0,
      extraSkillDirs: [],
      extraAgentDirs: [],
      providers: {},
      models: {},
      managedBlocks: [],
    };
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  let parsed = null;
  let tomllibValid = false;
  let parseError = null;
  try {
    parsed = parseAndValidateToml(raw);
    tomllibValid = true;
  } catch (err) {
    parseError = err.message;
  }

  const schemaCheck = tomllibValid
    ? validateKimiCodeConfigSchema(parsed)
    : { valid: false, errors: parseError ? [parseError] : [], warnings: [] };

  const providers = {};
  if (parsed?.providers && typeof parsed.providers === 'object') {
    for (const [name, p] of Object.entries(parsed.providers)) {
      providers[name] = {
        type: p?.type || null,
        baseUrl: p?.base_url || null,
        hasApiKey: Boolean(p?.api_key),
        hasOAuth: Boolean(p?.oauth),
      };
    }
  }

  const models = {};
  if (parsed?.models && typeof parsed.models === 'object') {
    for (const [name, m] of Object.entries(parsed.models)) {
      models[name] = {
        provider: m?.provider || null,
        model: m?.model || null,
        displayName: m?.display_name || null,
        maxContextSize: m?.max_context_size || null,
        maxOutputSize: m?.max_output_size || null,
        capabilities: Array.isArray(m?.capabilities) ? m.capabilities : [],
        reasoningKey: m?.reasoning_key || null,
      };
    }
  }

  return {
    exists: true,
    configPath,
    bytes: Buffer.byteLength(raw, 'utf8'),
    bakOriginalExists,
    tomllibValid,
    parseError,
    schemaValid: schemaCheck.valid,
    schemaErrors: schemaCheck.errors,
    schemaWarnings: schemaCheck.warnings,
    defaultModel: parsed?.default_model || null,
    defaultPermissionMode: parsed?.default_permission_mode || null,
    hookCount: Array.isArray(parsed?.hooks) ? parsed.hooks.length : 0,
    extraSkillDirs: Array.isArray(parsed?.extra_skill_dirs) ? parsed.extra_skill_dirs : [],
    extraAgentDirs: Array.isArray(parsed?.extra_agent_dirs) ? parsed.extra_agent_dirs : [],
    providers,
    models,
    managedBlocks: extractManagedBlocks(raw),
  };
}

function parseCliFlags(argv) {
  const flags = {
    dryRun: false,
    withProbe: false,
    keepDefaultModel: false,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--with-probe') flags.withProbe = true;
    else if (a === '--keep-default-model') flags.keepDefaultModel = true;
    else if (a === '--config') flags.config = argv[++i];
    else if (a === '--key-file') flags.keyFile = argv[++i];
    else if (a === '--base-url') flags.baseUrl = argv[++i];
    else if (a === '--probe-url') flags.probeUrl = argv[++i];
    else if (a === '--default-model') flags.defaultModel = argv[++i];
    else pos.push(a);
  }
  return { flags, cmd: pos[0], args: pos.slice(1) };
}

function main() {
  const paths = resolvePaths();
  const { flags, cmd } = parseCliFlags(process.argv.slice(2));
  const targetConfig = flags.config ? path.resolve(flags.config) : paths.kimiCodeConfigToml;

  try {
    switch (cmd) {
      case 'status':
        console.log(JSON.stringify(getKimiCodeConfigStatus(targetConfig), null, 2));
        break;
      case 'backup':
        console.log(JSON.stringify(backupKimiCodeConfig(targetConfig, { dryRun: flags.dryRun }), null, 2));
        break;
      case 'configure-longcat':
        console.log(JSON.stringify(configureLongCat(targetConfig, flags), null, 2));
        break;
      case 'remove-longcat':
        console.log(JSON.stringify(removeLongCat(targetConfig, { dryRun: flags.dryRun }), null, 2));
        break;
      case 'configure-deepseek':
        console.log(JSON.stringify(configureDeepSeek(targetConfig, flags), null, 2));
        break;
      case 'remove-deepseek':
        console.log(JSON.stringify(removeDeepSeek(targetConfig, { dryRun: flags.dryRun }), null, 2));
        break;
      case 'restore':
        console.log(JSON.stringify(restoreKimiCodeConfig(targetConfig, { dryRun: flags.dryRun }), null, 2));
        break;
      default:
        console.log([
          'kimi_code_config.mjs —— Kimi Code 1.5.x config.toml 安全管理器',
          '',
          '  node src/kimi_code_config.mjs status',
          '  node src/kimi_code_config.mjs backup [--dry-run]',
          '  node src/kimi_code_config.mjs configure-longcat [--with-probe] [--keep-default-model] [--dry-run]',
          '  node src/kimi_code_config.mjs remove-longcat [--dry-run]',
          '  node src/kimi_code_config.mjs configure-deepseek [--with-probe] [--keep-default-model] [--dry-run]',
          '  node src/kimi_code_config.mjs remove-deepseek [--dry-run]',
          '  node src/kimi_code_config.mjs restore [--dry-run]',
        ].join('\n'));
    }
  } catch (err) {
    console.error(`[ERROR] ${redactText(err.message)}`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
