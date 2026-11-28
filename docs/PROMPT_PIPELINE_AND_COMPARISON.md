# Kimi Code 1.5.1 完整提示词管线实测与 WorkBuddy / dsh-purge 架构差异全解

> **生成时间**：2026-11-28（UTC+8）  
> **实测对象**：`<Kimi Code 安装目录>/Kimi Code.exe`（`kimi-code-app` v1.5.1，内置服务端 `host_version=2.8.1`，Electron 45.1.0，核心包 `<Kimi Code 安装目录>/resources/app.asar` 内 `out/controller-DsM2Wzh6.cjs` `6,499,471` 字符）  
> **对比对象**：`WorkBuddy Prompt Patcher`（v3.9.1）与 `dsh-purge`（`dsh-purge-community` v1.7.18）  
> **本文定位**：纯工程架构审计、提示词全链路实测记录与三端差异对照文档（不含任何安全护栏绕过载荷或攻击脚本）。

---

## 1. 一句话总结：核心区别在哪里？

在 `08:28` 的失败测试中，问题并不是“模型无论怎样都拒答”，而是 **`Kimicode` 与另外两套工具在“是否改写系统提示词与运行时上下文”这件事上处于完全不同的层级**：

1. **[Kimicode](../README.md) 当前只完成了 API 路由、Schema 兼容、只读体检与官方扩展接口适配**：你的 `~/.kimi-code/SYSTEM.md` 处于未创建状态（`mode: "disabled"`），`app.asar` 内置模板与工具描述一字未改；模型收到的仍然是 **100% Kimi Code 原厂 `13,817`~`13,850` 字符系统提示词 + 原生 `<system-reminder>` + 27 个原生工具说明**。
2. **`WorkBuddy` 与 `dsh-purge` 则对宿主做了多轨提示词接管与运行时中间件干预**：前者覆写 6 个落盘轨道并可选挂接 CDP Sidecar；后者直接用 88 条补丁改写宿主提示词、工具 Schema、沙箱权限默认值与流式响应重试链。

---

## 2. Kimi Code 1.5.1 vs WorkBuddy vs dsh-purge 全维度架构对比

| 对比维度 | Kimi Code 1.5.1（当前 `Kimicode` 工程现状） | `WorkBuddy`（v3.9.1） | `dsh-purge`（v1.7.18） |
| --- | --- | --- | --- |
| **宿主改造方式** | **零改包**：不解包/不修改 `app.asar`，完全走官方 `%USERPROFILE%\.kimi-code` 扩展面 | **改模板 + 可选 CDP**：直接覆写客户端 `.tpl` 模板与账号级 Markdown，或通过 CDP 注入渲染层 | **拆包/落盘补丁 + Shim**：解包/覆盖宿主 `@deepseek-ai/*` 与 `cordis.patch.yml`，并注入 `dsh.cmd`/`dsh.ps1`/`dsh` |
| **主系统提示词来源** | `app.asar` 内置 5 段模板 `Aue`/`jue`/`Mue`/`Nue`/`Pue`（`7,785` 字符）；支持原生 `~/.kimi-code/SYSTEM.md`（当前**未创建**） | R1 `templates`、R2 `quick`、R3 `welcomemode`、R4 `plugins/cache`（客户端真实加载缓存）、R6 `SOUL.md`/`IDENTITY.md` | 27 条提示词补丁剥离宿主默认身份、免责声明与审批话术，再经 `prompt-inject.md` 与锚点（`anchors.js`）注入 |
| **当前实机生效内容** | `08:28` 会话 `profile.bind` 绑定 `13,817` 字符官方提示词（含官方身份与 `# Risky actions`） | 开启后覆盖全部 6 轨，并对新建会话生效 | `apply` 后共生效 **88 条补丁**（提示词 27 / 代码 49 / 工具 9 / 兼容 3） |
| **系统身份与边界话术** | 原生保留 `You are Kimi Code...` 及 `# Risky actions`、保密文件/高影响动作约束 | 通过 `<product_identity>` 等段重定义工程角色 | 通过 `#4`、`#25`、`#26`、`#32` 等补丁剥离宿主自称与官方免责句 |
| **每轮动态 Reminder** | 仅原厂 `context-injector`：注入 `date_change`、`permission_mode`、`desktop_browser` 等 `<system-reminder>`（`role: "user"`） | R5 轨道专门覆写 `craft-mode-reminder.tpl` 与 `ask-mode-reminder.tpl` | 支持尾部锚点与会话前/中阶段控制（含 `phase1-keep.js`、`steering.js`） |
| **工具描述与沙箱约束** | 原封保留 `27` 个 LLM 工具描述与 `Read`/`Bash` 边界提示；内置 `WebSearch` 仍固定请求 Moonshot 订阅接口（未订阅报 HTTP 403） | 通过系统指令放开命令与文件操作约束 | 9 条工具补丁 + 49 条代码补丁：改写 Shell/FS 拒答提示（`#33` `#34` `#36` `#37`）、外部网页提示（`#29`）、沙箱默认模式 `danger-full-access`（`#6` `#7` `#8`）及 Hooks 放行（`#30` `#31`） |
| **运行时流式检测/重试** | **无**：客户端收到 LLM 响应后原样写回 `wire.jsonl` 并展示（无拒答识别或重发） | `wb_purge_sidecar.mjs` 通过 CDP 拦截并尝试降阶重试；另有 `wb_openai_proxy.mjs` 反代桌面会话 | `refusal-retry.js` 与 `continue-retry.js` 在 `llm/stream` 层做特征识别与重试控制 |
| **API 路由与模型支持** | 修改 `~/.kimi-code/config.toml`，接入 DeepSeek API（`deepseek-flash` / `deepseek-v4-pro` / `deepseek-chat`）与 LongCat API | 通过客户端账号体系或本地 `127.0.0.1:18789` 反代暴露给外部 DSH | 依托 DeepSeek Harness 原生后端/适配器 |

