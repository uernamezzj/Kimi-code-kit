import fs from 'node:fs';
import path from 'node:path';

/**
 * Exact 15 critical relative paths checked by Kimi Desktop main/index.js
 * (`CRITICAL_BUNDLE_FILES` = bundle.json + package.json + 5 fixed stable entries + manifest + native deps).
 */
export const CRITICAL_BUNDLE_FILES = [
  'bundle.json',
  path.join('app', 'daimon', 'package.json'),
  path.join('app', 'daimon', 'dist', 'src', 'index.js'),
  path.join('app', 'daimon', 'dist', 'src', 'core', 'index.js'),
  path.join('app', 'daimon', 'dist', 'src', 'runner', 'cli.js'),
  path.join('app', 'daimon', 'dist', 'src', 'runner', 'index.js'),
  path.join('app', 'daimon', 'dist', 'src', 'shims', 'openclaw', 'index.js'),
  path.join('release', 'manifest.json'),
  path.join('app', 'daimon', 'node_modules', 'better-sqlite3', 'package.json'),
  path.join('app', 'daimon', 'node_modules', 'better-sqlite3', 'lib', 'index.js'),
  path.join('app', 'daimon', 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'),
  path.join('app', 'daimon', 'node_modules', '@moonshot-ai', 'agent-core', 'package.json'),
  path.join('app', 'daimon', 'node_modules', '@moonshot-ai', 'agent-core', 'dist', 'index.mjs'),
  path.join('app', 'daimon', 'node_modules', 'yazl', 'package.json'),
  path.join('app', 'daimon', 'node_modules', 'yazl', 'index.js'),
];

/**
 * Core paths required across Kimi Desktop 3.2.x (schemaVersion >= 2 split archives),
 * supplemented dynamically by dependencyBundling.retainedPackageNames & components.
 */
export const CRITICAL_BUNDLE_FILES_V2_CORE = [
  'bundle.json',
  path.join('app', 'daimon', 'package.json'),
  path.join('app', 'daimon', 'dist', 'src', 'index.js'),
  path.join('app', 'daimon', 'dist', 'src', 'core', 'index.js'),
  path.join('app', 'daimon', 'dist', 'src', 'runner', 'cli.js'),
  path.join('app', 'daimon', 'dist', 'src', 'runner', 'index.js'),
  path.join('release', 'manifest.json'),
];

const OPAQUE_LAYOUT = 'opaque-first-party-chunks';
const FUSE_WIRE_MAGIC = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
const FUSE_NAMES = [
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
  'WasmTrapHandlers',
];

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return undefined;
  }
}

function readJsonObject(filePath, rootLabel, issues) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { data: null, error: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError(`${rootLabel} root must be a JSON object`);
    }
    return { data: parsed, error: null };
  } catch (err) {
    issues.push(`invalid ${rootLabel}: ${err.message}`);
    return { data: null, error: err.message };
  }
}

function buildCriticalFileList(bundleSchema, manifest, packageManifest) {
  if (bundleSchema < 2) {
    return CRITICAL_BUNDLE_FILES;
  }
  const files = [...CRITICAL_BUNDLE_FILES_V2_CORE];
  const retained = manifest?.dependencyBundling?.retainedPackageNames;
  if (Array.isArray(retained)) {
    for (const pkg of retained) {
      if (typeof pkg === 'string' && pkg.trim()) {
        files.push(path.join('app', 'daimon', 'node_modules', ...pkg.split('/'), 'package.json'));
      }
    }
  }
  const components = packageManifest?.components;
  if (components && typeof components === 'object' && !Array.isArray(components)) {
    for (const comp of Object.keys(components)) {
      files.push(`.daimon-component-${comp}`);
    }
  }
  return files;
}

/**
 * Verify daimon-bundle integrity using the rules from Kimi Desktop's main process
 * (supporting both v1 single-tarball and v2 split daimon-package-manifest.json),
 * reading chunkCount / stableEntryCount dynamically from bundle.json.
 */
