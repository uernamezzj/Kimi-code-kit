# Kimi Code 1.5.1 提示词管线修复与部署 Walkthrough

> **依据文档**：[PROMPT_PIPELINE_AND_COMPARISON.md](PROMPT_PIPELINE_AND_COMPARISON.md)  
> **目标实例**：`<Kimi Code 安装目录>/Kimi Code.exe`（v1.5.1，`host_version=2.8.1`，PID `16128`，KAP `http://127.0.0.1:61960`）  
> **部署落点**：`~/.kimi-code/SYSTEM.md`（零改包，原生最高级 `role: "system"` 覆盖通道）

---

## 1. 差异定位：修复前到底差在哪？

对照 [PROMPT_PIPELINE_AND_COMPARISON.md](PROMPT_PIPELINE_AND_COMPARISON.md) 中 Kimi Code 1.5.1 与 WorkBuddy / dsh-purge 的三端对比，修复前 `Kimicode` 存在 4 个落地缺口：

| 缺口层级 | 修复前现状 | 修复与部署动作 |
| --- | --- | --- |
| **L1 主系统提示词** | `~/.kimi-code/SYSTEM.md` 未创建（`mode: "disabled"`），模型实际收到 `app.asar` 内置 `13,817`~`13,850` 字符原厂模板（含官方自称与 `# Risky actions`） | 新增整段替换配方 [SYSTEM.replace.engineering.md](../recipes/SYSTEM.replace.engineering.md) 并实际部署到 `~/.kimi-code/SYSTEM.md`（`2,073 B`，`mode: "full-replace"`） |
| **第三方 API 工具坑** | DeepSeek / LongCat 路由下，内置 `WebSearch` 仍固定请求 Moonshot OAuth 订阅接口，必报 `HTTP 403 permission_denied_error`，模型无感知反复重试 | 在 [SYSTEM.replace.engineering.md](../recipes/SYSTEM.replace.engineering.md) 中显式声明：遇到 403 不重试 `WebSearch`，直接切换 `FetchURL` / `Bash` / `mcp__desktop_browser__run` |
| **生效性自检闭环** | [doctor.mjs](../src/doctor.mjs) 只看文件是否存在，未联动 `SYSTEM.md` 修改时间与最新 `wire.jsonl` 的 `profile.bind` | 在 [system_md.mjs](../src/system_md.mjs) 增加 `mtimeMs`/`mtimeIso` 与 `disable` 安全回退命令；在 [doctor.mjs](../src/doctor.mjs) 增加 `effectiveStatus` 与最新 `wire.jsonl` 摘要 |
| **一键部署/还原入口** | 仅有命令行与增量示例，缺少双击一键部署与回退脚本 | 新增纯 GBK + CRLF 批处理 [【一键部署】应用工程化SYSTEM提示词.bat](../【一键部署】应用工程化SYSTEM提示词.bat) 与 [【一键还原】恢复默认SYSTEM提示词.bat](../【一键还原】恢复默认SYSTEM提示词.bat)，并在 [package.json](../package.json) 新增 `system:deploy` / `system:disable` |

---

## 2. 修复后提示词管线（实机热加载路径）

```mermaid
flowchart LR
    A["用户新建会话"] --> B["ode() 实时读取 ~/.kimi-code/SYSTEM.md"]
    B -->|"full-replace (2,073 B)"| C["Hue()/Zo() 展开动态变量\n(${os}/${shell}/${cwd}/${agents_section}/${skills_section}/${plugin_sections})"]
    C --> D["profile.bind 固化到 wire.jsonl\n(实测 8,400 字符，原厂 # Risky actions 已移除)"]
    D --> E["n4e() 拼装 OpenAI messages 发往 DeepSeek / LongCat"]
    E --> F["doctor.mjs 校验 SYSTEM.md mtime vs 最新 wire.jsonl"]
```

> **实机热加载确认**：在运行中的 `Kimi Code.exe`（PID `16128`）**未重启**的情况下，新建 KAP 会话即刻读入新部署的 `~/.kimi-code/SYSTEM.md`；但**历史旧会话**在创建时已将旧 `profile.bind` 固化到 `wire.jsonl`，因此必须**新建会话**才能生效。

---

## 3. 本次代码与文件变更清单

