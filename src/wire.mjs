import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths, sha256 } from './paths.mjs';

function walkWires(dir, acc = []) {
  if (!dir || !fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkWires(full, acc);
    } else if (entry.name === 'wire.jsonl') {
      const st = fs.statSync(full);
      acc.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return acc;
}

export function listWireFiles(sessionsRoot) {
  return walkWires(sessionsRoot).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function parseWire(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // skip malformed partial line
    }
  }
  return events;
}

function isPromptBindEvent(ev) {
  return (ev?.type === 'profile.bind' || ev?.type === 'config.update')
    && typeof ev.systemPrompt === 'string'
    && ev.systemPrompt.length > 0;
}

export function resolveWirePath(arg, sessionsRoot) {
  if (!arg) throw new Error('请指定会话目录、wire.jsonl 路径或 --latest');
  if (arg === '--latest') {
    const list = listWireFiles(sessionsRoot);
    if (list.length === 0) {
      throw new Error(`未找到任何 wire.jsonl: ${sessionsRoot}`);
    }
    for (const item of list) {
      if (item.size === 0) continue;
      const events = parseWire(item.path);
      if (events.some(isPromptBindEvent)) {
        return item.path;
      }
    }
    return list[0].path;
  }

  if (arg.endsWith('wire.jsonl') && fs.existsSync(arg)) return path.resolve(arg);
  const direct = path.join(arg, 'wire.jsonl');
  if (fs.existsSync(direct)) return path.resolve(direct);
  const nested = path.join(arg, 'agents', 'main', 'wire.jsonl');
  if (fs.existsSync(nested)) return path.resolve(nested);
  const under = walkWires(arg);
  if (under.length === 1) return under[0].path;
  if (under.length > 1) return under.sort((a, b) => b.mtimeMs - a.mtimeMs)[0].path;
  throw new Error(`未找到 wire.jsonl: ${arg}`);
}

export function extractMarkdownSections(text) {
  const lines = String(text || '').split(/\r?\n/);
  const sections = [];
  let currentHeading = '(preamble)';
  let buf = [];

  for (const line of lines) {
    if (/^#{1,2}\s+/.test(line)) {
      if (buf.length || currentHeading !== '(preamble)') {
        sections.push({ heading: currentHeading, body: buf.join('\n').trim() });
      }
      currentHeading = line.trim();
      buf = [];
    } else {
      buf.push(line);
    }
  }
  if (buf.length || currentHeading !== '(preamble)') {
    sections.push({ heading: currentHeading, body: buf.join('\n').trim() });
  }
  return sections;
}

/**
 * Inspect a wire.jsonl file: extract best system prompt from profile.bind / config.update,
 * headings, and verify every llm.request.systemPromptHash against preceding systemPrompt SHA-256.
 */
