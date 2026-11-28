# Kimi Desktop / Kimi Code 扩展架构与优化落地说明

> 基准审计对象：`%LOCALAPPDATA%\Programs\kimi-desktop`（Kimi Desktop `3.1.6`，Electron `41.7.2`，`daimon-bundle 0.5.49`）  
> 原始调研基线：[KIMI_PROMPT_AUDIT_ORIGINAL.md](KIMI_PROMPT_AUDIT_ORIGINAL.md)  
> 适用范围：合规的工程效率扩展、工作区指令挂载、提示词可控定制、观测探针与自动化回归验证。

---

## 一、对原审计方案的 5 项源码级修正与优化

在迁移原 `KIMI_PROMPT_AUDIT.md` 并对本机 `app.asar/out/main/index.js`、`@moonshot-ai/agent-core/dist/index.mjs`、`@moonshot-ai/kosong/dist/kimi-*.mjs` 进行源码核验后，发现原原型方案存在 5 处实质缺陷，本工程已全部重构解决：

### 1. `start_probe.bat` 注入 `KIMI_CODE_BASE_URL` 实际无效 → 改为两级 `NODE_OPTIONS` Fuse 透传拦截
- **原问题**：`main/index.js` 中 `resolveWorkGatewayBaseUrl()` 硬编码返回 `DEFAULT_WORK_GATEWAY_BASE_URL`（`https://agent-gw.kimi.com/coding/v1`），仅顶部常量读取 `process.env["KIMI_CODE_BASE_URL"]`；且启动 `daimon` 时调用 `buildBaseDaimonEnv(provider)` 构造白名单环境变量，外部注入的代理变量不会直接改变主进程写入 `config.json` / `config.toml` 的线上地址。
- **实测依据**：`Kimi.exe` 的 Electron fuse（偏移 `185724048`）实测开启了 `EnableNodeOptionsEnvironmentVariable = 1`。
- **新方案**（[probe_preload.cjs](../src/probe_preload.cjs) + [fetch_redirect_hook.cjs](../src/fetch_redirect_hook.cjs)）：
  1. 启动 `Kimi.exe` 时设置 `KIMI_PROBE_URL=http://127.0.0.1:8899` 与 `NODE_OPTIONS=--require <probe_preload.cjs>`；
  2. `probe_preload.cjs` 仅在 Electron 主进程 `child_process.spawn` 拉起 `daimon` 内核（参数命中 `runner/cli.js` 或 `daimon-bundle`）时，向该子进程透传 `NODE_OPTIONS=--require <fetch_redirect_hook.cjs>` 与 `KIMI_PROBE_URL`；
  3. `fetch_redirect_hook.cjs` 在 `daimon` 进程内包装 `globalThis.fetch`，仅将 `https://agent-gw.kimi.com/coding` 前缀重定向到本地代理 `KIMI_PROBE_URL`，保留完整请求路径（`/v1/chat/completions`、`/v1/messages` 等）、请求头与消息体，完全不碰磁盘配置。

### 2. 原 `proxy.js` 密钥明文落盘 & 缺 Anthropic 协议支持 → 全面脱敏 + 双协议支持 + 运维端点
- **原问题**：
  - 将完整 `req.headers`（含 `Authorization: Bearer sk-kimi-...`）明文写入 `.meta.json`；
  - 仅改写 OpenAI `messages[role=system]`，遗漏 `daimon-kimi-messages`（Anthropic Messages API）顶层 `system` 字段（字符串或 `[{type:"text",text}]` 数组）；
  - 请求日志与 SSE 响应日志二次调用 `ts()` 导致文件名时间戳错位；
  - 非法正则会使代理进程崩溃，缺少 `/health` 与 `/stats`。
- **新方案**（[proxy.mjs](../src/proxy.mjs) + [paths.mjs](../src/paths.mjs)）：
  - `redactHeaders()` / `redactText()` 对敏感请求头与 `sk-kimi-...`、`eyJ...` 三段式 JWT 自动打码；
  - 同时改写 OpenAI `messages[role=system]`（含 string 与数组内容）与 Anthropic 顶层 `system`（string 与 text 块数组）；
  - 单次请求生成统一 `reqId`，请求与 `.sse.txt` 严格同号配对；
  - 内置 `GET /health`、`GET /stats` 及正则语法容错（记录错误到 `appliedErrors` 而不中断转发）。

