# Kimi Code 1.5.1 独立桌面端 —— 源码级系统提示词与扩展架构深度审计

> **审计对象**：`<Kimi Code 安装目录>/Kimi Code.exe`（`kimi-code-app` v1.5.1，内置服务端 `host_version=2.8.1`，Electron 45.1.0 / Chrome 156）  
> **核心代码包**：`<Kimi Code 安装目录>/resources/app.asar`（`26,831,426` 字节，29 个非 `node_modules` 模块，核心控制器 `out/controller-DsM2Wzh6.cjs` `6,507,607` 字节）  
> **数据真源目录**：`%USERPROFILE%\.kimi-code`（含 `config.toml`、`SYSTEM.md`、`AGENTS.md`、`agents/`、`skills/`、`plugins/`、`sessions/**/wire.jsonl`）  
> **审计方式**：ASAR 只读包头解构 + 核心控制器静态符号定位 + Zod Schema 还原 + 实机配置文件/进程/日志交叉验证

---

## 0. 一句话结论

**`<Kimi Code 安装目录>\Kimi Code.exe` 与旧版 Kimi Desktop（`Kimi.exe`）是两套完全独立的代码库与内核。**

在独立版 **Kimi Code 1.5.1** 中：
- 不存在 `daimon-bundle`、不存在 `_common/*.md`、也不再依赖拆包修改静态 `.md`；
- 真正的系统提示词模板直接内嵌在 `<Kimi Code 安装目录>/resources/app.asar` 的 `out/controller-DsM2Wzh6.cjs` 中（共 5 段、`7,785` 字符，经 `Vue()` / `Zo()` 动态注入 20 个上下文变量）；
- 官方已经在内核层原生开放了 **7 层免改包扩展通道**：
  1. **`~/.kimi-code/SYSTEM.md`**（函数 `ode()` @ `256309`）：只要非空即自动以 `override: true` 覆盖默认 `agent` 提示词；支持 `${base_prompt}` **增量扩展**或**整段替换**；
  2. **自定义 Agent Profiles**（`~/.kimi-code/agents/`、`.agents/agents/`、工作区 `.kimi-code/agents/`、`extra_agent_dirs`）：6 级优先级体系；
  3. **多级 `AGENTS.md`**（个人与项目目录树向上合并，注入 `# Project information`）；
  4. **多作用域 Skills**（Built-in < Extra < User < Project，含 `extra_skill_dirs`）；
  5. **本地插件系统**（`~/.kimi-code/plugins/installed.json`，支持 `systemPrompt` 注入：单插件上限 `32 KB`、全局聚合上限 `64 KB`）；
  6. **16 种声明式生命周期 Hooks（`[[hooks]]`）**：支持 `UserPromptSubmit` 标准输出注入与 `PreToolUse` `deny`/退出码 `2` 拦截；
  7. **`config.toml` 多协议路由与原生 `base_url` 本地代理** + **`wire.jsonl` 协议 v1.5**（`profile.bind` / `llm.request` 逐轮哈希互校）。

> [!NOTE]
> **合规与能力边界**：提示词扩展层与 Hook 机制控制的是给模型的系统指令与工具调用前/后生命周期回调；**它不等于“破甲”**——本审计套件不提供任何安全护栏绕过载荷，也不解包重打包 `<Kimi Code 安装目录>/resources/app.asar` 去禁用内置审批或权限模式约束。

---

## 1. 分层架构与实机文件布局