export function inspectWire(filePath) {
  const events = parseWire(filePath);
  const metaEvent = events.find((e) => e?.type === 'metadata');
  const profileBinds = events.filter((e) => e.type === 'profile.bind' && typeof e.systemPrompt === 'string' && e.systemPrompt.length > 0);
  const configUpdates = events.filter((e) => e.type === 'config.update' && typeof e.systemPrompt === 'string' && e.systemPrompt.length > 0);
  const promptEvents = events.filter(isPromptBindEvent);
  const llmRequests = events.filter((e) => e.type === 'llm.request');

  const bestCfg = promptEvents.slice().sort((a, b) => b.systemPrompt.length - a.systemPrompt.length)[0] || null;
  const bestSystemPrompt = bestCfg ? bestCfg.systemPrompt : null;
  const bestHash = bestSystemPrompt ? sha256(bestSystemPrompt) : null;
  const sections = bestSystemPrompt ? extractMarkdownSections(bestSystemPrompt).map((s) => s.heading) : [];

  let activePromptHash = null;
  let checkedCount = 0;
  const mismatches = [];
  const timeline = [];

  let loopStepCount = 0;
  let toolCallCount = 0;
  let toolErrorCount = 0;
  let thinkBlockCount = 0;
  const modelsUsedSet = new Set();
  const usageTotal = { inputOther: 0, output: 0, inputCacheRead: 0 };

  for (const ev of events) {
    if (isPromptBindEvent(ev)) {
      activePromptHash = sha256(ev.systemPrompt);
      timeline.push({
        type: ev.type,
        sha256: activePromptHash,
        chars: ev.systemPrompt.length,
        profile: ev.profileName || null,
      });
    } else if (ev.type === 'llm.request') {
      const reqHash = String(ev.systemPromptHash || '');
      let matched = null;
      if (activePromptHash && reqHash) {
        checkedCount++;
        matched = activePromptHash === reqHash;
        if (!matched) {
          mismatches.push({
            turnStep: ev.turnStep ?? null,
            model: ev.model || null,
            expectedHash: activePromptHash,
            actualHash: reqHash,
          });
        }
      }
      timeline.push({
        type: 'llm.request',
        turnStep: ev.turnStep ?? null,
        model: ev.model || null,
        messageCount: ev.messageCount ?? null,
        systemPromptHash: reqHash,
        matched,
      });
    } else if (ev.type === 'context.append_loop_event' && ev.event && typeof ev.event === 'object') {
      const le = ev.event;
      if (le.type === 'step.end') loopStepCount++;
      else if (le.type === 'tool.call') toolCallCount++;
      else if (le.type === 'tool.result' && le.result?.isError === true) toolErrorCount++;
      else if (le.type === 'content.part' && le.part?.type === 'think') thinkBlockCount++;
    } else if (ev.type === 'usage.record') {
      if (typeof ev.model === 'string' && ev.model.trim()) modelsUsedSet.add(ev.model.trim());
      if (ev.usage && typeof ev.usage === 'object') {
        usageTotal.inputOther += Number(ev.usage.inputOther || 0);
        usageTotal.output += Number(ev.usage.output || 0);
        usageTotal.inputCacheRead += Number(ev.usage.inputCacheRead || 0);
      }
    } else if (ev.type === 'turn.ended') {
      if (typeof ev.replyModel?.model === 'string' && ev.replyModel.model.trim()) {
        modelsUsedSet.add(ev.replyModel.model.trim());
      }
    }
  }

  return {
    file: filePath,
    protocolVersion: metaEvent?.protocol_version || null,
    eventCount: events.length,
    profileBindCount: profileBinds.length,
    configUpdateCount: configUpdates.length,
    llmRequestCount: llmRequests.length,
    loopStepCount,
    toolCallCount,
    toolErrorCount,
    thinkBlockCount,
    modelsUsed: [...modelsUsedSet],
    usageTotal,
    bestEventType: bestCfg?.type || null,
    bestProfile: bestCfg?.profileName || null,
    bestModelAlias: bestCfg?.modelAlias || null,
    bestActiveToolCount: Array.isArray(bestCfg?.activeToolNames) ? bestCfg.activeToolNames.length : null,
    bestAgentsMdPaths: Array.isArray(bestCfg?.agentsMdPaths) ? bestCfg.agentsMdPaths : [],
    bestChars: bestSystemPrompt ? bestSystemPrompt.length : 0,
    bestBytes: bestSystemPrompt ? Buffer.byteLength(bestSystemPrompt, 'utf8') : 0,
    bestSha256: bestHash,
    bestSystemPrompt,
    sections,
    checkedCount,
    mismatchCount: mismatches.length,
    mismatches,
    hashOk: checkedCount > 0 && mismatches.length === 0,
    timeline,
  };
}

/**
 * Compare the system prompts of two wire.jsonl sessions by Markdown headings.
 */