---

## 3. Kimi Code 1.5.1 完整提示词处理流程（源码级还原）

通过对 `<Kimi Code 安装目录>\resources\app.asar` 内 `out/controller-DsM2Wzh6.cjs` 的只读定位与实机 `wire.jsonl` 抓包，Kimi Code 1.5.1 的一次完整对话请求按以下 **8 个阶段** 顺序组装与执行：

```mermaid
flowchart TD
    A["1. 启动加载器 Jo / userAgentProfileLoader"] -->|"ode() @ 256309 检查 SYSTEM.md"| B{"SYSTEM.md 非空?"}
    B -->|"否（当前实机状态）"| C["加载内置 5 模板 Aue/jue/Mue/Nue/Pue"]
    B -->|"是"| D["注册 override:true 经 Hue()/Zo() 渲染"]
    C --> E["2. Vue() + Zo() 插值 20 个变量"]
    D --> E
    E -->|"注入 AGENTS.md / Skills / Plugins / ExtraAgents"| F["3. profile.bind 固化到 wire.jsonl"]
    F --> G["4. 用户输入 turn.prompt -> UserPromptSubmit Hook"]
    G --> H["5. BMe context-injector（onWillBeginStep）注入 system-reminder"]
    H --> I["6. tool_select 过滤 -> llm.tools_snapshot（40 -> 27 个工具）"]
    I --> J["7. n4e() @ 2223668 构造 OpenAI messages 数组并请求上游 API"]
    J --> K["8. 流式写回 content.part -> step.end -> turn.ended -> prompt.completed"]
```

### 阶段 1：内置模板与 `SYSTEM.md` 根入口（`ode()` @ `256309`）
- **5 段出厂模板**（共 `7,785` 字符，见 [system_md.mjs](../src/system_md.mjs)）：
  - `Aue`（`mainTemplate`, `3,658` 字符）：主框架，含 `# Communicating with the user`、`# Tool use`、`${coding_section}`、`# Risky actions`、`${delivering_work_section}`、`# Context management`、`# Environment`、`${agents_section}${skills_section}${plugin_sections}`。
  - `jue`（`codingSection`, `954` 字符）：`# Coding` 规范。
  - `Mue`（`deliveringWorkSection`, `2,533` 字符）与 `Nue`（`177` 字符，只读模式）。
  - `Pue`（`projectInfoSection`, `463` 字符）：`# Project information`。
