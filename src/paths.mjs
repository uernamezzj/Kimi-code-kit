import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, '..');

const PROCESS_INSTALL_CACHE = new Map();

/**
 * Resolve user-level kit state directory (kept outside the repo so packaged bundles stay zero-state).
 */
export function getKitStateDir(env = process.env, platform = process.platform) {
  if (env.KIMI_CODE_KIT_STATE_DIR) {
    return env.KIMI_CODE_KIT_STATE_DIR;
  }
  const homeDir = env.USERPROFILE || env.HOME || '';
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || (homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
    return base ? path.join(base, 'KimiCodeKit') : '';
  }
  if (platform === 'darwin') {
    return homeDir ? path.join(homeDir, 'Library', 'Application Support', 'KimiCodeKit') : '';
  }
  const xdg = env.XDG_STATE_HOME || (homeDir ? path.join(homeDir, '.local', 'state') : '');
  return xdg ? path.join(xdg, 'kimi-code-kit') : '';
}

/**
 * Resolve the executable path inside a Kimi Code installation directory on Windows or macOS.
 */
export function resolveKimiCodeExePath(installDir, platform = process.platform) {
  if (!installDir) return '';
  if (platform === 'darwin') {
    const preferred = path.join(installDir, 'Contents', 'MacOS', 'Kimi Code');
    if (fs.existsSync(preferred)) return preferred;
    const macOsDir = path.join(installDir, 'Contents', 'MacOS');
    if (fs.existsSync(macOsDir)) {
      try {
        const entries = fs.readdirSync(macOsDir).filter((n) => !n.startsWith('.'));
        if (entries.length > 0) return path.join(macOsDir, entries[0]);
      } catch {
        // ignore unreadable directory
      }
    }
    return preferred;
  }
  return path.join(installDir, 'Kimi Code.exe');
}

/**
 * Resolve the app.asar path inside a Kimi Code installation directory on Windows or macOS.
 */
export function resolveKimiCodeAsarPath(installDir, platform = process.platform) {
  if (!installDir) return '';
  if (platform === 'darwin') {
    return path.join(installDir, 'Contents', 'Resources', 'app.asar');
  }
  return path.join(installDir, 'resources', 'app.asar');
}

/**
 * Validate whether a directory is a genuine standalone Kimi Code 1.5.x installation
 * (distinguishing it from legacy Kimi Desktop `Kimi.exe`).
 */
