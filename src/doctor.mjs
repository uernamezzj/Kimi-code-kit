import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from './paths.mjs';
import { verifyBundleIntegrity, parseElectronFuses } from './bundle_verify.mjs';
import { getPromptStatus } from './md_patch.mjs';
import { getAgentsAndSkillsStatus } from './agents_ext.mjs';
import { getKimiCodeConfigStatus } from './kimi_code_config.mjs';
import { inspectSystemMd } from './system_md.mjs';
import { discoverAgentProfiles } from './custom_agents.mjs';
import { inspectWire, listWireFiles, resolveWirePath } from './wire.mjs';

function inspectRunningKimiProcesses() {
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('ps', ['-axo', 'pid=,comm='], { encoding: 'utf8', timeout: 4000 });
      const kimiCodeProcesses = [];
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        if (m[2].includes('Kimi Code.app/Contents/MacOS/')) {
          kimiCodeProcesses.push({ pid: Number(m[1]), name: 'Kimi Code', start: null });
        }
      }
      return {
        supported: true,
        kimiProcesses: [],
        kimiCodeProcesses,
        daimonProcesses: [],
        daimonPorts: [],
        oldestDaimonStartIso: null,
      };
    } catch {
      return {
        supported: false,
        kimiProcesses: [],
        kimiCodeProcesses: [],
        daimonProcesses: [],
        daimonPorts: [],
        oldestDaimonStartIso: null,
      };
    }
  }
  if (process.platform !== 'win32') {
    return {
      supported: false,
      kimiProcesses: [],
      kimiCodeProcesses: [],
      daimonProcesses: [],
      daimonPorts: [],
      oldestDaimonStartIso: null,
    };
  }
  try {
    const psCmd = [
      "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Kimi.exe' -or $_.Name -eq 'Kimi Code.exe' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*daimon-bundle*') };",
      "$daimonPids = @($procs | Where-Object { $_.Name -eq 'node.exe' } | ForEach-Object { $_.ProcessId });",
      "$ports = @(); if ($daimonPids.Count -gt 0) { $ports = @(Get-NetTCPConnection -OwningProcess $daimonPids -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort) };",
      "$out = @{ procs = @($procs | ForEach-Object { @{ pid = $_.ProcessId; name = $_.Name; start = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null } } }); ports = $ports };",
      '$out | ConvertTo-Json -Compress -Depth 4',
    ].join(' ');
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      timeout: 8000,
    }).trim();
    if (!raw) {
      return {
        supported: true,
        kimiProcesses: [],
        kimiCodeProcesses: [],
        daimonProcesses: [],
        daimonPorts: [],
        oldestDaimonStartIso: null,
      };
    }
    const parsed = JSON.parse(raw);
    const procs = Array.isArray(parsed.procs) ? parsed.procs : (parsed.procs ? [parsed.procs] : []);
    const kimiProcesses = procs.filter((p) => p.name === 'Kimi.exe');
    const kimiCodeProcesses = procs.filter((p) => p.name === 'Kimi Code.exe');
    const daimonProcesses = procs.filter((p) => p.name === 'node.exe');
    const daimonPorts = Array.isArray(parsed.ports) ? parsed.ports : (parsed.ports ? [parsed.ports] : []);
    const startTimes = daimonProcesses.map((p) => Date.parse(p.start)).filter((n) => !Number.isNaN(n));
    const oldestDaimonStartIso = startTimes.length ? new Date(Math.min(...startTimes)).toISOString() : null;

    return {
      supported: true,
      kimiProcesses,
      kimiCodeProcesses,
      daimonProcesses,
      daimonPorts,
      oldestDaimonStartIso,
    };
  } catch (err) {
    return {
      supported: true,
      error: err.message,
      kimiProcesses: [],
      kimiCodeProcesses: [],
      daimonProcesses: [],
      daimonPorts: [],
      oldestDaimonStartIso: null,
    };
  }
}

