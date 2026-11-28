'use strict';

const childProcess = require('node:child_process');
const path = require('node:path');

const DEFAULT_HOOK_PATH = path.join(__dirname, 'fetch_redirect_hook.cjs');

function isDaimonSpawn(command, args) {
  const parts = [String(command || '')];
  if (Array.isArray(args)) {
    for (const a of args) parts.push(String(a));
  }
  const joined = parts.join(' ');
  return /runner[\\/]cli\.js|daimon-bundle/i.test(joined);
}

function appendRequireFlag(existingNodeOptions, hookPath) {
  const normalized = String(existingNodeOptions || '').trim();
  // Node's NODE_OPTIONS parser treats '\' as an escape char on Windows; POSIX '/' works safely.
  const safePath = String(hookPath).replace(/\\/g, '/');
  const quoted = `--require "${safePath}"`;
  if (normalized.includes(safePath) || normalized.includes(String(hookPath))) {
    return normalized;
  }
  return normalized ? `${normalized} ${quoted}` : quoted;
}

/**
 * Pure helper returning updated spawn options when launching daimon; leaves all other
 * spawned processes untouched.
 */
function patchSpawnOptions(command, args, options, hookPath = DEFAULT_HOOK_PATH, parentEnv = process.env) {
  const probeUrl = parentEnv && parentEnv.KIMI_PROBE_URL ? String(parentEnv.KIMI_PROBE_URL).trim() : '';
  if (!probeUrl || !isDaimonSpawn(command, args)) {
    return options;
  }

  const opts = options ? { ...options } : {};
  const baseEnv = opts.env ? { ...opts.env } : { ...parentEnv };
  baseEnv.KIMI_PROBE_URL = probeUrl;
  if (parentEnv.KIMI_PROBE_TARGET_PREFIX) {
    baseEnv.KIMI_PROBE_TARGET_PREFIX = parentEnv.KIMI_PROBE_TARGET_PREFIX;
  }
  baseEnv.NODE_OPTIONS = appendRequireFlag(baseEnv.NODE_OPTIONS, hookPath);
  opts.env = baseEnv;
  return opts;
}

function installSpawnPreloadHook(hookPath = DEFAULT_HOOK_PATH) {
  if (!process.env.KIMI_PROBE_URL) {
    return false;
  }
  if (childProcess.__kimiProbeSpawnInstalled) {
    return true;
  }
  const origSpawn = childProcess.spawn.bind(childProcess);
  childProcess.spawn = function patchedSpawn(command, args, options) {
    let normArgs = args;
    let normOpts = options;
    if (!Array.isArray(args) && args && typeof args === 'object') {
      normOpts = args;
      normArgs = [];
      const nextOpts = patchSpawnOptions(command, normArgs, normOpts, hookPath, process.env);
      return origSpawn(command, nextOpts);
    }
    const nextOpts = patchSpawnOptions(command, normArgs, normOpts, hookPath, process.env);
    return origSpawn(command, normArgs, nextOpts);
  };
  childProcess.__kimiProbeSpawnInstalled = true;
  return true;
}

if (process.env.KIMI_PROBE_URL) {
  installSpawnPreloadHook();
}

module.exports = {
  DEFAULT_HOOK_PATH,
  isDaimonSpawn,
  appendRequireFlag,
  patchSpawnOptions,
  installSpawnPreloadHook,
};