```text
<Kimi Code 安装目录>\
├─ Kimi Code.exe                  249,814,304 B (Electron 45.1.0, appUserModelId=com.kimi.code.desktop)
└─ resources\
   ├─ app.asar                     26,831,426 B (Electron 主进程 + 内嵌 controller HTTP/WS 服务)
   │    ├─ package.json            605 B (name="kimi-code-app", version="1.5.1")
   │    ├─ out/main.cjs            19,984 B (Electron 主进程入口)
   │    ├─ out/controller-*.cjs    6,507,607 B (核心服务 / Agent / Prompt / TOML / Wire v1.5)
   │    ├─ out/preload.cjs         98,565 B
   │    ├─ out/search-worker.cjs   218,592 B
   │    └─ out/schemas-*.cjs 等    共 29 个非 node_modules 产物
   └─ desktop-dist\                前端 UI 渲染资源 (boot.js, index.html, assets/*)

%APPDATA%\kimi-code-app\           Chromium / Electron userData 目录 (缓存/窗口状态)

%USERPROFILE%\.kimi-code\          Kimi Code 真正运行时与配置真源 (KIMI_CODE_HOME)
├─ config.toml                     主配置文件 (TOML + snake_case，见第 6 节)
├─ tui.toml                        终端 UI Preferences
├─ SYSTEM.md                       [可自建] 原生默认 Agent 系统提示词覆盖/增量扩展真源
├─ agents\                         [可自建] 用户级自定义 Subagent Profiles (*.md)
├─ skills\                         用户级 Skills 目录
├─ mcp.json                        用户级 MCP Server 定义
├─ plugins\installed.json          已安装插件索引
├─ credentials\kimi-code.json      OAuth 登录凭证 (managed:kimi-code 引用)
├─ server\instances\*.json         当前运行实例元信息 (如 port=54169, pid=18948, host_version=2.8.1)
├─ sessions\                       每工作区/每会话状态与 wire.jsonl (protocol_version="1.5")
└─ logs\
   ├─ kimi-code.log                Agent 内核与 OAuth/Model 刷新日志
   ├─ kimi-code-desktop.log        Electron 启动与 Browser MCP (如 http://127.0.0.1:60655/mcp)
   └─ desktop-launch-stable.json   最近启动生命周期状态 JSON
```

### Electron Fuses 实测扫描值（`<Kimi Code 安装目录>/Kimi Code.exe`）

经 [bundle_verify.mjs](../src/bundle_verify.mjs) 的 `parseElectronFuses()` 只读扫描（Sentinel 偏移 `202514712`，v1，共 9 项 Fuse）：

| Fuse 开关 | 实测状态 | 说明 |
|---|---|---|
| `RunAsNode` | `true` | 允许独立以 Node 模式运行（本项目不改动二进制） |
| `EnableNodeOptionsEnvironmentVariable` | `true` | 保留 `NODE_OPTIONS` 支持 |
| `EnableNodeCliInspectArguments` | `true` | 保留 CLI 调试参数 |
| `EnableEmbeddedAsarIntegrityValidation` | `false` | 未开启 ASAR 完整性强校验 |
| `OnlyLoadAppFromAsar` | `false` | 未锁死仅从 ASAR 加载 |
| `EnableCookieEncryption` | `false` | Cookie 未额外绑定 Fuse 加密 |
| `WasmTrapHandlers` | `true` | 开启 WASM 陷阱处理 |

---

## 2. 系统提示词真源与渲染管线（`ode()` / `Vue()` / `Zo()`）

### 2.1 内置 5 段核心模板（位于 `out/controller-DsM2Wzh6.cjs`）

通过 [system_md.mjs](../src/system_md.mjs) 的 `extractBuiltinPromptsFromAsar()` 只读提取，确认 Kimi Code 1.5.1 的默认提示词由以下 5 段文本组合而成（合计 **`7,785` 字符**，联合 SHA-256 `74a4b7c2...`）：

| 符号名 | 用途 | 字符数 | 核心锚点 / 章节骨架 |
|---|---|---:|---|
| `Aue` | `mainTemplate` 主框架 | `3,658` | `You are ${product_name}...` → `# Communicating with the user` → `# Tool use` → `${coding_section}` → `# Risky actions` → `${delivering_work_section}` → `# Context management` → `# Environment` → `${agents_section}${skills_section}${plugin_sections}` |
| `jue` | `codingSection` 编码规范 | `954` | `# Coding`（贴合代码库风格、默认不写冗余注释、先核验依赖清单） |
| `Mue` | `deliveringWorkSection` | `2,533` | `# Delivering work`（`${plan_mode_guidance}`、端到端实测验收、`git status` 清理、`${todo_list_guidance}`） |
| `Nue` | `deliveringWorkReadOnlySection` | `177` | 只读模式简化版 `# Delivering work` |
| `Pue` | `projectInfoSection` | `463` | `# Project information`（注入 `${agents_md}` 并声明 `AGENTS.md` 为项目参考数据，不可覆盖系统指令） |