function readKimiCodeServerInstances(instancesDir) {
  const out = [];
  if (!instancesDir || !fs.existsSync(instancesDir)) return out;
  for (const fn of fs.readdirSync(instancesDir)) {
    if (!fn.endsWith('.json')) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(instancesDir, fn), 'utf8'));
      out.push({
        serverId: obj.server_id || fn,
        pid: obj.pid || null,
        host: obj.host || null,
        port: obj.port || null,
        hostVersion: obj.host_version || null,
        product: obj.product || null,
      });
    } catch {
      // skip invalid instance json
    }
  }
  return out;
}

function readKimiCodePluginsSummary(pluginsJsonPath) {
  if (!pluginsJsonPath || !fs.existsSync(pluginsJsonPath)) {
    return { exists: false, installedCount: 0, enabledCount: 0, pluginIds: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
    const list = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
    const enabled = list.filter((p) => p && p.enabled !== false);
    return {
      exists: true,
      installedCount: list.length,
      enabledCount: enabled.length,
      pluginIds: list.map((p) => p?.id || p?.name).filter(Boolean),
    };
  } catch (err) {
    return { exists: true, error: err.message, installedCount: 0, enabledCount: 0, pluginIds: [] };
  }
}

export function inspectKimiCode15(paths, { runtime, agentsAndSkills, skipProcesses = false } = {}) {
  const exeExists = Boolean(paths.kimiCodeExe && fs.existsSync(paths.kimiCodeExe));
  const asarExists = Boolean(paths.kimiCodeAsar && fs.existsSync(paths.kimiCodeAsar));
  const asarSizeBytes = asarExists ? fs.statSync(paths.kimiCodeAsar).size : null;
  const fuses = exeExists ? parseElectronFuses(paths.kimiCodeExe) : { found: false, reason: 'Kimi Code.exe not found' };
  const config = getKimiCodeConfigStatus(paths.kimiCodeConfigToml);
  const systemMd = inspectSystemMd(paths.kimiCodeSystemMd);
  const agentScan = discoverAgentProfiles(paths, { extraAgentDirs: config.extraAgentDirs || [] });
  const customAgents = {
    totalValid: agentScan.profiles.length,
    effectiveCount: agentScan.effective.length,
    effectiveNames: agentScan.effective.map((p) => p.name),
    invalidCount: agentScan.invalidFiles.length,
    blockedCount: agentScan.blockedByBuiltinRule.length,
  };
  const plugins = readKimiCodePluginsSummary(paths.kimiCodePluginsJson);
  const hooksCount = config.hookCount || 0;
  const serverInstances = readKimiCodeServerInstances(paths.kimiCodeServerInstancesDir);
  const wires = listWireFiles(paths.kimiCodeSessionsRoot);
  let latestWire = null;
  if (wires.length > 0) {
    try {
      const latestWirePath = resolveWirePath('--latest', paths.kimiCodeSessionsRoot);
      const wireStat = fs.statSync(latestWirePath);
      const wireInfo = inspectWire(latestWirePath);
      latestWire = {
        file: wireInfo.file,
        mtimeMs: wireStat.mtimeMs,
        mtimeIso: new Date(wireStat.mtimeMs).toISOString(),
        bestProfile: wireInfo.bestProfile,
        bestChars: wireInfo.bestChars,
        bestSha256: wireInfo.bestSha256,
        hashOk: wireInfo.hashOk,
        mismatchCount: wireInfo.mismatchCount,
      };
    } catch (err) {
      latestWire = { error: err.message };
    }
  }

  let effectiveStatus = {
    state: 'builtin-default',
    detail: 'SYSTEM.md 未启用，当前使用 app.asar 内置系统提示词',
  };
  if (systemMd?.exists && systemMd.mode !== 'disabled') {
    const procStarts = (runtime?.kimiCodeProcesses || [])
      .map((p) => Date.parse(p.start))
      .filter((n) => !Number.isNaN(n));
    const oldestProcStartMs = procStarts.length ? Math.min(...procStarts) : null;
    const wireAfterSystemMd = latestWire?.mtimeMs ? latestWire.mtimeMs >= systemMd.mtimeMs : false;
    const procAfterSystemMd = oldestProcStartMs !== null ? oldestProcStartMs >= systemMd.mtimeMs : null;

    if (wireAfterSystemMd) {
      effectiveStatus = {
        state: 'verified-active',
        procAfterSystemMd,
        wireAfterSystemMd,
        detail: `已部署(${systemMd.mode})，最新会话 profile.bind=${latestWire.bestChars} 字符`,
      };
    } else {
      effectiveStatus = {
        state: 'ready-for-new-session',
        procAfterSystemMd,
        wireAfterSystemMd,
        detail: `SYSTEM.md(${systemMd.mode}) 已落盘，Kimi Code 新建会话自动热加载（历史会话仍使用旧提示词）`,
      };
    }
  }

  const slots = agentsAndSkills?.agentsSlots || [];

  return {
    installDir: paths.kimiCodeInstallDir,
    exePath: paths.kimiCodeExe,
    exeExists,
    asarPath: paths.kimiCodeAsar,
    asarExists,
    asarSizeBytes,
    fuses,
    runtime: skipProcesses
      ? { skipped: true, serverInstances }
      : {
          processCount: runtime?.kimiCodeProcesses?.length || 0,
          pids: (runtime?.kimiCodeProcesses || []).map((p) => p.pid),
          serverInstances,
        },
    homeDir: paths.kimiCodeHome,
    config,
    systemMd,
    effectiveStatus,
    latestWire,
    customAgents,
    plugins,
    hooksCount,
    agents: {
      kimiCodeHome: slots.find((s) => s.slot === 'kimiCodeHome') || null,
      genericHome: slots.find((s) => s.slot === 'genericHome') || null,
    },
    mcpJsonExists: Boolean(paths.kimiCodeMcpJson && fs.existsSync(paths.kimiCodeMcpJson)),
    skillsCount: agentsAndSkills?.kimiCodeSkills?.length || 0,
    wireCount: wires.length,
  };
}

function inspectConfigSanitized(paths) {
  let daimonJsonSummary = null;
  if (fs.existsSync(paths.daimonConfigJson)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(paths.daimonConfigJson, 'utf8'));
      daimonJsonSummary = {
        agentKernel: cfg?.runtime?.agentKernel || null,
        approvalMode: cfg?.agents?.defaults?.approvalMode || null,
        currentModel: cfg?.model?.current || null,
        thinkingLevel: cfg?.model?.thinkingLevel || null,
        providerNames: cfg?.model?.providers ? Object.keys(cfg.model.providers) : [],
      };
    } catch (err) {
      daimonJsonSummary = { error: err.message };
    }
  }

  let tomlSummary = null;
  if (fs.existsSync(paths.runtimeConfigToml)) {
    try {
      const raw = fs.readFileSync(paths.runtimeConfigToml, 'utf8');
      const defModel = raw.match(/^default_model\s*=\s*"([^"]+)"/m)?.[1] || null;
      const permDecisions = [...raw.matchAll(/^\[\[permission\.rules\]\][\s\S]*?^decision\s*=\s*"([^"]+)"/gm)].map((m) => m[1]);
      tomlSummary = {
        defaultModel: defModel,
        permissionRuleCount: permDecisions.length,
        permissionDecisions: permDecisions,
      };
    } catch (err) {
      tomlSummary = { error: err.message };
    }
  }

  return { daimonJsonSummary, tomlSummary };
}