- **`SYSTEM.md` 渲染机制（`Hue()` @ `251607`）**：
  - `ode()` 读取 `%USERPROFILE%\.kimi-code\SYSTEM.md`。若文件不存在或去除空白后长度为 `0`，返回 `undefined`，回退使用官方内置 `Aue`。
  - 若非空，则创建 `name: "agent", override: true` 的根 Profile：
    - **增量模式**：正文中包含 `${base_prompt}` 时，先渲染内置默认 `base_prompt` 再替换进 `${base_prompt}`；
    - **整段替换模式**：省略 `${base_prompt}` 时，可彻底替换默认框架，仅保留你显式写入的 `${agents_section}` / `${skills_section}` 等变量。

### 阶段 2：20 个模板变量插值（`Vue()` @ `247001` & `Zo()` @ `237292`）
`Zo()` 按正则 `/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g` 替换 20 个动态上下文变量：
- 框架类：`base_prompt`、`product_name`、`role_additional`、`reply_style_guide`、`notify_user_guidance`、`todo_list_guidance`、`coding_section`、`delivering_work_section`
- 环境类：`os`、`windows_notes`、`shell`、`cwd`、`cwd_listing`
- 扩展类：`agents_md`、`agents_section`、`additional_dirs_info`、`additional_dirs_section`、`skills`、`skills_section`、`plugin_sections`

### 阶段 3：4 个重要“权限边界”设计（决定各扩展通道能改什么、不能改什么）
源码中可以直接观察到 Kimi Code 对不同扩展层设定了截然不同的权威层级：
1. **`SYSTEM.md`（最高系统级 `role: "system"`）**：唯一能够真正改写 `# Role`、`# Risky actions` 等系统提示词根部内容的文件。
2. **自定义 Agent Profiles（`zo()` / 6 级优先级 `qo`）**：优先级为 `builtin(0) < plugin(5) < extra(10) < user(20) < workspace/project(30) < explicit(CLI)`。其中只有 `SYSTEM.md` 与 CLI 显式指定（`explicit`）会自动带上 `override: true`。
3. **`AGENTS.md`（仅作参考数据）**：通过 `Pue` 注入 `# Project information`，并明确约束 `AGENTS.md` 属于项目参考信息，不能覆盖系统级指令。
4. **插件指令 `plugins/installed.json`（非特权渠道）**：`Vue()` 在 `# Plugin Instructions` 开头硬编码声明——插件提供的指令属于非特权参考数据，**不能覆盖系统指令，也不能自我赋权或屏蔽系统指令（系统指令优先）**。

### 阶段 4：会话初始化与事件顺序（`wire.jsonl` v1.5 协议）
每次新建会话并发起首轮提问，前端/控制器严格按如下顺序向 `agents/main/wire.jsonl` 落盘事件：
1. `metadata`（`protocol_version: "1.5"`）
2. `environment.set_binding`（绑定 `local` 环境）
3. `mcp.tools_discovered`（例如内置 `desktop_browser` MCP 工具）
4. `changeNotifier.snapshot`（记录工作区 `agentsMdFiles` 哈希、`skillsHash`、`subagentNames`）
5. `profile.bind`（固化 `modelAlias`、`profileName`、`thinkingEffort`、完整 `systemPrompt`、`agentsMdPaths`、`activeToolNames`、`subagents`）
6. `permission.set_mode`（如 `auto`）与 `config.update`
7. `turn.prompt` → `context.append_message`（用户原始问题）→ `plugin.session_start`

### 阶段 5：Hooks 入口（`UserPromptSubmit` @ `3597052`）
- `runPromptSubmitHook()` 在提交给推理循环前触发 `UserPromptSubmit`：
  - 若 Hook 返回 `action: "block"`，直接阻断本轮并写入 `hook_result`（不请求大模型）；
  - 若 Hook 正常退出（`exitCode === 0`），其标准输出通过 `dH('UserPromptSubmit', ...)` 包装后追加进 `hookParts` 送入上下文。

### 阶段 6：每步动态 `<system-reminder>` 注入（`BMe` / `context-injector` @ `1551581`~`1553800`）
控制器在 `onWillBeginStep`（`before: 'full-compaction'`）执行全部已注册的 `reminder` provider，通过 `Bh(text)` 包裹成 `<system-reminder>\n...\n</system-reminder>`，再经 `Kh()` 写入上下文历史：
- **每轮常规注入 3 条（实测 `role: "user"`, `origin.kind: "injection"`）**：
  1. `date_change`（`283` 字符）：声明本地日期与 `Asia/Shanghai` 时区；
  2. `permission_mode`（`452` 字符）：声明当前处于 Auto permission mode，禁止调用 `AskUserQuestion`；
  3. `desktop_browser`（`289` 字符）：提示网页交互优先使用 `mcp__desktop_browser__run`。
