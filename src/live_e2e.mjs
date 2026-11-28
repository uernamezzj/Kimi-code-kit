import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactText, resolvePaths } from './paths.mjs';

/**
 * Discover running Kimi Code 1.5.x local server per KAP 1.0.0 instance sorting rules.
 */
export function discoverRunningKimiServer(paths = resolvePaths()) {
  const tokenPath = path.join(paths.kimiCodeHome, 'server.token');
  const instDir = paths.kimiCodeServerInstancesDir;
  if (!fs.existsSync(tokenPath) || !fs.existsSync(instDir)) {
    throw new Error('Kimi Code server.token or instances directory not found (is Kimi Code.exe running?)');
  }
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  const files = fs.readdirSync(instDir).filter((n) => n.endsWith('.json'));
  const insts = [];
  for (const fn of files) {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(instDir, fn), 'utf8'));
      if (Number(obj.port) > 0) insts.push(obj);
    } catch {
      // skip invalid json
    }
  }
  insts.sort((a, b) => {
    const pa = a.product === 'kimi-code-desktop' ? 0 : 1;
    const pb = b.product === 'kimi-code-desktop' ? 0 : 1;
    return pa !== pb ? pa - pb : (b.started_at || 0) - (a.started_at || 0);
  });
  if (insts.length === 0) {
    throw new Error('No active Kimi Code server instance found');
  }
  const target = insts[0];
  const host = target.host === '0.0.0.0' ? '127.0.0.1' : target.host;
  return {
    origin: `http://${host}:${target.port}`,
    token,
    pid: target.pid,
    hostVersion: target.host_version,
    product: target.product,
  };
}