export function isValidKimiCodeInstallDir(dir, platform = process.platform) {
  if (!dir || typeof dir !== 'string') return false;
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    const asarPath = resolveKimiCodeAsarPath(dir, platform);
    if (!fs.existsSync(asarPath)) return false;
    if (platform === 'win32') {
      return fs.existsSync(path.join(dir, 'Kimi Code.exe'));
    }
    if (platform === 'darwin') {
      return fs.existsSync(path.join(dir, 'Contents', 'Info.plist')) || fs.existsSync(resolveKimiCodeExePath(dir, platform));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize a user-supplied path (exe, app bundle, .lnk shortcut, app.asar, or install root)
 * into a validated Kimi Code installation directory, or null if invalid.
 */
export function normalizeInstallCandidate(rawInput, platform = process.platform) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  let cleaned = rawInput.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!cleaned) return null;

  // Strip trailing icon index like ",0" from Registry DisplayIcon values
  cleaned = cleaned.replace(/,\s*-?\d+$/, '').trim();

  if (platform === 'win32' && cleaned.toLowerCase().endsWith('.lnk') && fs.existsSync(cleaned)) {
    const target = resolveWindowsShortcut(cleaned);
    if (target) cleaned = target;
  }

  let cur;
  try {
    cur = path.resolve(cleaned);
  } catch {
    return null;
  }

  if (fs.existsSync(cur) && fs.statSync(cur).isFile()) {
    cur = path.dirname(cur);
  }

  for (let depth = 0; depth < 5 && cur; depth++) {
    if (isValidKimiCodeInstallDir(cur, platform)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function runEncodedPowerShell(scriptText, timeout = 7000) {
  const full = `$ProgressPreference = 'SilentlyContinue'\n${scriptText}`;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
}

function resolveWindowsShortcut(lnkPath) {
  try {
    const escaped = lnkPath.replace(/'/g, "''");
    const out = runEncodedPowerShell(
      `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${escaped}'); if($s.TargetPath){Write-Output $s.TargetPath}`,
      4000,
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function loadCachedInstallDir(env = process.env, platform = process.platform) {
  const stateDir = getKitStateDir(env, platform);
  if (!stateDir) return null;
  const cfgPath = path.join(stateDir, 'config.json');
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const cand = parsed?.kimiCodeInstallDir;
    return isValidKimiCodeInstallDir(cand, platform) ? cand : null;
  } catch {
    return null;
  }
}

export function saveVerifiedInstallDir(installDir, source = 'auto', env = process.env, platform = process.platform) {
  if (!isValidKimiCodeInstallDir(installDir, platform)) return null;
  const stateDir = getKitStateDir(env, platform);
  if (!stateDir) return null;
  const cfgPath = path.join(stateDir, 'config.json');
  try {
    let existing = {};
    if (fs.existsSync(cfgPath)) {
      existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
    }
    const next = {
      ...existing,
      kimiCodeInstallDir: installDir,
      source,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2), 'utf8');
    return cfgPath;
  } catch {
    return null;
  }
}

function getMountedWindowsDrives() {
  const drives = [];
  for (let code = 67; code <= 90; code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(root)) drives.push(root);
    } catch {
      // skip inaccessible drive
    }
  }
  return drives;
}

function probeWindowsSystemSources(env) {
  const found = [];
  const push = (raw, source) => {
    const norm = normalizeInstallCandidate(raw, 'win32');
    if (norm) found.push({ dir: norm, source });
  };

  // 1. Running Kimi Code.exe process + Uninstall Registry + MuiCache + Start Menu/Desktop .lnk
  try {
    const psScript = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "Get-CimInstance Win32_Process -Filter \"Name='Kimi Code.exe'\" | ForEach-Object { if($_.ExecutablePath){ Write-Output ('PROC|' + $_.ExecutablePath) } }",
      "$regPaths = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
      "foreach($rp in $regPaths){ Get-ItemProperty $rp | Where-Object { $_.DisplayName -match 'Kimi Code' -or $_.DisplayIcon -match 'Kimi Code\\.exe' } | ForEach-Object { if($_.InstallLocation){ Write-Output ('REG|' + $_.InstallLocation) }; if($_.DisplayIcon){ Write-Output ('REG|' + $_.DisplayIcon) }; if($_.UninstallString -and $_.UninstallString -match '\"?([A-Za-z]:\\\\[^\"]+\\.exe)\"?'){ Write-Output ('REG|' + $Matches[1]) } } }",
      "$mui = Get-ItemProperty 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache'",
      "if($mui){ $mui.PSObject.Properties | Where-Object { $_.Name -match 'Kimi Code\\.exe' } | ForEach-Object { Write-Output ('MUI|' + ($_.Name -replace '\\.(FriendlyAppName|ApplicationCompany)$','')) } }",
      "$sh = New-Object -ComObject WScript.Shell",
      "$lnkDirs = @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('CommonDesktopDirectory'),[Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('CommonPrograms'))",
      "foreach($d in $lnkDirs){ if($d -and (Test-Path $d)){ Get-ChildItem -Path $d -Filter '*Kimi*.lnk' -Recurse | ForEach-Object { try { $t = $sh.CreateShortcut($_.FullName).TargetPath; if($t){ Write-Output ('LNK|' + $t) } } catch {} } } }",
    ].join('\n');
    const out = runEncodedPowerShell(psScript, 7000);
    for (const line of out.split(/\r?\n/)) {
      const sep = line.indexOf('|');
      if (sep <= 0) continue;
      const tag = line.slice(0, sep).trim();
      const val = line.slice(sep + 1).trim();
      const srcMap = { PROC: 'process', REG: 'registry', MUI: 'muicache', LNK: 'shortcut' };
      push(val, srcMap[tag] || 'windows');
    }
  } catch {
    // PowerShell query failed; continue to pure filesystem fallbacks
  }

  // 2. Standard candidate directories across every mounted drive letter
  const localAppData = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : '');
  const progFiles = env.ProgramFiles || '';
  const progFiles86 = env['ProgramFiles(x86)'] || '';
  const relNames = [
    path.join('Programs', 'Kimi Code'),
    path.join('Program Files', 'Kimi Code'),
    path.join('Program Files (x86)', 'Kimi Code'),
    'Kimi Code',
    'KimiCode',
    path.join('Apps', 'Kimi Code'),
    path.join('Software', 'Kimi Code'),
    path.join('Tools', 'Kimi Code'),
    path.join('AI', 'Kimi Code'),
  ];
  const stdCandidates = [
    localAppData ? path.join(localAppData, 'Programs', 'Kimi Code') : '',
    progFiles ? path.join(progFiles, 'Kimi Code') : '',
    progFiles86 ? path.join(progFiles86, 'Kimi Code') : '',
  ].filter(Boolean);

  for (const drive of getMountedWindowsDrives()) {
    for (const rel of relNames) {
      stdCandidates.push(path.join(drive, rel));
    }
  }
  for (const cand of stdCandidates) {
    push(cand, 'standard-dir');
  }

  return found;
}

const SKIP_SCAN_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'windows',
  'winsxs',
  'recovery',
  'perflogs',
  'node_modules',
  '.git',
  'appdata',
  'programdata',
  '$windows.~bt',
  'msocache',
]);