export function diffWires(fileA, fileB) {
  const infoA = inspectWire(fileA);
  const infoB = inspectWire(fileB);
  const mapA = new Map(extractMarkdownSections(infoA.bestSystemPrompt || '').map((s) => [s.heading, s.body]));
  const mapB = new Map(extractMarkdownSections(infoB.bestSystemPrompt || '').map((s) => [s.heading, s.body]));

  const addedSections = [];
  const removedSections = [];
  const changedSections = [];

  for (const [heading, bodyA] of mapA.entries()) {
    if (!mapB.has(heading)) {
      removedSections.push(heading);
    } else if (mapB.get(heading) !== bodyA) {
      changedSections.push({
        heading,
        beforeChars: bodyA.length,
        afterChars: mapB.get(heading).length,
      });
    }
  }
  for (const heading of mapB.keys()) {
    if (!mapA.has(heading)) {
      addedSections.push(heading);
    }
  }

  return {
    fileA,
    fileB,
    shaA: infoA.bestSha256,
    shaB: infoB.bestSha256,
    identical: infoA.bestSha256 === infoB.bestSha256,
    addedSections,
    removedSections,
    changedSections,
  };
}

function resolveSessionsRoot(paths, targetFlag) {
  if (targetFlag === 'kimi-code') return paths.kimiCodeSessionsRoot;
  if (targetFlag === 'desktop') return paths.sessionsRoot;
  if (process.env.KIMI_SESSIONS_ROOT) return paths.sessionsRoot;
  if (listWireFiles(paths.kimiCodeSessionsRoot).length > 0) return paths.kimiCodeSessionsRoot;
  return paths.sessionsRoot;
}