### 3. 原 `md_patch.js` 硬编码计数 & 污染源目录 → 动态读 `bundle.json` + 外部出厂锁 + 幂等配方
- **原问题**：
  - 硬编码 `EXPECT_CHUNKS=15`、`EXPECT_STABLE=75`，一旦 Kimi 升级就会误报；
  - 直接在 `_common/` 目录内写入 `.kimi-bak`，污染原目录；
  - 缺少防脏出厂锁、缺少 `{{DAIMON_*}}` 占位符守护、缺少声明式幂等配方与 `--dry-run`。
- **新方案**（[bundle_verify.mjs](../src/bundle_verify.mjs) + [md_patch.mjs](../src/md_patch.mjs)）：
  - `verifyBundleIntegrity()` 动态读取 `bundle.json` 的 `dependencyBundling.chunkCount` 与 `stableEntryCount`，并校验 `CRITICAL_BUNDLE_FILES`（实际精确为 **15 项**，而非原审计误写的 26 项）与 stamp 一致性；
  - 首次备份在 `<projectRoot>/backups/factory-original/` 生成带 SHA-256 的 `_manifest.json`（若 `_common/*.md` 已包含 `<!-- kimicode-ext:` 标记则拒绝创建脏出厂基线）；后续备份生成 `snapshot-<ts>`；
  - `apply <recipe.json>` 支持 `--dry-run`（零写盘）、标记块原地替换（连续两次运行字节 100% 幂等）、`{{DAIMON_*}}` 占位符完整性守护，以及 `restore` 逐文件 SHA-256 校验。

### 4. 原审计遗漏的零侵入官方扩展面（`AGENTS.md` + `SKILL.md`）
- 经核验 `@moonshot-ai/agent-core/dist/index.mjs`，Kimi Code 内核启动及每工作区会按序加载：
  1. `<brandHome 或 ~/.kimi-code>/AGENTS.md`（桌面端 `brandHome` 即 `daimon-share/daimon/runtime/kimi-code/home/AGENTS.md`）
  2. `~/.agents/AGENTS.md`（或 `agents.md`）
  3. 工作区根目录到当前目录逐级 `.kimi-code/AGENTS.md` 与 `AGENTS.md` / `agents.md`
- 同时 `main/index.js` 将 `KIMI_SKILLS_ROOT` 指向 `daimon-share/daimon/skills/`。
- 新增 [agents_ext.mjs](../src/agents_ext.mjs)，支持无损增量注入/摘除 `AGENTS.md`、校验自定义 `SKILL.md` frontmatter，以及导出官方 `System Prompt Override` 可编辑基线。

### 5. 新增 `--latest` 会话互校、章节 Diff 与只读全栈体检 `doctor.mjs`
- [wire.mjs](../src/wire.mjs) 新增 `--latest` 自动锁定最新会话、`hash` 逐轮校验 `config.update` SHA-256 与 `llm.request.systemPromptHash`，以及 `diff` 按 Markdown 章节比对系统提示词差异。
- [doctor.mjs](../src/doctor.mjs) 提供纯只读一站式体检：进程状态与 PID、9 项 Electron fuse、Bundle 15 项关键路径 + 动态计数 + stamp、`_common/*.md` 篡改与占位符状态、`AGENTS.md` / `skills` / `config.toml` 摘要、以及进程启动时间 vs `.md` mtime 时序对比。

---

## 二、四层递进扩展方案对照表

| 层级 | 载体 / 位置 | 作用范围 | 重启要求 | 升级存活 | 推荐场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1 官方规则与技能** | `AGENTS.md`（全局/工作区）+ `daimon-share/daimon/skills/<name>/SKILL.md` | 所有或指定工作区的新会话 | 新会话生效 | **升级不丢** | 团队规范、输出语言、项目约定、专用工作流（最推荐优先使用） |
| **L2 官方 Override 开关** | `Work Settings → System Prompt Override`（RPC `prompts.systemPromptOverride.set`） | 新建会话整段替换默认组合提示词 | **即时生效** | **升级不丢** | 配合 `agents_ext.mjs export-override` 导出 46K 基线做全量替换 |
| **L3 `_common/*.md` 配方** | `daimon-bundle/app/daimon/dist/src/core/runtime/system-prompt/prompts/_common/*.md` | 全局默认组合层真源（14 文件） | 重启客户端 + 新会话 | stamp 变化时重解包；升级后可 `apply` 重放 | 需要精细微调默认系统行为规范且不希望手贴整段 Override |
| **L4 本地网关探针** | `proxy.mjs` + `probe_preload.cjs` + `fetch_redirect_hook.cjs` | 拦截 `agent-gw.kimi.com/coding` 流量 | 需以探针方式启动 | 零磁盘侵入 | 抓取真实 `messages[0]` / `tools` / SSE、实验性规则实时改写 |