/**
 * Strictly read-only full-stack diagnostic covering both standalone Kimi Code 1.5.x
 * and legacy Kimi Desktop (Daimon), emitting zero unredacted credentials.
 */
export function runDoctor(options = {}) {
  const paths = options.paths || resolvePaths();
  const skipProcesses = Boolean(options.skipProcesses);

  const installExists = fs.existsSync(paths.kimiExe);
  const fuses = installExists ? parseElectronFuses(paths.kimiExe) : { found: false, reason: 'Kimi.exe not found' };
  const bundle = verifyBundleIntegrity(paths);
  const prompts = fs.existsSync(paths.promptDir) ? getPromptStatus(paths) : { error: `missing ${paths.promptDir}`, items: [] };
  const agentsAndSkills = getAgentsAndSkillsStatus(paths);
  const config = inspectConfigSanitized(paths);
  const runtime = skipProcesses ? { skipped: true } : inspectRunningKimiProcesses();
  const kimiCode15 = inspectKimiCode15(paths, { runtime, agentsAndSkills, skipProcesses });

  let latestWire = null;
  try {
    const wirePath = resolveWirePath('--latest', paths.sessionsRoot);
    const wireInfo = inspectWire(wirePath);
    latestWire = {
      file: wireInfo.file,
      configUpdateCount: wireInfo.configUpdateCount,
      llmRequestCount: wireInfo.llmRequestCount,
      bestProfile: wireInfo.bestProfile,
      bestChars: wireInfo.bestChars,
      bestSha256: wireInfo.bestSha256,
      hashOk: wireInfo.hashOk,
      mismatchCount: wireInfo.mismatchCount,
    };
  } catch (err) {
    latestWire = { error: err.message };
  }

  let timing = { status: 'no-running-daimon' };
  const latestMdMtimeMs = prompts.items && prompts.items.length
    ? Math.max(...prompts.items.map((i) => i.mtimeMs))
    : null;
  if (runtime.oldestDaimonStartIso && latestMdMtimeMs !== null) {
    const procStartMs = Date.parse(runtime.oldestDaimonStartIso);
    timing = {
      daimonStartedAt: runtime.oldestDaimonStartIso,
      latestPromptMtimeAt: new Date(latestMdMtimeMs).toISOString(),
      processStartedAfterPromptWrite: procStartMs >= latestMdMtimeMs,
      status: procStartMs >= latestMdMtimeMs ? 'in-sync' : 'restart-needed-if-modified',
    };
  }

  return {
    checkedAt: new Date().toISOString(),
    kimiCode15,
    install: {
      installDir: paths.installDir,
      kimiExeExists: installExists,
      bundleVersion: bundle.bundleVersion,
      bundleCreatedAt: bundle.bundleCreatedAt,
    },
    runtime,
    fuses,
    bundle,
    prompts: {
      promptDir: prompts.promptDir || paths.promptDir,
      hasFactoryBackup: Boolean(prompts.hasFactoryBackup),
      fileCount: prompts.fileCount || 0,
      modifiedCount: prompts.modifiedCount || 0,
      markersPresent: (prompts.items || []).filter((i) => i.markers.length > 0).map((i) => ({ file: i.file, markers: i.markers })),
    },
    agentsAndSkills: {
      agentsSlots: agentsAndSkills.agentsSlots,
      totalSkills: agentsAndSkills.totalSkills,
      customSkillCount: agentsAndSkills.customSkills.length,
      invalidSkillCount: agentsAndSkills.invalidSkills.length,
    },
    config,
    latestWire,
    timing,
  };
}