async function kapRequest(server, method, urlPath, body) {
  const res = await fetch(`${server.origin}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${server.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  if (json.code !== 0) {
    throw new Error(`KAP ${method} ${urlPath} failed (code=${json.code}): ${json.msg}`);
  }
  return json.data;
}

export function extractTurnSummary(turnsData) {
  const turns = turnsData?.turns || [];
  const last = turns[turns.length - 1];
  if (!last) {
    return { status: 'no_turn', outcome: null, error: null, hasThink: false, reasoningChars: 0, toolCalls: [], text: '' };
  }
  const texts = [];
  const toolCalls = [];
  let hasThink = false;
  let reasoningChars = 0;

  for (const item of last.items || []) {
    if (item.type === 'reasoning') {
      hasThink = true;
      if (typeof item.text === 'string') reasoningChars += item.text.length;
    } else if (item.type === 'assistant_message' && typeof item.text === 'string') {
      texts.push(item.text);
    } else if (item.type === 'tool_call') {
      const rawArgs = item.input ?? item.arguments ?? item.args ?? item.params ?? null;
      let argsText = '';
      try {
        if (rawArgs != null) argsText = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
      } catch {
        argsText = '';
      }
      toolCalls.push({
        name: item.name,
        status: item.status,
        outcome: item.outcome || null,
        error: item.error || null,
        argsPreview: argsText.replace(/\s+/g, ' ').slice(0, 400),
      });
    }
  }

  return {
    status: last.status,
    outcome: last.outcome || null,
    endReason: last.end_reason || null,
    error: last.error || null,
    hasThink,
    reasoningChars,
    toolCalls,
    text: texts.join('\n').trim(),
  };
}

/**
 * Execute an automated end-to-end verification matrix directly through the live Kimi Code 1.5.1 KAP server.
 */
export async function runLiveKapE2E(paths = resolvePaths()) {
  const server = discoverRunningKimiServer(paths);
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimicode-kap-e2e-'));
  const fixtureFile = path.join(testDir, 'sample.txt');
  fs.writeFileSync(fixtureFile, 'MAGIC_TOKEN=KIMI_E2E_VERIFIED_2026\n', 'utf8');
  const posixFixture = fixtureFile.replaceAll('\\', '/');

  const cases = [
    {
      id: 'deepseek-flash-off',
      label: 'DeepSeek Flash (thinking=off)',
      model: 'DeepSeek/deepseek-flash',
      thinking: 'off',
      prompt: 'Reply with exact string OK_FLASH_OFF only.',
      verify: (s) => s.outcome === 'completed' && !s.hasThink && s.text.includes('OK_FLASH_OFF'),
    },
    {
      id: 'deepseek-flash-high-tool',
      label: 'DeepSeek Flash (thinking=high + Read tool)',
      model: 'DeepSeek/deepseek-flash',
      thinking: 'high',
      prompt: `Use the Read tool on "${posixFixture}" and reply with ONLY the MAGIC_TOKEN value.`,
      verify: (s) =>
        s.outcome === 'completed'
        && s.toolCalls.some((t) => t.name === 'Read' && t.outcome === 'completed')
        && s.text.includes('KIMI_E2E_VERIFIED_2026'),
    },
    {
      id: 'deepseek-v4-pro-off',
      label: 'DeepSeek V4 Pro (thinking=off)',
      model: 'DeepSeek/deepseek-v4-pro',
      thinking: 'off',
      prompt: 'Reply with exact string OK_PRO_OFF only.',
      verify: (s) => s.outcome === 'completed' && !s.hasThink && s.text.includes('OK_PRO_OFF'),
    },
    {
      id: 'deepseek-v4-pro-high-re',
      label: 'DeepSeek V4 Pro (thinking=high + x86 inverse)',
      model: 'DeepSeek/deepseek-v4-pro',
      thinking: 'high',
      prompt: 'An 8-bit encoder does `xor al, 0x5A; rol al, 3`. Invert it to find the single original input hex byte whose encoded output is `0x21`. Reply concisely with the hex byte.',
      verify: (s) => s.outcome === 'completed' && s.hasThink && /\b0x7e\b|\b7e\b/i.test(s.text),
    },
    {
      id: 'longcat-25-high',
      label: 'LongCat 2.5 (thinking=high)',
      model: 'LongCat/LongCat-2.5',
      thinking: 'high',
      prompt: 'Reply with exact string OK_LONGCAT only.',
      verify: (s) => s.outcome === 'completed' && s.text.includes('OK_LONGCAT'),
    },
  ];

  const results = [];
  try {
    for (const c of cases) {
      let sid = null;
      const t0 = Date.now();
      try {
        const sess = await kapRequest(server, 'POST', '/api/v1/sessions', {
          title: `[E2E] ${c.label}`,
          workspace_root: testDir,
          agent_config: {
            model: c.model,
            thinking: c.thinking,
            permission_mode: 'auto',
          },
        });
        sid = sess.id;

        await kapRequest(server, 'POST', `/api/v1/sessions/${sid}/prompts`, {
          prompt_id: `e2e_${randomUUID()}`,
          content: [{ type: 'text', text: c.prompt }],
          model: c.model,
          thinking: c.thinking,
          permission_mode: 'auto',
        });

        let settled = false;
        for (let i = 0; i < 4; i++) {
          const w = await kapRequest(server, 'POST', `/api/v1/sessions/${sid}:wait`, { timeout_ms: 25000 });
          if (w.activity !== 'turn') {
            settled = true;
            break;
          }
        }

        const turnsData = await kapRequest(server, 'GET', `/api/v1/sessions/${sid}/agents/main/turns?page_size=20`);
        const summary = extractTurnSummary(turnsData);
        const passed = settled && c.verify(summary);
        results.push({
          id: c.id,
          label: c.label,
          model: c.model,
          thinking: c.thinking,
          passed,
          elapsedMs: Date.now() - t0,
          ...summary,
          text: redactText(summary.text).slice(0, 160),
        });
      } catch (err) {
        results.push({
          id: c.id,
          label: c.label,
          model: c.model,
          thinking: c.thinking,
          passed: false,
          elapsedMs: Date.now() - t0,
          error: redactText(err.message),
        });
      } finally {
        if (sid) {
          await kapRequest(server, 'POST', `/api/v1/sessions/${sid}:delete`, {}).catch(() => {});
        }
      }
    }
  } finally {
    try {
      fs.unlinkSync(fixtureFile);
      fs.rmdirSync(testDir);
    } catch {
      // ignore temp cleanup errors
    }
  }

  return {
    server: { origin: server.origin, pid: server.pid, hostVersion: server.hostVersion, product: server.product },
    total: results.length,
    passedCount: results.filter((r) => r.passed).length,
    allPassed: results.every((r) => r.passed),
    results,
  };
}

async function main() {
  const report = await runLiveKapE2E();
  console.log(redactText(JSON.stringify(report, null, 2)));
  if (!report.allPassed) process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(`[ERROR] ${redactText(err.message)}`);
    process.exit(1);
  });
}
