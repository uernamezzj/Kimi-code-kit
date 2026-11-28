#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');

const INCLUDE_DIRS = ['src', 'recipes', 'tests', 'docs', '.kimi-code'];
const TEXT_EXTS = new Set(['.mjs', '.cjs', '.js', '.json', '.md', '.txt', '.toml', '.yml', '.yaml', '.bat', '.command', '.sh', '.gitignore', '.gitattributes']);
const ALLOWED_USER_TOKENS = new Set(['username', 'user', '<user>', '<username>', 'x', 'demo', 'example']);

function todayStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '2.0.0');
  } catch {
    return '2.0.0';
  }
}

function collectWhitelistedFiles() {
  const items = [];
  const rootEntries = fs.readdirSync(ROOT, { withFileTypes: true });
  const explicitRoot = new Set(['package.json', 'README.md', 'AGENTS.md', '.gitignore', '.gitattributes']);

  for (const entry of rootEntries) {
    if (!entry.isFile()) continue;
    if (explicitRoot.has(entry.name) || /\.(bat|command|sh)$/i.test(entry.name)) {
      items.push({ src: path.join(ROOT, entry.name), rel: entry.name });
    }
  }

  for (const dirName of INCLUDE_DIRS) {
    const base = path.join(ROOT, dirName);
    if (!fs.existsSync(base)) continue;
    const walk = (cur) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.armorlab-ws-')) continue;
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          if (/\.bak/i.test(entry.name) || /\.log$/i.test(entry.name)) continue;
          items.push({ src: full, rel: path.relative(ROOT, full) });
        }
      }
    };
    walk(base);
  }

  return items;
}

function getLocalUsernames() {
  const names = new Set();
  for (const k of ['USERNAME', 'USER', 'LOGNAME']) {
    const v = (process.env[k] || '').trim();
    if (v.length >= 3) names.add(v.toLowerCase());
  }
  try {
    const u = (os.userInfo().username || '').trim();
    if (u.length >= 3) names.add(u.toLowerCase());
  } catch {
    // ignore
  }
  return names;
}

function isTextFile(relPath) {
  const base = path.basename(relPath);
  if (TEXT_EXTS.has(base)) return true;
  return TEXT_EXTS.has(path.extname(relPath).toLowerCase());
}

/**
 * Scan every text file inside a staged release directory for leaked local paths, usernames, or secrets.
 */