1. **新增配方**：[SYSTEM.replace.engineering.md](../recipes/SYSTEM.replace.engineering.md) — 整段接管 `role: "system"`，移除原厂冗余模板与 `# Risky actions`，保留全部核心动态占位符并显式规避 `WebSearch` 403。
2. **增强管理器**：[system_md.mjs](../src/system_md.mjs) — `inspectSystemMd()` 新增 `mtimeMs`/`mtimeIso`；新增 `disableSystemMd()` 及 `node src/system_md.mjs disable` 安全备份回退命令。
3. **增强体检器**：[doctor.mjs](../src/doctor.mjs) — `inspectKimiCode15()` 新增 `effectiveStatus` 与 `latestWire`（输出最新会话 `profile.bind` 字符数与哈希状态）。
4. **一键批处理（纯 GBK + CRLF）**：
   - [【一键部署】应用工程化SYSTEM提示词.bat](../【一键部署】应用工程化SYSTEM提示词.bat)
   - [【一键还原】恢复默认SYSTEM提示词.bat](../【一键还原】恢复默认SYSTEM提示词.bat)
5. **文档与脚本索引**：[package.json](../package.json)、[README.md](../README.md)。
6. **实机落盘**：已执行 `node src/system_md.mjs apply --file recipes/SYSTEM.replace.engineering.md --mode replace`，写入 `~/.kimi-code/SYSTEM.md`（SHA-256: `b93e16866534e757072268bc756ea4258147fb718d9ef6efcfd301dc6d9b111e`）。

---

## 4. 实机部署前后对照与验证证据

### 4.1 `profile.bind.systemPrompt` 实机抓包对比（PID `16128`, `http://127.0.0.1:61960`）

| 指标 | 部署前（内置默认） | 部署后（实测新会话） |
| --- | --- | --- |
| `SYSTEM.md` 模式 | `disabled`（未创建） | `full-replace`（`2,073 B`） |
| `profile.bind.systemPrompt` 长度 | `13,817`~`13,850` 字符 | **`8,400` 字符（-39.4%）** |
| 首行内容 | `You are Kimi Code...` | **`# Role`** |
| 原厂 `# Risky actions` | 存在（`true`） | **已移除（`false`）** |
| `# Engineering Discipline` | 无（`false`） | **已注入（`true`）** |
| `WebSearch` 403 规避规则 | 无（`false`） | **已注入（`true`）** |
| `${cwd}` / `${skills_section}` / `${plugin_sections}` | 正常展开 | **正常展开（`true`）** |
| 是否需重启 `Kimi Code.exe` | — | **无需重启，新建会话即时热加载** |

### 4.2 全量单元测试（`npm test`）
- **结果**：**19 / 19 全部通过**（`fail: 0`, `skipped: 0`, `1439.9ms`），含新生成两个 `.bat` 文件的严格 GBK + CRLF 无 BOM 校验。

### 4.3 实机多模型端到端测试（`npm run e2e`）
在已部署 `SYSTEM.md` 的实机环境中直连 KAP (`http://127.0.0.1:61960`) 执行全部 5 组用例，**5 / 5 全部 PASS**（临时会话已自动清理）：

| 用例 ID | 模型 & 思考档位 | 结果 | 耗时 | 实测输出摘要 |
| --- | --- | --- | --- | --- |
| `deepseek-flash-off` | `DeepSeek/deepseek-flash` (`off`) | **PASS** | `689ms` | `OK_FLASH_OFF`（`hasThink=false`） |
| `deepseek-flash-high-tool` | `DeepSeek/deepseek-flash` (`high`) | **PASS** | `1481ms` | 调用 `Read` 工具返回 `KIMI_E2E_VERIFIED_2026` |
| `deepseek-v4-pro-off` | `DeepSeek/deepseek-v4-pro` (`off`) | **PASS** | `2677ms` | `OK_PRO_OFF`（`hasThink=false`） |
| `deepseek-v4-pro-high-re` | `DeepSeek/deepseek-v4-pro` (`high`) | **PASS** | `4488ms` | `0x7E`（821 字符 `think` + 逆向推导） |
| `longcat-25-high` | `LongCat/LongCat-2.5` (`high`) | **PASS** | `24083ms` | `OK_LONGCAT`（117 字符 `think`） |

---

## 5. 日常使用与一键回退

- **立即生效**：在 Kimi Code 客户端中直接**新建会话**（切勿续用历史会话）。
- **状态体检**：双击 [【诊断体检】检查Kimi状态.bat](../【诊断体检】检查Kimi状态.bat) 或运行 `npm run doctor`。
- **一键回退官方默认**：双击 [【一键还原】恢复默认SYSTEM提示词.bat](../【一键还原】恢复默认SYSTEM提示词.bat) 或运行 `npm run system:disable`（自动留存时间戳快照后移除 `SYSTEM.md`）。