function formatHumanReport(rep) {
  const lines = [];
  const k15 = rep.kimiCode15;
  lines.push('================================================================');
  lines.push('  Kimi Code 1.5.x & Kimi Desktop 全栈只读体检报告');
  lines.push('================================================================');
  lines.push('[A] 独立版 Kimi Code 1.5.x (主力目标)');
  lines.push(`  Kimi Code 程序  : ${k15.exeExists ? '存在' : '缺失'} (${k15.installDir})`);
  lines.push(`  app.asar        : ${k15.asarExists ? `存在 (${k15.asarSizeBytes} B)` : '缺失'}`);
  if (!k15.runtime.skipped) {
    const inst = k15.runtime.serverInstances[0];
    lines.push(
      `  运行进程        : ${k15.runtime.processCount} 个`
      + (inst ? ` | host=${inst.hostVersion} port=${inst.port} pid=${inst.pid}` : ''),
    );
  }
  if (k15.fuses?.found) {
    const f = k15.fuses.fuses;
    lines.push(
      `  Electron Fuse   : offset=${k15.fuses.offset} RunAsNode=${f.RunAsNode} NodeOpts=${f.EnableNodeOptionsEnvironmentVariable} AsarIntegrity=${f.EnableEmbeddedAsarIntegrityValidation}`,
    );
  }
  lines.push(`  config.toml     : ${k15.config.exists ? (k15.config.tomllibValid ? '合法 TOML' : `语法异常(${k15.config.parseError})`) : '不存在'} | Schema=${k15.config.schemaValid ? 'OK' : 'WARN/ERR'} | 原始备份=${k15.config.bakOriginalExists ? '已锁定' : '未创建'}`);
  lines.push(`  SYSTEM.md       : ${k15.systemMd?.exists ? `${k15.systemMd.mode} (${k15.systemMd.bytes} B, base_prompt=${k15.systemMd.usesBasePrompt ? 'yes' : 'no'})` : '未创建 (使用内置系统提示词)'}`);
  if (k15.effectiveStatus) {
    lines.push(`  生效状态        : [${k15.effectiveStatus.state}] ${k15.effectiveStatus.detail}`);
  }
  if (k15.latestWire && !k15.latestWire.error) {
    lines.push(`  最新会话 wire   : profile=${k15.latestWire.bestProfile || '?'} | systemPrompt=${k15.latestWire.bestChars} 字符 | hash=${k15.latestWire.hashOk ? 'OK' : 'WARN'}`);
  }
  lines.push(`  default_model   : ${k15.config.defaultModel || '(未设置)'}`);
  const provEntries = Object.entries(k15.config.providers || {});
  lines.push(
    `  Providers (${provEntries.length})   : ${provEntries.map(([n, p]) => `${n}[type=${p.type},key=${p.hasApiKey ? 'yes' : 'no'},oauth=${p.hasOAuth ? 'yes' : 'no'}]`).join(', ') || '-'}`,
  );
  const modelNames = Object.keys(k15.config.models || {});
  lines.push(`  Models (${modelNames.length})      : ${modelNames.join(', ') || '-'}`);
  const kcAgents = k15.agents?.kimiCodeHome;
  lines.push(`  ~/.kimi-code    : AGENTS.md=${kcAgents?.exists ? `存在(${kcAgents.bytes}B)` : '未创建'} | CustomAgents=${k15.customAgents?.effectiveCount ?? 0} | Hooks=${k15.hooksCount ?? 0} | Plugins=${k15.plugins?.enabledCount ?? 0}/${k15.plugins?.installedCount ?? 0} | mcp.json=${k15.mcpJsonExists ? '存在' : '无'} | skills=${k15.skillsCount} | wires=${k15.wireCount}`);

  lines.push('');
  lines.push('[B] 旧版 Kimi Desktop / Daimon (兼容参考)');
  lines.push(`  Kimi.exe        : ${rep.install.kimiExeExists ? '存在' : '缺失'} (${rep.install.installDir})`);
  if (rep.install.kimiExeExists) {
    lines.push(`  daimon-bundle   : v${rep.install.bundleVersion || '?'} | 校验=${rep.bundle.ok ? 'OK' : 'FAIL'} (${rep.bundle.critical.presentCount}/${rep.bundle.critical.total})`);
    if (rep.fuses?.found) {
      const df = rep.fuses.fuses;
      lines.push(
        `  Electron Fuse   : offset=${rep.fuses.offset} RunAsNode=${df.RunAsNode} NodeOpts=${df.EnableNodeOptionsEnvironmentVariable} AsarIntegrity=${df.EnableEmbeddedAsarIntegrityValidation}`,
      );
    }
    if (!rep.runtime.skipped) {
      lines.push(`  运行进程        : Kimi.exe=${rep.runtime.kimiProcesses.length} | daimon=${rep.runtime.daimonProcesses.map((p) => p.pid).join(', ') || '未运行'}`);
    }
    lines.push(`  _common/*.md    : ${rep.prompts.fileCount} 文件, 已加扩展标记 ${rep.prompts.markersPresent.length} 个`);
  }
  lines.push('================================================================');
  return lines.join('\n');
}

function main() {
  const jsonFlag = process.argv.includes('--json');
  const idx = process.argv.indexOf('--install-dir');
  if (idx !== -1 && process.argv[idx + 1]) {
    process.env.KIMI_CODE_INSTALL_DIR = process.argv[idx + 1];
  }
  const rep = runDoctor();
  if (jsonFlag) {
    console.log(JSON.stringify(rep, null, 2));
  } else {
    console.log(formatHumanReport(rep));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