---

## 三、本机 `kimi-desktop 3.1.6` 与独立版 `Kimi Code v1.3.3` 差异对比

对照历史压缩包 `<历史参考压缩包>.zip` 中的独立版 `Kimi Code v1.3.3`（`<旧版自定义安装目录>\Kimi Code`）：

1. **包结构差异**：
   - 独立版 `Kimi Code v1.3.3` 核心代码位于 `resources/app.asar`，其 `@moonshot-ai/agent-core` 早期权限策略中存在 `dangerous-command-ask`（总计 13 条策略）。
   - 本机 `kimi-desktop 3.1.6` 采用 `app.asar`（UI 壳 + main）+ `daimon-bundle`（Node `v24.15.0` 运行的 Agent 内核）分离架构；`daimon-bundle` 内 `@moonshot-ai/agent-core` 的 `createPermissionDecisionPolicies()` 已演化为 **19 条策略**（未包含 `dangerous-command-ask` 策略名）。
2. **本机权限链实态**：
   - `daimon-share/daimon/config.json` 中 `agents.defaults.approvalMode = "yolo"`。
   - `daimon-share/daimon/runtime/kimi-code/config.toml` 中存在两条 `[[permission.rules]]`：第一条对非白名单 Bash 命令设 `decision = "ask"`，第二条 `pattern = "*"` 设 `decision = "allow"`。
   - 依据 `createPermissionDecisionPolicies` 的顺序：
     - `UserConfiguredDenyPermissionPolicy`（#5）→ `AutoModeApprovePermissionPolicy`（#6）→ `SessionApprovalHistoryPermissionPolicy`（#7）→ **`UserConfiguredAskPermissionPolicy`（#8）** → `UserConfiguredAllowPermissionPolicy`（#9）→ ... → **`YoloModeApprovePermissionPolicy`（#15）** → ... → `FallbackAskPermissionPolicy`（#19）。
   - 若工具调用命中 `UserConfiguredAskPermissionPolicy`（#8），它排在 `YoloModeApprovePermissionPolicy`（#15）之前；若未命中 #8，则在 `yolo` 模式下最终由 #15 放行。
3. **本工具链定位**：
   - 本套件**不修改** `app.asar`、**不绕过**模型安全对齐，仅面向**合规的提示词工程扩展、官方文档化定制槽位、链路可观测性与自动化测试**。

---

## 四、风险与回滚清单

1. **零侵入测试与诊断**：`doctor.mjs`、`wire.mjs`、`md_patch.mjs list/verify/status/diff` 均为严格只读，对本机正在运行的 Kimi Desktop 零副作用。
2. **`_common/*.md` 改动风险**：
   - **禁止**在 `_common/` 目录内新增、删除或重命名文件（虽然当前校验主要检查 `CRITICAL_BUNDLE_FILES` 15 项与 `dist/_internal` / `dist/src` 计数，但保持文件清单干净是最稳妥原则）。
   - **禁止**删改 `{{DAIMON_SKILL_PATH_EXAMPLE}}`、`{{DAIMON_PYTHON_RUNTIME_PATH}}`、`{{DAIMON_PLUGIN_PATH_EXAMPLE}}` 占位符，`md_patch.mjs` 已内置强拦截。
   - **一键回滚**：`node src/md_patch.mjs restore` 从 `backups/factory-original/` 还原并逐文件核对 SHA-256。
3. **`AGENTS.md` 改动风险**：
   - `apply-agents` / `remove-agents` 只操作 `<!-- kimicode-ext:<id>:begin/end -->` 标记区，不破坏用户原有内容。
4. **客户端升级**：
   - 客户端更新会导致 `daimon-bundle.tar.gz.stamp` 变化并重解压覆盖 `_common/*.md`；升级前先保留 `backups/`，升级后确认 `md_patch.mjs verify` 通过再重新 `backup`（如出厂版本已更新）并 `apply` 配方。