function scanDrivesShallowForKimiCode(maxDepth = 3) {
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    if (isValidKimiCodeInstallDir(dir, 'win32')) {
      hits.push({ dir, source: 'drive-scan' });
      return;
    }
    if (depth === maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.startsWith('.') || SKIP_SCAN_DIRS.has(lower)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  for (const drive of getMountedWindowsDrives()) {
    walk(drive, 0);
  }
  return hits;
}

function probeMacOsSystemSources(env) {
  const found = [];
  const push = (raw, source) => {
    const norm = normalizeInstallCandidate(raw, 'darwin');
    if (norm) found.push({ dir: norm, source });
  };

  // 1. Running process
  try {
    const psOut = execFileSync('ps', ['-axo', 'comm='], { encoding: 'utf8', timeout: 3000 });
    for (const line of psOut.split(/\r?\n/)) {
      if (line.includes('Kimi Code.app')) {
        const idx = line.indexOf('Kimi Code.app');
        push(line.slice(0, idx + 'Kimi Code.app'.length), 'process');
      }
    }
  } catch {
    // ignore
  }

  // 2. Spotlight (finds custom locations anywhere on macOS)
  for (const query of [
    "kMDItemCFBundleIdentifier == 'com.kimi.code.desktop'",
    "kMDItemFSName == 'Kimi Code.app'",
  ]) {
    try {
      const out = execFileSync('mdfind', [query], { encoding: 'utf8', timeout: 4000 });
      for (const line of out.split(/\r?\n/)) {
        if (line.trim()) push(line.trim(), 'spotlight');
      }
    } catch {
      // ignore if Spotlight unavailable
    }
  }

  // 3. Standard and portable locations
  const homeDir = env.HOME || '';
  const stdDirs = [
    '/Applications/Kimi Code.app',
    '/Applications/Utilities/Kimi Code.app',
    homeDir ? path.join(homeDir, 'Applications', 'Kimi Code.app') : '',
    homeDir ? path.join(homeDir, 'Desktop', 'Kimi Code.app') : '',
    homeDir ? path.join(homeDir, 'Downloads', 'Kimi Code.app') : '',
  ].filter(Boolean);

  for (const cand of stdDirs) {
    push(cand, 'standard-dir');
  }

  if (fs.existsSync('/Volumes')) {
    try {
      for (const vol of fs.readdirSync('/Volumes')) {
        push(path.join('/Volumes', vol, 'Kimi Code.app'), 'volume');
      }
    } catch {
      // ignore
    }
  }

  return found;
}

/**
 * Discover all Kimi Code 1.5.x installations across env overrides, cache, OS metadata,
 * shortcuts/Spotlight, standard directories on all drives, and shallow filesystem scan.
 */
export function discoverKimiCodeInstallations(
  env = process.env,
  { rescan = false, includeDeepScan = true, platform = process.platform } = {},
) {
  const candidates = [];
  const seen = new Set();
  const add = (dir, source) => {
    if (!dir) return;
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ dir, source });
  };

  if (env.KIMI_CODE_INSTALL_DIR) {
    const norm = normalizeInstallCandidate(env.KIMI_CODE_INSTALL_DIR, platform);
    add(norm || env.KIMI_CODE_INSTALL_DIR, 'env');
    return { installDir: norm || env.KIMI_CODE_INSTALL_DIR, source: 'env', found: Boolean(norm), candidates };
  }
  if (env.KIMI_CODE_EXE) {
    const norm = normalizeInstallCandidate(env.KIMI_CODE_EXE, platform);
    if (norm) {
      add(norm, 'env-exe');
      return { installDir: norm, source: 'env-exe', found: true, candidates };
    }
  }

  if (!rescan) {
    const cached = loadCachedInstallDir(env, platform);
    if (cached) {
      add(cached, 'cache');
      return { installDir: cached, source: 'cache', found: true, candidates };
    }
  }

  if (env.KIMI_CODE_SKIP_DISCOVERY === '1') {
    const fallback = defaultFallbackInstallDir(env, platform);
    return { installDir: fallback, source: 'fallback', found: isValidKimiCodeInstallDir(fallback, platform), candidates };
  }

  const systemHits = platform === 'win32'
    ? probeWindowsSystemSources(env)
    : platform === 'darwin'
      ? probeMacOsSystemSources(env)
      : [];

  for (const h of systemHits) add(h.dir, h.source);

  if (candidates.length === 0 && includeDeepScan && platform === 'win32') {
    for (const h of scanDrivesShallowForKimiCode(3)) add(h.dir, h.source);
  }

  if (candidates.length > 0) {
    const winner = candidates[0];
    if (env.KIMI_CODE_NO_CACHE !== '1') {
      saveVerifiedInstallDir(winner.dir, winner.source, env, platform);
    }
    return { installDir: winner.dir, source: winner.source, found: true, candidates };
  }

  const fallback = defaultFallbackInstallDir(env, platform);
  return { installDir: fallback, source: 'fallback', found: false, candidates };
}