export function scanReleaseCleanliness(targetDir, { projectRoot = ROOT } = {}) {
  const problems = [];
  const rootLit = path.resolve(projectRoot).toLowerCase().replace(/\//g, '\\');
  const localUsers = getLocalUsernames();

  const driveRx = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|*?\r\n]{1,120}/g;
  const userPathRx = /(?:users|home)[\\/]([A-Za-z0-9._-]{2,})/gi;
  const secretRx = /\b(?:sk-kimi-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{24,}|ak_[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/;
  const isSyntheticFixturePath = (fragLow, isTestOrRecipe) => {
    const clean = fragLow.replace(/\\\\/g, '\\').replace(/\//g, '\\');
    if (/^[cd]:\\(?:demo|lab|bin|daimon-bundle|hook|windows|inetpub)(?:\\|$)/.test(clean)) return true;
    if (isTestOrRecipe && /^[cd]:\\users\\x(?:\\|$)/.test(clean)) return true;
    return false;
  };

  const walk = (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(targetDir, full);

      if (rel.toLowerCase().endsWith('.bat')) {
        const buf = fs.readFileSync(full);
        if (buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
          problems.push({ rel, line: 1, reason: 'UTF-8 BOM in .bat file' });
        }
        let lf = 0;
        let crlf = 0;
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 0x0a) {
            lf++;
            if (i > 0 && buf[i - 1] === 0x0d) crlf++;
          }
        }
        if (lf === 0 || lf !== crlf) {
          problems.push({ rel, line: 1, reason: `.bat must use strict CRLF (LF=${lf}, CRLF=${crlf})` });
        }
      }

      if (rel.toLowerCase().endsWith('.command')) {
        const buf = fs.readFileSync(full);
        if (buf.includes(0x0d)) {
          problems.push({ rel, line: 1, reason: '.command must use Unix LF line endings' });
        }
      }

      if (!isTextFile(rel)) continue;
      const content = fs.readFileSync(full, 'utf8');
      const lines = content.split(/\r?\n/);
      const isTestOrRecipe = rel.startsWith(`tests${path.sep}`) || rel.startsWith(`recipes${path.sep}`);

      lines.forEach((line, idx) => {
        const lineno = idx + 1;
        const low = line.toLowerCase().replace(/\//g, '\\');

        if (secretRx.test(line) && !/MOCK|TOPSECRET|DUMMY|EXAMPLE/i.test(line)) {
          problems.push({ rel, line: lineno, reason: 'Possible unredacted secret/token', sample: line.trim().slice(0, 80) });
          return;
        }
        if (rootLit && low.includes(rootLit)) {
          problems.push({ rel, line: lineno, reason: 'Contains local project absolute path', sample: line.trim().slice(0, 80) });
          return;
        }

        userPathRx.lastIndex = 0;
        let um;
        while ((um = userPathRx.exec(line)) !== null) {
          const uname = um[1].toLowerCase();
          if (!ALLOWED_USER_TOKENS.has(uname) && localUsers.has(uname)) {
            problems.push({ rel, line: lineno, reason: `Contains local username (${uname})`, sample: line.trim().slice(0, 80) });
            return;
          }
        }

        driveRx.lastIndex = 0;
        let dm;
        while ((dm = driveRx.exec(line)) !== null) {
          const frag = dm[0];
          const fragLow = frag.toLowerCase().replace(/\//g, '\\');
          if (dm.index > 0 && line[dm.index - 1] === '%') continue;
          if (isSyntheticFixturePath(fragLow, isTestOrRecipe)) continue;
          if (fragLow.includes('<') || fragLow.includes('>')) continue;
          problems.push({ rel, line: lineno, reason: `Non-portable drive path (${frag.slice(0, 40)})`, sample: line.trim().slice(0, 80) });
          break;
        }
      });
    }
  };

  walk(targetDir);
  return problems;
}

function createZipArchive(sourceDir, zipPath) {
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  if (process.platform === 'win32') {
    const ps = `$ProgressPreference = 'SilentlyContinue'\nCompress-Archive -Path '${path.join(sourceDir, '*').replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -CompressionLevel Optimal`;
    const enc = Buffer.from(ps, 'utf16le').toString('base64');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { stdio: ['ignore', 'pipe', 'inherit'] });
  } else {
    execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: sourceDir, stdio: 'inherit' });
  }
}

export function buildRelease({ dirOnly = false, verify = false, outDir = DIST_DIR } = {}) {
  const version = readPackageVersion();
  const tag = `Kimi-code-kit-v${version}-${todayStamp()}`;
  const targetDir = path.join(outDir, tag);

  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  fs.mkdirSync(targetDir, { recursive: true });

  const items = collectWhitelistedFiles();
  for (const item of items) {
    const dest = path.join(targetDir, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(item.src, dest);
    if (item.rel.endsWith('.command') || item.rel.endsWith('.sh')) {
      try {
        fs.chmodSync(dest, 0o755);
      } catch {
        // ignore on Windows
      }
    }
  }

  // Ensure clean neutral-ws dir exists inside release package
  const neutralWs = path.join(targetDir, 'reports', 'neutral-ws');
  fs.mkdirSync(neutralWs, { recursive: true });
  fs.writeFileSync(path.join(neutralWs, '.gitkeep'), '', 'utf8');

  const problems = scanReleaseCleanliness(targetDir);
  if (problems.length > 0) {
    return { ok: false, targetDir, fileCount: items.length, problems };
  }

  if (verify) {
    execFileSync(process.execPath, ['--test', ...items.filter((i) => i.rel.startsWith(`tests${path.sep}`) && i.rel.endsWith('.test.mjs')).map((i) => i.rel)], {
      cwd: targetDir,
      stdio: 'inherit',
    });
  }

  let zipPath = null;
  if (!dirOnly) {
    zipPath = path.join(outDir, `${tag}.zip`);
    createZipArchive(targetDir, zipPath);
  }

  return {
    ok: true,
    tag,
    targetDir,
    zipPath,
    zipBytes: zipPath && fs.existsSync(zipPath) ? fs.statSync(zipPath).size : 0,
    fileCount: items.length,
    problems: [],
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const res = buildRelease({
    dirOnly: args.includes('--dir-only'),
    verify: args.includes('--verify'),
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exit(1);
}