export function verifyBundleIntegrity(paths) {
  const { bundleDir, appDir, promptDir, stampSrc } = paths;
  const issues = [];

  const bundleJsonPath = path.join(bundleDir, 'bundle.json');
  const { data: manifest, error: manifestError } = readJsonObject(bundleJsonPath, 'bundle.json', issues);

  const hasLegacyStamp = Boolean(stampSrc && fs.existsSync(stampSrc));
  const packageManifestSrc = stampSrc
    ? path.join(path.dirname(stampSrc), 'daimon-package-manifest.json')
    : null;
  let packageManifest = null;
  let packageManifestError = null;
  if (!hasLegacyStamp && packageManifestSrc && fs.existsSync(packageManifestSrc)) {
    const res = readJsonObject(packageManifestSrc, 'daimon-package-manifest.json', issues);
    packageManifest = res.data;
    packageManifestError = res.error;
  }

  const bundleSchema = packageManifest && Number(packageManifest.schemaVersion) >= 2
    ? Number(packageManifest.schemaVersion)
    : 1;

  const criticalFiles = buildCriticalFileList(bundleSchema, manifest, packageManifest);
  const criticalPresent = [];
  const criticalMissing = [];
  for (const rel of criticalFiles) {
    const full = path.join(bundleDir, rel);
    if (fs.existsSync(full)) {
      criticalPresent.push(rel);
    } else {
      criticalMissing.push(rel);
      issues.push(`missing critical file: ${rel}`);
    }
  }

  const opaque = {
    applicable: false,
    expectedChunks: null,
    actualChunks: 0,
    chunksOk: true,
    expectedStableEntries: null,
    actualStableEntries: 0,
    stableOk: true,
  };

  if (manifest) {
    const jsLayout = manifest.javascript?.firstPartyLayout;
    const depLayout = manifest.dependencyBundling?.firstPartyLayout;
    if (jsLayout === OPAQUE_LAYOUT || depLayout === OPAQUE_LAYOUT) {
      opaque.applicable = true;
      if (jsLayout !== OPAQUE_LAYOUT || depLayout !== OPAQUE_LAYOUT) {
        opaque.chunksOk = false;
        opaque.stableOk = false;
        issues.push('bundle.json opaque firstPartyLayout mismatch between javascript and dependencyBundling');
      } else {
        const expectedChunks = manifest.dependencyBundling?.chunkCount;
        const internalDir = path.join(appDir, 'dist', '_internal');
        const actualChunks = fs.existsSync(internalDir)
          ? fs.readdirSync(internalDir).filter((name) => /^[ac]-.+/u.test(name)).length
          : 0;
        opaque.expectedChunks = expectedChunks;
        opaque.actualChunks = actualChunks;
        if (!Number.isInteger(expectedChunks) || expectedChunks <= 0) {
          opaque.chunksOk = false;
          issues.push('bundle.json missing valid dependencyBundling.chunkCount');
        } else if (actualChunks !== expectedChunks) {
          opaque.chunksOk = false;
          issues.push(`dist/_internal chunk count expected ${expectedChunks}, got ${actualChunks}`);
        }

        const expectedStable = manifest.dependencyBundling?.stableEntryCount;
        const stableDir = path.join(appDir, 'dist', 'src');
        const actualStable = walkFiles(stableDir).filter((f) => f.endsWith('.js')).length;
        opaque.expectedStableEntries = expectedStable;
        opaque.actualStableEntries = actualStable;
        if (Number.isInteger(expectedStable) && expectedStable > 0 && actualStable !== expectedStable) {
          opaque.stableOk = false;
          issues.push(`dist/src stable entry count expected ${expectedStable}, got ${actualStable}`);
        }
      }
    }
  }

  let want;
  let stampSource = stampSrc || null;
  if (hasLegacyStamp) {
    want = readTrimmed(stampSrc);
  } else if (packageManifest) {
    want = typeof packageManifest.bundleStamp === 'string' && packageManifest.bundleStamp.trim()
      ? packageManifest.bundleStamp.trim()
      : undefined;
    stampSource = packageManifestSrc;
  } else {
    want = undefined;
  }

  const extracted = readTrimmed(path.join(bundleDir, '.daimon-bundle-extracted'));
  const inner = readTrimmed(path.join(bundleDir, '.daimon-bundle-stamp'));
  const stampOk = Boolean(want) && (extracted === want || inner === want);
  if (!want) {
    issues.push(`missing stamp source: ${stampSrc}`);
  } else if (!stampOk) {
    issues.push('bundle stamp mismatch (next startup would re-extract daimon-bundle)');
  }

  const strayInCommon = [];
  if (fs.existsSync(promptDir)) {
    for (const entry of fs.readdirSync(promptDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) {
        strayInCommon.push(entry.name);
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    bundleSchema,
    bundleVersion: manifest?.version || null,
    bundleCreatedAt: manifest?.createdAt || null,
    manifestError,
    packageManifestError,
    critical: {
      total: criticalFiles.length,
      presentCount: criticalPresent.length,
      missing: criticalMissing,
    },
    opaque,
    stamp: {
      want: want || null,
      extracted: extracted || null,
      inner: inner || null,
      ok: stampOk,
      source: stampSource,
    },
    strayInCommon,
  };
}

/**
 * Read-only scan of an Electron binary for its fuse wire sentinel.
 * Reads in overlapping chunks so large executables do not spike memory.
 */
export function parseElectronFuses(exePath) {
  if (!exePath || !fs.existsSync(exePath)) {
    return { found: false, reason: 'executable not found' };
  }

  const chunkSize = 4 * 1024 * 1024;
  const overlap = 128;
  const fd = fs.openSync(exePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const total = stat.size;
    let offset = 0;
    const buf = Buffer.alloc(chunkSize + overlap);

    while (offset < total) {
      const toRead = Math.min(chunkSize + overlap, total - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;

      const slice = buf.subarray(0, bytesRead);
      const idx = slice.indexOf(FUSE_WIRE_MAGIC);
      if (idx !== -1 && idx + FUSE_WIRE_MAGIC.length + 2 <= bytesRead) {
        const headerStart = idx + FUSE_WIRE_MAGIC.length;
        const schemaVersion = slice[headerStart];
        const fuseCount = slice[headerStart + 1];
        if (headerStart + 2 + fuseCount > bytesRead) {
          offset += chunkSize;
          continue;
        }
        const fuses = {};
        for (let i = 0; i < fuseCount; i++) {
          const ch = String.fromCharCode(slice[headerStart + 2 + i]);
          const name = FUSE_NAMES[i] || `Fuse_${i}`;
          fuses[name] = ch === '1' ? true : ch === '0' ? false : ch;
        }
        return {
          found: true,
          offset: offset + idx,
          schemaVersion,
          fuseCount,
          fuses,
        };
      }

      if (offset + bytesRead >= total) break;
      offset += chunkSize;
    }
    return { found: false, reason: 'fuse sentinel not found' };
  } finally {
    fs.closeSync(fd);
  }
}