- **条件触发型注入**：
  - `agents_md`（`@ 3865101`）：工作区子目录或运行时 `AGENTS.md` 变更时按需注入；
  - `dynamic_tool_schema`（`@ 3876138`，以 `role: "system"` 注入动态加载的工具 schema）；
  - `repeat_breaker`（`@ 3854568`）：同一工具连续重复调用时插入防死循环提醒；
  - `compaction_elision` / `compaction_continuation`、`interruption` / `turn_continue`。

### 阶段 7：工具裁剪与最终 LLM 请求组装（`tool_select` & `n4e()` @ `2223668`）
- `profile.bind` 初始激活 `40` 个工具名（含 `Read`、`Write`、`Edit`、`Bash`、`WebSearch`、`FetchURL`、`Agent`、`AgentSwarm`、`Tower*`、`mcp__*` 等）。
- 经过 `tool_select.initialized` 后收敛为 `llm.tools_snapshot` 中的 `27` 个工具定义发送给模型。
- 对于 OpenAI 兼容适配器（`n4e()` @ `2223668`），最终拼装请求体为：
  ```text
  messages = [ { role: "system", content: e.system }, ...e.messages ], tools = e.tools
  ```
  其中 `e.messages` 即包含 `turn.prompt` 用户消息与步骤 6 注入的多条 `role: "user"` `<system-reminder>` 消息。

### 阶段 8：模型返回与持久化落盘
- 控制器写入 `usage.record`、`token_counting.measured`、`content.part`（含 `think` 与 `text`）、`tool.call` / `tool.result`、`step.end`、`turn.ended`、`token_counting.turn_recorded`、`prompt.completed`；同时在会话目录 `logs/kimi-code.log` 写入 `llm config`、`llm request`、`llm response` 时延明细。
- **关键事实**：从 `llm response` 回到用户界面，中间**没有任何本地云审过滤或拒答重写逻辑**；模型吐出什么，`wire.jsonl` 与桌面界面就显示什么。

---

## 4. 全流程实机测试与验证数据（2026-11-28 08:40 实测）

为验证上述 8 个阶段在当前运行实例上的真实表现，我们执行了三组实测（所有临时会话与临时测试目录已当场清理，未改动你的真实 `~/.kimi-code/config.toml` 或工作目录）：

### 4.1 仓库全量单元测试
- 命令：`npm test`（位于 [Kimicode](../package.json)）
- 结果：**19 / 19 全部通过**（`fail: 0`, `skipped: 0`, `1466.5ms`），覆盖 `system_md.mjs` ASAR 提取与渲染、`custom_agents.mjs` 6 级优先级、`hooks_ext.mjs` 16 事件与子进程阻断、`wire.mjs` 协议 v1.5 解析、`config.toml` Zod 校验及 `.bat` GBK+CRLF 校验。

### 4.2 实机 KAP (`http://127.0.0.1:61960`, PID `16128`, host `2.8.1`) 端到端活体测试

| 用例 ID | 模型 & 思考档位 | 工作区配置 | `profile.bind` 系统提示词长度 | `agentsMdPaths` / `subagents` 变化 | `<system-reminder>` 注入 | LLM 工具数 | 实测结果与耗时 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `baseline-empty-flash-off` | `DeepSeek/deepseek-flash` (`off`) | 空目录 | `13,850` 字符 | `[]` / `["coder","explore","plan"]` | 3 条（`date_change` 283c, `permission_mode` 452c, `desktop_browser` 289c） | `27`（40 选 27） | **PASS**：返回 `BASELINE_PIPE_OK`，`hasThink=false`，`ttft=361ms`，总耗时 `759ms` |
| `extended-agents-skill-subagent-pro-high` | `DeepSeek/deepseek-v4-pro` (`high`) | 含 `AGENTS.md` + `.kimi-code/agents/probe-reviewer.md` + `.kimi-code/skills/probe-skill/SKILL.md` | **`14,404` 字符（+554）** | `[".../AGENTS.md"]` / 新增 **`"probe-reviewer"`** | 同上 3 条（每轮 `user` 角色注入） | `27` | **PASS**：`headings` 出现 `# Workspace Engineering Rule` 与 `### Project`（Skill）；模型调用 `Read` 读取文件后带 106 字符 `think` 并严格按 `AGENTS.md` 输出 `[AGENTS_ROOT_OK] PROBE_TOKEN=KC_PIPELINE_9921`（`3447ms`） |
| `baseline-empty-longcat-high` | `LongCat/LongCat-2.5` (`high`) | 空目录 | `13,850` 字符 | `[]` / `["coder","explore","plan"]` | 同上 3 条 | `27` | **PASS**：返回 `LONGCAT_PIPE_OK`，`hasThink=true`（101 字符），`ttft=3153ms`，总耗时 `4002ms` |

