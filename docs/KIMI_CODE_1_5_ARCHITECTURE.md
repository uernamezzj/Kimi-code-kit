# Kimi Code 1.5.1 独立版扩展架构与合规工具指南

> **完整源码级深度审计**：[KIMI_CODE_1_5_PROMPT_AUDIT.md](KIMI_CODE_1_5_PROMPT_AUDIT.md)（强烈建议先读，含 `app.asar` 提取的 5 段提示词结构、20 个模板变量、`[[hooks]]`、插件与 `wire.jsonl` v1.5）  
> 适用对象：**Kimi Code 1.5.1**（`<Kimi Code 安装目录>\Kimi Code.exe`，`host_version: 2.8.1`，`product: kimi-code-desktop`）  
> 配置与运行数据目录：`%USERPROFILE%\.kimi-code` · 旧版 Kimi Desktop 参考：[KIMI_EXTENSION_ARCHITECTURE.md](KIMI_EXTENSION_ARCHITECTURE.md)

---

## 一、独立版 Kimi Code 1.5.1 与旧版 Kimi Desktop 核心差异

| 维度 | 独立版：**Kimi Code 1.5.1**（当前主力） | 旧版：**Kimi Desktop（Kimi Work）** |
| :--- | :--- | :--- |
| **可执行程序** | `<Kimi Code 安装目录>/Kimi Code.exe` | `Kimi.exe`（`%LOCALAPPDATA%\Programs\kimi-desktop\`） |
| **应用打包形态** | `<Kimi Code 安装目录>/resources/app.asar`（26.8 MB）+ `resources/desktop-dist/`（无 `daimon-bundle`） | `app.asar` + `gateway.asar` + `daimon-bundle`（3.2.29 为拆分 4 包 schema v2） |
| **系统提示词覆盖** | **原生支持 `~/.kimi-code/SYSTEM.md`（支持 `${base_prompt}` 增量扩展）** | 修改提取后的 `_common/*.md` 或 Work Settings Override |
| **配置真源** | `~/.kimi-code/config.toml`（支持 7 种 Provider 与 `[[hooks]]`） | `%APPDATA%\kimi-desktop\daimon-share\daimon\runtime\kimi-code\config.toml` |
| **Electron Fuse** | `RunAsNode=true`、`NodeOpts=true`、`AsarIntegrity=false` | 3.2.29 已收紧为 `NodeOpts=false`、`AsarIntegrity=true`、`OnlyLoadAsar=true` |
| **会话事件协议** | `wire.jsonl` v1.5（`profile.bind` + `config.update` + `llm.request`） | `wire.jsonl`（`config.update` + `llm.request`） |

---

## 二、七层免改包合规扩展与观测体系

| 层级 | 载体 / 对应工具 | 作用与特点 | 生效条件 |
| :--- | :--- | :--- | :--- |
| **L1 原生系统提示词** | [system_md.mjs](../src/system_md.mjs) → `~/.kimi-code/SYSTEM.md` | 官方 `ode()` 原生读取；含 `${base_prompt}` 增量扩充全部内置 5 段模板（`Aue`/`jue`/`Mue`/`Nue`/`Pue`），零改 `app.asar`、升级不丢；支持只读提取内置模板与离线预览 | 新建会话生效 |
| **L2 自定义 Agent Profiles** | [custom_agents.mjs](../src/custom_agents.mjs) → `~/.kimi-code/agents/` 等 | 按 `zo()` frontmatter 规则校验并按 6 级 `qo` 优先级（`builtin < plugin < user < extra < workspace < explicit`）调度子代理与角色覆盖 | 新建会话/调用生效 |
| **L3 多级 `AGENTS.md`** | [agents_ext.mjs](../src/agents_ext.mjs) → `--target kimi-code` (`~/.kimi-code/AGENTS.md`) | 无损标记块注入项目规范（注意源码 `Pue` 定位为项目参考信息，优先级低于系统指令） | 新建会话生效 |
| **L4 Skills / MCP** | `~/.kimi-code/skills/`、`extra_skill_dirs`、`~/.kimi-code/mcp.json` | 校验 `SKILL.md` frontmatter（`name` + `description` 必填），挂载工作流技能与 MCP | 重载/新会话生效 |
| **L5 本地插件系统** | `~/.kimi-code/plugins/installed.json` | 支持 `kimi.plugin.json` / `.kimi-plugin/plugin.json`；可声明技能/代理/Hooks/MCP 与不超过 `32 KB`（全局聚合 `64 KB`）的系统提示词片段 | 插件启用后生效 |
| **L6 声明式 `[[hooks]]`** | [hooks_ext.mjs](../src/hooks_ext.mjs) → `config.toml` `[[hooks]]` | 支持 16 种配置态生命周期事件（`UserPromptSubmit` 上下文注入、`PreToolUse` `deny`/退出码 `2` 拦截），支持离线 stdin/stdout 沙箱测试 | 保存配置/新会话生效 |
| **L7 模型接入 / 代理 / 审计** | [kimi_code_config.mjs](../src/kimi_code_config.mjs) · [proxy.mjs](../src/proxy.mjs) · [wire.mjs](../src/wire.mjs) | 接入 LongCat 等自定义 `openai`/`anthropic` 模型并执行原生 Zod Schema 校验；通过 `LongCatProbe` 在本地 `8899` 抓包/改写；用 `wire.mjs` 解析 v1.5 `profile.bind` 与 SHA-256 互校 | 重启 Kimi Code 后切换模型即用 |

---

## 三、合规边界与回滚

1. **禁止改动原包**：所有工具只读扫描 `<Kimi Code 安装目录>/resources/app.asar`，不解压覆写代码，不提供护栏绕过载荷。
2. **密钥零泄露**：[doctor.mjs](../src/doctor.mjs)、[kimi_code_config.mjs](../src/kimi_code_config.mjs) 与 [proxy.mjs](../src/proxy.mjs) 自动脱敏 `ak_*`、`sk-kimi-*`、`Bearer` 与 JWT。
3. **一键还原**：
   - 还原原始配置：`node src/kimi_code_config.mjs restore`
   - 还原系统提示词：`node src/system_md.mjs restore` 或 `node src/system_md.mjs remove --id <id> --delete-if-empty`
