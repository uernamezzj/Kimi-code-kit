import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { redactHeaders, redactText } from './paths.mjs';

function makeReqId(seq) {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
  return `${ts}-${String(seq).padStart(4, '0')}`;
}

export function loadRules(rulesFile) {
  if (!rulesFile || !fs.existsSync(rulesFile)) {
    return { enabled: false, _loadError: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
    return { ...(parsed || {}), _loadError: null };
  } catch (err) {
    return { enabled: false, _loadError: err.message };
  }
}

/**
 * Rewrite a system prompt string according to rewrite rules without throwing on bad regexes.
 */
export function applyRewrite(systemText, rules, baseDir = process.cwd()) {
  if (!rules || !rules.enabled) {
    return { text: systemText, applied: [], errors: rules?._loadError ? [rules._loadError] : [] };
  }
  let out = typeof systemText === 'string' ? systemText : '';
  const applied = [];
  const errors = [];

  if (typeof rules.replaceFile === 'string' && rules.replaceFile) {
    const p = path.isAbsolute(rules.replaceFile) ? rules.replaceFile : path.join(baseDir, rules.replaceFile);
    if (fs.existsSync(p)) {
      out = fs.readFileSync(p, 'utf8');
      applied.push(`replaceFile:${path.basename(p)}`);
    } else {
      errors.push(`replaceFile not found: ${p}`);
    }
  }

  if (typeof rules.prepend === 'string' && rules.prepend) {
    out = `${rules.prepend}\n\n${out}`;
    applied.push('prepend');
  }

  if (typeof rules.append === 'string' && rules.append) {
    out = `${out}\n\n${rules.append}`;
    applied.push('append');
  }

  if (Array.isArray(rules.replace)) {
    for (const rule of rules.replace) {
      if (!rule || typeof rule.find !== 'string' || !rule.find) continue;
      const replacement = rule.with == null ? '' : String(rule.with);
      try {
        if (rule.literal) {
          const next = out.split(rule.find).join(replacement);
          if (next !== out) applied.push(`literal:${rule.find.slice(0, 40)}`);
          out = next;
        } else {
          const rawFlags = typeof rule.flags === 'string' ? rule.flags : '';
          const flags = rawFlags.includes('g') ? rawFlags : `${rawFlags}g`;
          const re = new RegExp(rule.find, flags);
          const next = out.replace(re, replacement);
          if (next !== out) applied.push(`replace:${rule.find.slice(0, 40)}`);
          out = next;
        }
      } catch (err) {
        errors.push(`invalid replace rule "${rule.find.slice(0, 40)}": ${err.message}`);
      }
    }
  }

  return { text: out, applied, errors };
}

function rewriteArrayBlocks(blocks, rules, baseDir) {
  const joined = blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n\n');
  if (!joined) return { changed: false, applied: [], errors: [], text: '' };
  const res = applyRewrite(joined, rules, baseDir);
  if (res.applied.length > 0 && res.text !== joined) {
    const nonText = blocks.filter((b) => !b || b.type !== 'text');
    return {
      changed: true,
      applied: res.applied,
      errors: res.errors,
      blocks: [{ type: 'text', text: res.text }, ...nonText],
      text: res.text,
    };
  }
  return { changed: false, applied: res.applied, errors: res.errors, text: joined };
}

/**
 * Extract system prompt text and apply rewrite rules across both OpenAI Chat Completions
 * (`messages[role=system]`) and Anthropic Messages (`top-level system`).
 */
export function extractAndRewriteBody(bodyJson, rules, baseDir = process.cwd()) {
  if (!bodyJson || typeof bodyJson !== 'object') {
    return { protocol: 'non-chat', systemText: '', applied: [], errors: [], modified: false };
  }

  const applied = [];
  const errors = [];
  const systemParts = [];
  let modified = false;
  let protocol = 'unknown';

  if (Array.isArray(bodyJson.messages)) {
    protocol = 'openai';
    let rewroteOpenAI = false;
    for (const msg of bodyJson.messages) {
      if (!msg || msg.role !== 'system') continue;
      if (typeof msg.content === 'string') {
        if (!rewroteOpenAI) {
          const r = applyRewrite(msg.content, rules, baseDir);
          errors.push(...r.errors);
          if (r.applied.length > 0 && r.text !== msg.content) {
            msg.content = r.text;
            modified = true;
          }
          applied.push(...r.applied);
          rewroteOpenAI = true;
          systemParts.push(msg.content);
        } else {
          systemParts.push(msg.content);
        }
      } else if (Array.isArray(msg.content)) {
        if (!rewroteOpenAI) {
          const r = rewriteArrayBlocks(msg.content, rules, baseDir);
          errors.push(...r.errors);
          applied.push(...r.applied);
          if (r.changed) {
            msg.content = r.blocks;
            modified = true;
          }
          systemParts.push(r.text);
          rewroteOpenAI = true;
        } else {
          systemParts.push(
            msg.content.map((b) => (typeof b?.text === 'string' ? b.text : JSON.stringify(b))).join('\n\n'),
          );
        }
      }
    }
  }

  if (bodyJson.system !== undefined) {
    protocol = protocol === 'openai' ? 'hybrid' : 'anthropic';
    if (typeof bodyJson.system === 'string') {
      const r = applyRewrite(bodyJson.system, rules, baseDir);
      errors.push(...r.errors);
      applied.push(...r.applied);
      if (r.applied.length > 0 && r.text !== bodyJson.system) {
        bodyJson.system = r.text;
        modified = true;
      }
      systemParts.push(bodyJson.system);
    } else if (Array.isArray(bodyJson.system)) {
      const r = rewriteArrayBlocks(bodyJson.system, rules, baseDir);
      errors.push(...r.errors);
      applied.push(...r.applied);
      if (r.changed) {
        bodyJson.system = r.blocks;
        modified = true;
      }
      systemParts.push(r.text);
    }
  }

  return {
    protocol,
    systemText: systemParts.filter(Boolean).join('\n\n----\n\n'),
    applied: [...new Set(applied)],
    errors: [...new Set(errors)],
    modified,
  };
}

function dumpRequestLogs(logDir, reqId, req, bodyBuf, bodyJson, rw) {
  const base = path.join(logDir, reqId);
  const meta = {
    reqId,
    url: req.url,
    method: req.method,
    protocol: rw.protocol,
    headers: redactHeaders(req.headers),
    sizeBytes: bodyBuf.length,
    rewritten: rw.applied,
    rewriteErrors: rw.errors,
  };
  fs.writeFileSync(`${base}.meta.json`, JSON.stringify(meta, null, 2), 'utf8');

  if (bodyJson && (Array.isArray(bodyJson.messages) || bodyJson.system !== undefined)) {
    if (rw.systemText) {
      fs.writeFileSync(`${base}.system.md`, redactText(rw.systemText), 'utf8');
    }
    const summary = {
      reqId,
      protocol: rw.protocol,
      model: bodyJson.model || null,
      stream: Boolean(bodyJson.stream),
      toolCount: Array.isArray(bodyJson.tools) ? bodyJson.tools.length : 0,
      thinking: bodyJson.thinking || null,
      messages: Array.isArray(bodyJson.messages)
        ? bodyJson.messages.map((m) => ({
            role: m.role,
            chars: JSON.stringify(m.content == null ? '' : m.content).length,
          }))
        : [],
      systemChars: rw.systemText.length,
      systemBytes: Buffer.byteLength(rw.systemText, 'utf8'),
      rewritten: rw.applied,
    };
    fs.writeFileSync(`${base}.summary.json`, JSON.stringify(summary, null, 2), 'utf8');
  } else if (bodyBuf.length > 0) {
    fs.writeFileSync(`${base}.body.txt`, redactText(bodyBuf.toString('utf8')), 'utf8');
  }
}

export function createProxyServer(options = {}) {
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT ?? 8899);
  const host = options.host || process.env.HOST || '127.0.0.1';
  const upstream = options.upstream || process.env.UPSTREAM || 'https://agent-gw.kimi.com/coding';
  const logDir = options.logDir || process.env.LOGDIR || path.join(process.cwd(), 'logs', 'proxy');
  const rulesFile = options.rulesFile || process.env.RULES || path.join(process.cwd(), 'recipes', 'rewrite.rules.example.json');
  const quiet = Boolean(options.quiet);

  fs.mkdirSync(logDir, { recursive: true });
  let seq = 0;
  const stats = {
    startedAt: new Date().toISOString(),
    totalRequests: 0,
    rewrittenRequests: 0,
    upstreamErrors: 0,
    recentErrors: [],
  };

  const recordError = (msg) => {
    stats.recentErrors.push({ time: new Date().toISOString(), message: redactText(msg) });
    if (stats.recentErrors.length > 20) stats.recentErrors.shift();
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      const rules = loadRules(rulesFile);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, upstream, rulesEnabled: Boolean(rules.enabled), stats }));
      return;
    }
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }

    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seq += 1;
      stats.totalRequests += 1;
      const reqId = makeReqId(seq);
      const bodyBuf = Buffer.concat(chunks);
      let bodyJson = null;

      if (bodyBuf.length && /json/i.test(req.headers['content-type'] || 'application/json')) {
        try {
          bodyJson = JSON.parse(bodyBuf.toString('utf8'));
        } catch {
          bodyJson = null;
        }
      }

      const rules = loadRules(rulesFile);
      const rw = extractAndRewriteBody(bodyJson, rules, path.dirname(rulesFile));
      for (const e of rw.errors) recordError(e);
      if (rw.modified) stats.rewrittenRequests += 1;

      const outBuf = rw.modified && bodyJson ? Buffer.from(JSON.stringify(bodyJson), 'utf8') : bodyBuf;

      if (bodyBuf.length > 0) {
        try {
          dumpRequestLogs(logDir, reqId, req, outBuf, bodyJson, rw);
          if (!quiet) {
            console.log(
              `[probe] ${reqId} proto=${rw.protocol} model=${bodyJson?.model || '-'} system=${rw.systemText.length}c rewrite=${rw.applied.join(',') || 'none'}`,
            );
          }
        } catch (err) {
          recordError(`dump fail: ${err.message}`);
        }
      }

      const cleanPath = req.url.startsWith('/') ? req.url : `/${req.url}`;
      const target = new URL(upstream.replace(/\/+$/, '') + cleanPath);
      const isHttps = target.protocol === 'https:';
      const forwardHeaders = { ...req.headers };
      delete forwardHeaders['accept-encoding'];
      forwardHeaders['content-length'] = String(outBuf.length);
      forwardHeaders.host = target.host;

      const up = (isHttps ? https : http).request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: target.pathname + target.search,
          method: req.method,
          headers: forwardHeaders,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
          if (/text\/event-stream/i.test(upRes.headers['content-type'] || '')) {
            const sseStream = fs.createWriteStream(path.join(logDir, `${reqId}.sse.txt`));
            upRes.on('data', (buf) => sseStream.write(redactText(buf.toString('utf8'))));
            upRes.on('end', () => sseStream.end());
          }
        },
      );

      up.on('error', (err) => {
        stats.upstreamErrors += 1;
        recordError(`upstream error: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
        }
        res.end(JSON.stringify({ error: { message: `probe upstream error: ${err.message}` } }));
      });
      up.end(outBuf);
    });
  });

  return {
    server,
    stats,
    logDir,
    rulesFile,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({
            host: addr.address,
            port: addr.port,
            url: `http://${addr.address}:${addr.port}`,
            upstream,
            logDir,
            rulesFile,
          });
        });
      }),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const proxy = createProxyServer();
  proxy.start().then((info) => {
    const rules = loadRules(info.rulesFile);
    console.log(`[probe] listening ${info.url} -> ${info.upstream}`);
    console.log(`[probe] health: ${info.url}/health`);
    console.log(`[probe] logs  : ${info.logDir}`);
    console.log(`[probe] rules : ${info.rulesFile} (${rules.enabled ? 'enabled' : 'disabled'})`);
  });
}