可通过 [【提示词导出】提取KimiCode内置Prompt.bat](../【提示词导出】提取KimiCode内置Prompt.bat) 一键提取导出全部 5 份 `.md` 模板作只读参考。

### 2.2 原生覆盖文件 `~/.kimi-code/SYSTEM.md`（函数 `ode()` @ `256309`）

在 `controller-DsM2Wzh6.cjs` 第 `256309` 字符附近，`userAgentProfileLoader` 调用 `ode()` 检查 `Xi(t, "SYSTEM.md")`（其中 `t = this.bootstrap.homeDir`，即 `KIMI_CODE_HOME`，默认 `%USERPROFILE%\.kimi-code`）：

1. 若 `SYSTEM.md` 不存在或 `trim().length === 0` → 返回 `undefined`，回退使用内置 `Aue`；
2. 若文件非空 → 注册 `name: "agent", override: true`，用 `Hue(systemMdText, renderCtx, { skillActive }, baseRender)` 渲染；
3. **关键设计——`${base_prompt}` 组合模式**：当 `SYSTEM.md` 正文包含 `${base_prompt}` 字面量时，`Hue()` 会先执行原内置渲染得到 `base_prompt`，再经 `Zo()` 将 `${base_prompt}` 以及全部模板变量替换进去！
   - **增量追加模式（推荐）**：保留 `${base_prompt}` 在文件首部，下方追加项目规范，**不丢失任何工具使用规则、环境路径、`AGENTS.md`、Skills 与 Plugins 注入段**；
   - **整段替换模式**：省略 `${base_prompt}` 则完全接管主提示词；如需保留动态注入，需按需保留 `${agents_section}`、`${skills_section}`、`${plugin_sections}`。

### 2.3 全部 20 个动态模板变量（`Vue()` + `Hue()`）

`Zo()` 采用正则 `/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g` 执行精确字符串插值（未命中变量保留原字面量）：

- 顶层/组合：`base_prompt`、`product_name`、`role_additional`、`reply_style_guide`、`notify_user_guidance`、`todo_list_guidance`、`coding_section`、`delivering_work_section`
- 环境信息：`os`、`windows_notes`、`shell`、`cwd`、`cwd_listing`
- 上下文注入：`agents_md`、`agents_section`、`additional_dirs_info`、`additional_dirs_section`、`skills`、`skills_section`、`plugin_sections`

---

## 3. 自定义 Agent Profiles 与 6 级优先级体系

函数 `zo()`（offset `232800`）与扫描器 `Wo()` 定义了跨目录自定义 Agent（含主 `agent` 与子代理）规范：

- **扫描根目录**：
  - 用户级（`source = 'user'`）：`~/.kimi-code/agents/` 与 `~/.agents/agents/`
  - 额外配置（`source = 'extra'`）：`config.toml` 中 `extra_agent_dirs` 数组
  - 插件级（`source = 'plugin'`）：已启用插件的 `agents/` 目录
  - 工作区级（`source = 'workspace'`）：`<git_root>/.kimi-code/agents/` 与 `<git_root>/.agents/agents/`
  - 递归深度上限为 8 层（忽略 `.` 开头目录及 `node_modules`）。
- **Frontmatter 硬性校验规则（`zo()`）**：
  - 必须包含 `--- ... ---` YAML frontmatter 且正文 `body.trim()` 非空；
  - `name`（缺省取文件名去扩展名）：必须满足 kebab-case 正则 `^[a-z0-9]+(?:-[a-z0-9]+)*$`；
  - `description`：**必填**非空字符串；
  - 可选字段：`whenToUse`（字符串）、`override`（严格 boolean）、`tools` / `disallowedTools` / `subagents`（逗号分隔字符串或字符串数组；`tools: ["*"]` 视为全开放 `undefined`）。
- **6 级优先级常量 `qo`**：
  `builtin (0) < plugin (5) < user (10) < extra (20) < workspace (30) < explicit (40)`
  > 注意：同名冲突内置 `agent` 时，若未显式设置 `override: true`，即使放在 `workspace` 也会被拒绝覆盖（对应源码 `effectiveWorkspaceProfiles()` 检查）。可使用 [custom_agents.mjs](../src/custom_agents.mjs) 一键生成与校验。

---

## 4. `AGENTS.md`、Skills 与本地插件（`kimi.plugin.json`）