function defaultFallbackInstallDir(env, platform = process.platform) {
  const homeDir = env.USERPROFILE || env.HOME || '';
  const localAppData = env.LOCALAPPDATA || (homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
  if (platform === 'darwin') return '/Applications/Kimi Code.app';
  if (localAppData) return path.join(localAppData, 'Programs', 'Kimi Code');
  return 'Kimi Code';
}

function detectKimiCodeInstallDir(env, localAppData, platform = process.platform) {
  if (env.KIMI_CODE_INSTALL_DIR) {
    return normalizeInstallCandidate(env.KIMI_CODE_INSTALL_DIR, platform) || env.KIMI_CODE_INSTALL_DIR;
  }
  if (env.KIMI_CODE_EXE) {
    const norm = normalizeInstallCandidate(env.KIMI_CODE_EXE, platform);
    if (norm) return norm;
  }

  const cacheKey = `${platform}|${env.KIMI_CODE_KIT_STATE_DIR || ''}|${localAppData || ''}|${env.HOME || ''}|${env.KIMI_CODE_SKIP_DISCOVERY || ''}`;
  const cachedMem = PROCESS_INSTALL_CACHE.get(cacheKey);
  if (cachedMem && isValidKimiCodeInstallDir(cachedMem.dir, platform)) {
    return cachedMem.dir;
  }

  const res = discoverKimiCodeInstallations(env, { includeDeepScan: false, platform });
  if (res.found) {
    PROCESS_INSTALL_CACHE.set(cacheKey, { dir: res.installDir, source: res.source });
    return res.installDir;
  }

  // Only run shallow multi-drive scan if fast checks missed and discovery wasn't suppressed
  if (env.KIMI_CODE_SKIP_DISCOVERY !== '1' && platform === 'win32') {
    const deep = discoverKimiCodeInstallations(env, { includeDeepScan: true, platform });
    if (deep.found) {
      PROCESS_INSTALL_CACHE.set(cacheKey, { dir: deep.installDir, source: deep.source });
      return deep.installDir;
    }
  }

  return res.installDir;
}

/**
 * Resolve paths for both standalone Kimi Code 1.5.x (`~/.kimi-code`) and legacy
 * Kimi Desktop (`%APPDATA%\kimi-desktop`) with environment overrides for isolated tests.
 */
export function resolvePaths(env = process.env, projectRoot = DEFAULT_PROJECT_ROOT) {
  const homeDir = env.USERPROFILE || env.HOME || '';
  const localAppData = env.LOCALAPPDATA || (homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
  const appData = env.APPDATA || (homeDir ? path.join(homeDir, 'AppData', 'Roaming') : '');

  // --- Standalone Kimi Code 1.5.x ---
  const kimiCodeInstallDir = detectKimiCodeInstallDir(env, localAppData, process.platform);
  const kimiCodeExe = env.KIMI_CODE_EXE || resolveKimiCodeExePath(kimiCodeInstallDir, process.platform);
  const kimiCodeAsar = resolveKimiCodeAsarPath(kimiCodeInstallDir, process.platform);
  const kimiCodeHome = env.KIMI_CODE_HOME || (homeDir ? path.join(homeDir, '.kimi-code') : '');
  const kimiCodeConfigToml = kimiCodeHome ? path.join(kimiCodeHome, 'config.toml') : '';
  const kimiCodeTuiToml = kimiCodeHome ? path.join(kimiCodeHome, 'tui.toml') : '';
  const kimiCodeSystemMd = kimiCodeHome ? path.join(kimiCodeHome, 'SYSTEM.md') : '';
  const kimiCodeAgentsMd = kimiCodeHome ? path.join(kimiCodeHome, 'AGENTS.md') : '';
  const kimiCodeAgentsDir = kimiCodeHome ? path.join(kimiCodeHome, 'agents') : '';
  const kimiCodeGenericAgentsDir = homeDir ? path.join(homeDir, '.agents', 'agents') : '';
  const kimiCodeSessionsRoot = env.KIMI_CODE_SESSIONS_ROOT || (kimiCodeHome ? path.join(kimiCodeHome, 'sessions') : '');
  const kimiCodeSkillsRoot = kimiCodeHome ? path.join(kimiCodeHome, 'skills') : '';
  const kimiCodeMcpJson = kimiCodeHome ? path.join(kimiCodeHome, 'mcp.json') : '';
  const kimiCodePluginsJson = kimiCodeHome ? path.join(kimiCodeHome, 'plugins', 'installed.json') : '';
  const kimiCodeServerInstancesDir = kimiCodeHome ? path.join(kimiCodeHome, 'server', 'instances') : '';
  const kimiCodeLogFile = kimiCodeHome ? path.join(kimiCodeHome, 'logs', 'kimi-code.log') : '';

  // --- Legacy Kimi Desktop / Daimon ---
  const installDir = env.KIMI_INSTALL_DIR || path.join(localAppData, 'Programs', 'kimi-desktop');
  const kimiExe = env.KIMI_EXE || path.join(installDir, 'Kimi.exe');
  const stampSrc = env.KIMI_STAMP_SRC
    || path.join(installDir, 'resources', 'resources', 'daimon-bundle.tar.gz.stamp');

  const appDataDir = env.KIMI_APPDATA_DIR || path.join(appData, 'kimi-desktop');
  const bundleDir = env.KIMI_BUNDLE_DIR || path.join(appDataDir, 'daimon-bundle');
  const appDir = path.join(bundleDir, 'app', 'daimon');
  const promptDir = env.KIMI_PROMPT_DIR
    || path.join(appDir, 'dist', 'src', 'core', 'runtime', 'system-prompt', 'prompts', '_common');

  const shareDir = env.KIMI_SHARE_DIR || path.join(appDataDir, 'daimon-share');
  const daimonDir = path.join(shareDir, 'daimon');
  const daimonConfigJson = path.join(daimonDir, 'config.json');
  const runtimeHomeDir = path.join(daimonDir, 'runtime', 'kimi-code', 'home');
  const runtimeConfigToml = path.join(daimonDir, 'runtime', 'kimi-code', 'config.toml');
  const sessionsRoot = env.KIMI_SESSIONS_ROOT || path.join(runtimeHomeDir, 'sessions');
  const skillsRoot = env.KIMI_SKILLS_ROOT || path.join(daimonDir, 'skills');
  const defaultWorkDir = env.KIMI_WORK_DIR || (homeDir ? path.join(homeDir, 'Documents', 'kimi', 'workspace') : '');

  const brandAgentsMd = path.join(runtimeHomeDir, 'AGENTS.md');
  const genericAgentsMd = homeDir ? path.join(homeDir, '.agents', 'AGENTS.md') : '';
  const workspaceAgentsMd = defaultWorkDir ? path.join(defaultWorkDir, 'AGENTS.md') : '';

  const backupRoot = env.KIMI_BACKUP_DIR || path.join(projectRoot, 'backups');

  return {
    projectRoot,
    homeDir,
    localAppData,
    appData,
    // Kimi Code 1.5.x
    kimiCodeInstallDir,
    kimiCodeExe,
    kimiCodeAsar,
    kimiCodeHome,
    kimiCodeConfigToml,
    kimiCodeTuiToml,
    kimiCodeSystemMd,
    kimiCodeAgentsMd,
    kimiCodeAgentsDir,
    kimiCodeGenericAgentsDir,
    kimiCodeSessionsRoot,
    kimiCodeSkillsRoot,
    kimiCodeMcpJson,
    kimiCodePluginsJson,
    kimiCodeServerInstancesDir,
    kimiCodeLogFile,
    // Kimi Desktop
    installDir,
    kimiExe,
    stampSrc,
    appDataDir,
    bundleDir,
    appDir,
    promptDir,
    shareDir,
    daimonDir,
    daimonConfigJson,
    runtimeHomeDir,
    runtimeConfigToml,
    sessionsRoot,
    skillsRoot,
    defaultWorkDir,
    brandAgentsMd,
    genericAgentsMd,
    workspaceAgentsMd,
    backupRoot,
  };
}

export function sha256(content) {
  return crypto.createHash('sha256').update(content, typeof content === 'string' ? 'utf8' : undefined).digest('hex');
}

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'cookie',
  'set-cookie',
]);

/**
 * Redact API keys (`sk-kimi-*`, LongCat `ak_*`), Bearer tokens, and JWTs from arbitrary text.
 */
export function redactText(input) {
  if (typeof input !== 'string' || !input) return input;
  return input
    .replace(/\b(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1<REDACTED>')
    .replace(/\bsk-kimi-[A-Za-z0-9_-]{6,}/g, 'sk-kimi-<REDACTED>')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-<REDACTED>')
    .replace(/\bak_[A-Za-z0-9]{12,}/g, 'ak_<REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<JWT_REDACTED>');
}

/**
 * Return a shallow-cloned headers object with sensitive headers and inline secrets redacted.
 */
export function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_HEADER_KEYS.has(lower)) {
      out[k] = '<REDACTED>';
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (typeof item === 'string' ? redactText(item) : item));
    } else if (typeof v === 'string') {
      out[k] = redactText(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
