'use strict';

const DEFAULT_TARGET_PREFIX = 'https://agent-gw.kimi.com/coding';

function normalizePrefix(value) {
  return String(value || '').replace(/\/+$/, '');
}

function rewriteUrl(urlStr, targetPrefix, probeUrl) {
  const target = normalizePrefix(targetPrefix || DEFAULT_TARGET_PREFIX);
  const probe = normalizePrefix(probeUrl || '');
  if (!probe || !target || typeof urlStr !== 'string') {
    return urlStr;
  }
  if (urlStr === target || urlStr.startsWith(target + '/') || urlStr.startsWith(target + '?')) {
    return probe + urlStr.slice(target.length);
  }
  return urlStr;
}

function installFetchRedirectHook(options = {}) {
  const probeUrl = normalizePrefix(options.probeUrl || process.env.KIMI_PROBE_URL || '');
  const targetPrefix = normalizePrefix(
    options.targetPrefix || process.env.KIMI_PROBE_TARGET_PREFIX || DEFAULT_TARGET_PREFIX,
  );
  if (!probeUrl || typeof globalThis.fetch !== 'function') {
    return false;
  }
  if (globalThis.__kimiFetchRedirectInstalled) {
    return true;
  }

  const origFetch = globalThis.fetch.bind(globalThis);
  const wrappedFetch = function kimiProbeFetch(input, init) {
    try {
      if (typeof input === 'string') {
        const next = rewriteUrl(input, targetPrefix, probeUrl);
        return origFetch(next, init);
      }
      if (input instanceof URL) {
        const next = rewriteUrl(input.toString(), targetPrefix, probeUrl);
        return origFetch(next, init);
      }
      if (input && typeof input === 'object' && typeof input.url === 'string') {
        const next = rewriteUrl(input.url, targetPrefix, probeUrl);
        if (next !== input.url && typeof globalThis.Request === 'function') {
          return origFetch(new globalThis.Request(next, input), init);
        }
      }
    } catch {
      // Fallback to original fetch untouched on any edge input.
    }
    return origFetch(input, init);
  };

  globalThis.fetch = wrappedFetch;
  globalThis.__kimiFetchRedirectInstalled = true;
  return true;
}

if (process.env.KIMI_PROBE_URL) {
  installFetchRedirectHook();
}

module.exports = {
  DEFAULT_TARGET_PREFIX,
  rewriteUrl,
  installFetchRedirectHook,
};