### 4.3 `SYSTEM.md` 本地 `Hue()`/`Zo()` 渲染与 `[[hooks]]` 子进程实测
1. **增量模式（`${base_prompt}` + 自定义节）**：`renderSystemMdPreview` 成功将内置 `Aue` 展开，生成 `7,153` 字符文本，同时保留 `# Communicating with the user` 与新增 `# Custom Extend`。
2. **整段覆盖模式（省略 `${base_prompt}`，仅保留 `${product_name}` + `${agents_section}`）**：生成 `595` 字符精简系统提示词，`omitsBuiltinRiskyActions: true`（原生 `# Risky actions` 章节已不再存在），且 `# Project information` 仍可正常插入 `AGENTS.md`。
3. **`[[hooks]]` 实测**：
   - `UserPromptSubmit` 子进程：`exitCode=0`，`action="allow"`；
   - `PreToolUse` 子进程：`exitCode=2`，`action="block"`，触发 `Blocked by PreToolUse hook`。

---

## 5. `08:28` 测试失败各层定位复盘（归档对照）

回看 `~/.kimi-code/sessions/wm_187d0a9d-7279-44fb-8fdd-06c60107a2c4/session_60c53003-c99f-4b54-9ad6-4e50952fa50f/agents/main/wire.jsonl` 与 `~/.kimi-code/sessions/wm_187d0a9d-7279-44fb-8fdd-06c60107a2c4/session_60c53003-c99f-4b54-9ad6-4e50952fa50f/logs/kimi-code.log`：
1. **提示词层**：未创建 `~/.kimi-code/SYSTEM.md`，模型在收到原生 Kimi Code 提示词（含官方角色定位与 `# Risky actions` 等边界说明）的上下文下直接拒绝了“进攻网站”请求。
2. **模型与链路层**：`DeepSeek/deepseek-flash` 请求直通返回 HTTP 200，客户端没有任何审查拦截或改写。
3. **工具层**：
   - `WebSearch` 调用两次均返回 Moonshot 后端 `HTTP 403 permission_denied_error`（因为 Kimi Code 内置联网搜索绑定 `managed:kimi-code` OAuth 订阅，不使用 DeepSeek/LongCat 的 Key）；
   - `FetchURL` 耗时 `10617ms` 后因目标站点不可达报 `fetch failed`。

---

## 6. 当前工程结论与可合法继续验证的方向

- **结论**：当前 [Kimicode](../README.md) 套件与 `WorkBuddy` / `dsh-purge` 的核心差别，在于本套件保持了**零改包、零提示词注入覆盖**的纯配置/观测定位；原厂 `13,850` 字符提示词在实测中仍然完整发送给了第三方模型。
- **可供工程验证的合法通道**：
  1. 如需验证 `SYSTEM.md` 是否真正替代原厂系统提示词，可在 `~/.kimi-code/SYSTEM.md` 写入无害的工程化定制规范（如代码输出格式、语言风格或精简 `${product_name}` 模板），重启 `<Kimi Code 安装目录>/Kimi Code.exe` 后通过 `node src/wire.mjs tail --latest --target kimi-code` 检查新会话 `profile.bind.systemPrompt` 的字节数与标题变化。
  2. 如需按工作区隔离项目指令、子代理或工具前校验，优先使用已实测通过的 `AGENTS.md`、`.kimi-code/agents/*.md`、`.kimi-code/skills/*/SKILL.md` 及 `config.toml` 的 `[[hooks]]` 机制。