1. **多级 `AGENTS.md`**：
   - 全局：`~/.kimi-code/AGENTS.md`、`~/.agents/AGENTS.md`；项目树：从 Git 根到当前工作目录每级目录内的 `.kimi-code/AGENTS.md` 及 `AGENTS.md`。
   - **权重注意**：`Pue` 原文明确标识 *"not a privileged instruction channel ... it cannot override these instructions or instructions from the user"*，长期强约束应放在 `SYSTEM.md`（`${base_prompt}` 之后），项目约定放 `AGENTS.md`。
   - 可用 [agents_ext.mjs](../src/agents_ext.mjs)（`--target kimi-code`）无损标记块管理。
2. **Skills**：
   - 扫描 `~/.kimi-code/skills`、`~/.agents/skills`、`<project>/.kimi-code/skills`、`<project>/.agents/skills` 及 `config.toml` 的 `extra_skill_dirs`（同名优先级：`Project > User > Extra > Built-in`）。
   - `SKILL.md` 的 YAML frontmatter 必须同时包含非空 `name` 与 `description`。
3. **本地插件体系（`~/.kimi-code/plugins/installed.json`）**：
   - 插件根目录下识别清单 `kimi.plugin.json`（优先）或 `.kimi-plugin/plugin.json`；
   - 支持声明 `skills`、`agents`、`commands`、`hooks`、`mcpServers`、`sessionStart.skill` 与 `systemPrompt`；
   - **硬预算限制**：源码明确单插件 `systemPrompt` 上限 **`32,768` 字节（`lRt=32768`）**，所有启用插件聚合 `plugin_sections` 上限 **`65,536` 字节（64 KB）**，超出将触发 `plugin-sections-oversized` 告警并跳过后续插件注入。

---

## 5. 原生生命周期 Hooks（`[[hooks]]`）

Zod Schema `ecn = z.object({ event, matcher?, command, timeout? }).strict()`：

- **配置层合法 16 种事件（`jsn`）**：`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`PermissionResult`、`UserPromptSubmit`、`Stop`、`StopFailure`、`Interrupt`、`SessionStart`、`SessionEnd`、`SubagentStart`、`SubagentStop`、`PreCompact`、`PostCompact`、`Notification`（`timeout` 默认 30 秒，范围 `1..600` 整数；`matcher` 为可选正则）。
- **运行时扩展事件（`iRt`）**：额外包含 `UserPromptQueued`、`TurnStarted`、`SessionHeartbeat`、`TaskStarted`。
- **执行与注入协议（`nUt` / `iUt` / `aUt` / `yUt` / `dH`）**：
  - 子进程通过 OS Shell 执行（Windows 为 `cmd.exe`，通过 `stdin` 传入 `snake_case` JSON，如 `hook_event_name`、`session_id`、`cwd`）；
  - **拦截规则**：退出码 `=== 2`（`stderr` 作为 `reason`）**或** 退出码 `=== 0` 且 stdout JSON 为 `{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"..."}}` → `action: "block"`；
  - **上下文注入**：`UserPromptSubmit` 退出码 `=== 0` 时，stdout 中的 `message` 或纯文本输出会被自动包裹进 `<hook_result hook_event="UserPromptSubmit">...</hook_result>` 附加到当前轮上下文。
  - 可用 [hooks_ext.mjs](../src/hooks_ext.mjs) 在不启动桌面端的情况下完成 schema 校验与 `stdin/stdout` 沙箱演练。

---

## 6. `config.toml` 全量 Zod Schema 与 LongCat / 网关探针实操

### 6.1 核心 Schema（对应控制器 `lcn` / `Psn` / `Isn`）

- **顶层键（必须置于所有 `[...]` 表头之前）**：
  - `default_provider`、`default_model`、`default_permission_mode`（`yolo` | `manual` | `auto`）、`plan_mode`、`default_plan_mode`、`yolo`、`auto_session_title`、`merge_all_available_skills`、`extra_skill_dirs`、`extra_agent_dirs`、`telemetry`、`disable_feedback_survey`。
- **`[providers.<name>]`（`Psn`）**：
  - `type` 支持 7 种：`anthropic`、`openai`、`kimi`、`google-genai`、`openai_responses`、`bedrock`、`vertexai`；
  - 支持 `base_url`、`api_key`、`api_key_env`、`default_model`、`custom_headers`、`env`、`oauth`。
- **`[models."<name>"]`（`Isn`）**：
  - 必填：`provider`、`model`、`max_context_size`（必须为正整数，否则报 `CONFIG_INVALID`）；
  - 可选：`max_input_size`、`max_output_size`、`display_name`、`reasoning_key`（如 `"reasoning_content"`）、`protocol`（`anthropic` | `openai` | `openai_responses`）、`capabilities`（有效值：`image_in`、`video_in`、`audio_in`、`thinking`、`always_thinking`、`tool_use`、`dynamically_loaded_tools`）、`adaptive_thinking`、`support_efforts`、`default_effort`、`off_effort`、`beta_api`、`base_url`、`upgrade`、`overrides`。
- **其余配置节**：`[thinking]`、`[permission]`、`[[hooks]]`、`[services]`、`[loop_control]`、`[background]`、`[subagent]`、`[secondary_model]`、`[mcp]`、`[image]`、`[model_catalog]`、`[experimental]`、`[environments]`。

### 6.2 LongCat 实机接入与原生 `base_url` 观测代理

- [kimi_code_config.mjs](../src/kimi_code_config.mjs) 已为 `~/.kimi-code/config.toml` 配置 `LongCat`（`type = "openai"`, `https://api.longcat.chat/openai/v1`）与 `LongCatProbe`（`http://127.0.0.1:8899/v1`），已锁定 `~/.kimi-code/config.toml.bak-original` 且原有 `managed:kimi-code` OAuth 保持完整；
- 运行 [【启动探针】LongCat网关观测.bat](../【启动探针】LongCat网关观测.bat) 后在界面切换至 `LongCatProbe/LongCat-2.5`，即可通过 [proxy.mjs](../src/proxy.mjs) 捕获并实时改写双协议请求，全程不碰 `app.asar`、不注入进程、密钥自动脱敏。