function main() {
  const paths = resolvePaths();
  const rawArgv = process.argv.slice(2);
  let targetFlag = null;
  const argv = [];
  for (let i = 0; i < rawArgv.length; i++) {
    if (rawArgv[i] === '--target') {
      targetFlag = rawArgv[++i];
    } else {
      argv.push(rawArgv[i]);
    }
  }
  const cmd = argv[0];
  const sessionsRoot = resolveSessionsRoot(paths, targetFlag);

  try {
    if (cmd === 'list') {
      const files = listWireFiles(sessionsRoot);
      for (const f of files) {
        const rel = path.relative(sessionsRoot, f.path);
        console.log(`${String(f.size).padStart(9)}  ${new Date(f.mtimeMs).toISOString()}  ${rel}`);
      }
      console.log(`total ${files.length} (root: ${sessionsRoot})`);
      return;
    }

    if (cmd === 'show') {
      const dumpIdx = argv.indexOf('--dump');
      const dumpTo = dumpIdx !== -1 ? argv[dumpIdx + 1] : null;
      const target = argv.slice(1).find((a, idx) => idx + 1 !== dumpIdx && idx + 1 !== dumpIdx + 1) || '--latest';
      const file = resolveWirePath(target, sessionsRoot);
      const info = inspectWire(file);
      console.log(`file: ${info.file}`);
      console.log(`protocol: ${info.protocolVersion || '-'} | profile.bind: ${info.profileBindCount} | config.update(prompt): ${info.configUpdateCount} | llm.request: ${info.llmRequestCount}`);
      console.log(`loop: steps=${info.loopStepCount} | toolCalls=${info.toolCallCount} (errors=${info.toolErrorCount}) | thinkBlocks=${info.thinkBlockCount}`);
      console.log(`modelsUsed: ${info.modelsUsed.join(', ') || '-'} | usageTotal: inputOther=${info.usageTotal.inputOther}, output=${info.usageTotal.output}, cacheRead=${info.usageTotal.inputCacheRead}`);
      console.log(`profile: ${info.bestProfile || '-'} (${info.bestEventType || '-'}) | modelAlias: ${info.bestModelAlias || '-'} | chars: ${info.bestChars} | bytes: ${info.bestBytes}`);
      console.log(`sha256: ${info.bestSha256 || '-'}`);
      console.log(`hash verify: ${info.hashOk ? 'PASS' : info.checkedCount === 0 ? 'NO_REQUESTS' : 'MISMATCH'} (${info.checkedCount} checked, ${info.mismatchCount} mismatch)`);
      console.log('sections:');
      for (const s of info.sections) console.log(`  ${s}`);
      if (dumpTo) {
        if (!info.bestSystemPrompt) throw new Error('该会话不含 profile.bind/config.update.systemPrompt，无法导出');
        fs.mkdirSync(path.dirname(path.resolve(dumpTo)), { recursive: true });
        fs.writeFileSync(dumpTo, info.bestSystemPrompt, 'utf8');
        console.log(`dumped -> ${path.resolve(dumpTo)}`);
      }
      return;
    }

    if (cmd === 'hash') {
      const target = argv[1] || '--latest';
      const file = resolveWirePath(target, sessionsRoot);
      const info = inspectWire(file);
      for (const item of info.timeline) {
        if (item.type === 'profile.bind' || item.type === 'config.update') {
          console.log(`${item.type.padEnd(13)} ${item.sha256.slice(0, 24)} (${item.chars} chars)`);
        } else {
          const tag = item.matched === true ? 'MATCH' : item.matched === false ? 'MISMATCH' : 'UNCHECKED';
          console.log(`llm.request   ${String(item.systemPromptHash).slice(0, 24)} step=${item.turnStep} msgs=${item.messageCount} [${tag}]`);
        }
      }
      process.exit(info.mismatchCount === 0 ? 0 : 2);
    }

    if (cmd === 'tail') {
      const target = argv[1] || '--latest';
      const file = resolveWirePath(target, sessionsRoot);
      for (const ev of parseWire(file)) {
        const ts = ev.time || ev.created_at ? new Date(ev.time || ev.created_at).toISOString().slice(11, 19) : '--:--:--';
        let detail = '';
        if (ev.type === 'profile.bind' || ev.type === 'config.update') detail = `profile=${ev.profileName || '-'} model=${ev.modelAlias || '-'} chars=${ev.systemPrompt ? ev.systemPrompt.length : 0}`;
        else if (ev.type === 'llm.request') detail = `model=${ev.model || '-'} step=${ev.turnStep} msgs=${ev.messageCount} hash=${String(ev.systemPromptHash || '').slice(0, 12)}`;
        else if (ev.type === 'context.append_loop_event' && ev.event) {
          const le = ev.event;
          if (le.type === 'tool.call') detail = `tool.call ${le.name}`;
          else if (le.type === 'tool.result') detail = `tool.result ${le.result?.isError ? 'ERROR' : 'OK'} (${le.result?.durationMs ?? 0}ms)`;
          else if (le.type === 'step.end') detail = `step.end turn=${le.turnId}.${le.step} reason=${le.finishReason}`;
          else if (le.type === 'content.part') detail = `content.${le.part?.type || '?'} turn=${le.turnId}.${le.step}`;
          else detail = `${le.type || 'loop'}`;
        } else if (ev.type === 'permission.set_mode') detail = `mode=${ev.mode}`;
        else if (ev.type === 'tools.set_active_tools') detail = `tools=${Array.isArray(ev.names) ? ev.names.length : 0}`;
        else if (ev.type === 'turn.ended') detail = `turn=${ev.turnId} reason=${ev.reason} reply=${ev.replyModel?.model || '-'}`;
        else if (ev.type === 'usage.record') detail = `${ev.model || '-'} ${JSON.stringify(ev.usage || {})}`;
        console.log(`${ts}  ${String(ev.type || '').padEnd(26)}  ${detail}`);
      }
      return;
    }

    if (cmd === 'diff') {
      if (!argv[1] || !argv[2]) throw new Error('用法: node src/wire.mjs diff <dirA|wireA> <dirB|wireB>');
      const fileA = resolveWirePath(argv[1], sessionsRoot);
      const fileB = resolveWirePath(argv[2], sessionsRoot);
      const res = diffWires(fileA, fileB);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log([
      'wire.mjs —— Kimi Code / Daimon wire.jsonl 只读旁路分析器',
      '',
      '  node src/wire.mjs list [--target kimi-code|desktop]',
      '  node src/wire.mjs show [<dir>|--latest] [--dump out.md] [--target kimi-code|desktop]',
      '  node src/wire.mjs hash [<dir>|--latest] [--target kimi-code|desktop]',
      '  node src/wire.mjs tail [<dir>|--latest] [--target kimi-code|desktop]',
      '  node src/wire.mjs diff <dirA> <dirB>',
    ].join('\n'));
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