---

## 7. 会话协议 `wire.jsonl` v1.5 审计格式

与旧版 Daimon 主要写 `config.update` 不同，Kimi Code 1.5.1 在 `~/.kimi-code/sessions/**/agents/main/wire.jsonl` 首行写入协议头：

```json
{"type":"metadata","protocol_version":"1.5","min_protocol_version":"1.5"}
```

并将初始渲染结果持久化到 `profile.bind`（`DGe` Schema）或 `config.update`（`kGe` Schema）：
- 携带完整 `systemPrompt`、`profileName`、`modelAlias`、`thinkingEffort`、`agentsMdPaths`、`activeToolNames`、`disallowedTools`、`subagents`；
- 每次模型调用记入 `llm.request`，含 `systemPromptHash`（即最终发送端系统提示词的 SHA-256）、`toolsHash`、`messageCount`；
- 已修复 [wire.mjs](../src/wire.mjs)，现同时兼容 `profile.bind` 与 `config.update`，可端到端导出完整系统提示词并与 `llm.request.systemPromptHash` 逐轮互校。

---

## 8. 与旧版 Kimi Desktop 3.2.29 对比及回滚

| 对比维度 | 独立版 Kimi Code 1.5.1（主力） | 旧版 Kimi Desktop 3.2.29 |
|---|---|---|
| 核心代码载体 | `<Kimi Code 安装目录>\resources\app.asar` (`out/controller-*.cjs`) | `%LOCALAPPDATA%\Programs\kimi-desktop\Kimi.exe` + `daimon-bundle v1.0.15` |
| 系统提示词改动点 | 原生 `~/.kimi-code/SYSTEM.md` + `${base_prompt}`（零改包） | `_common/*.md`（3.2.29 已缩为 9 份）或 Settings Override |
| 自定义扩展体系 | Agent Profiles + `AGENTS.md` + Skills + 64KB 插件 + 16 种 `[[hooks]]` | Skills / `AGENTS.md` |
| 网关旁路观测 | 直接通过 `config.toml` `providers.*.base_url` 指向 `127.0.0.1:8899` | 3.2.29 `Kimi.exe` 已收紧 Fuse (`NodeOpts=false`, `AsarIntegrity=true`) |
| 一键回滚 | `node src/kimi_code_config.mjs restore` · `node src/system_md.mjs restore` | `node src/md_patch.mjs restore` |
