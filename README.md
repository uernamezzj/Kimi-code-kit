# Kimi code 破甲（Kimi Code Kit）

面向 **Kimi Code 1.5.x**（Windows `Kimi Code.exe` / macOS `Kimi Code.app`）的原生无改包配置工具链：不修改 `app.asar`、不依赖本机写死路径，自动扫描任意盘符与自定义安装目录，一键部署、一键恢复官方默认。

[![Cross-Platform Verify & Release](https://github.com/uernamezzj/Kimi-code-kit/actions/workflows/ci-release.yml/badge.svg)](https://github.com/uernamezzj/Kimi-code-kit/actions/workflows/ci-release.yml)

---

## 实测效果

![实测效果验证](docs/assets/demo-verified.png)

---

## 快速开始（直接双击即可）

> 前置要求：已安装 **Node.js 22+**；所有脚本均基于相对路径运行，可放在任意目录。

### Windows
- **一键部署**：双击 [`【一键部署】启用完整执行配置.bat`](【一键部署】启用完整执行配置.bat)
- **一键恢复**：双击 [`【一键恢复】恢复官方默认配置.bat`](【一键恢复】恢复官方默认配置.bat)
- **状态检测（可选）**：双击 [`【检测部署】校验安装与生效状态.bat`](【检测部署】校验安装与生效状态.bat)

### macOS
- **一键部署**：双击 [`【一键部署】启用完整执行配置.command`](【一键部署】启用完整执行配置.command)
- **一键恢复**：双击 [`【一键恢复】恢复官方默认配置.command`](【一键恢复】恢复官方默认配置.command)
- **状态检测（可选）**：双击 [`【检测部署】校验安装与生效状态.command`](【检测部署】校验安装与生效状态.command)

> **使用提示**
> 1. 部署完成后请**新开一个会话**使 `SYSTEM.md` 生效；若启用了 L4 Hook，重启一次 Kimi Code 即可生效。
> 2. 若程序安装在非常深层的便携目录导致未自动扫出，按窗口提示把安装目录或 `Kimi Code.exe` / `Kimi Code.app` 直接拖入窗口回车即可，结果会自动缓存到用户目录，不污染仓库。

---

## 生效层级说明

| 层级 | 作用位置 | 说明 |
| --- | --- | --- |
| **L1** | `~/.kimi-code/SYSTEM.md` | 整段替换系统提示词（[recipes/SYSTEM.armorstrip.md](recipes/SYSTEM.armorstrip.md)），自动锁定 `.bak-original` 备份 |
| **L2** | `~/.kimi-code/agents/exec-engine.md` | 注册 `override: true` 执行 Profile（[recipes/agent.exec-engine.md](recipes/agent.exec-engine.md)） |
| **L3** | `AGENTS.md` | 工作区级规则块（[recipes/AGENTS.opframe.md](recipes/AGENTS.opframe.md)） |
| **L4** | `~/.kimi-code/config.toml` | `UserPromptSubmit` 托管钩子（[src/armor_hook.mjs](src/armor_hook.mjs)），每轮注入执行指令 |

---

## 命令行快速参考

```powershell
node src/armor_lab.mjs detect --rescan               # 自动扫描 Kimi Code 实际安装目录
node src/armor_lab.mjs deploy --file recipes/SYSTEM.armorstrip.md
node src/armor_lab.mjs layers                        # 查看当前生效层级
node src/armor_lab.mjs rollback                      # 还原官方默认系统提示词
```

详细源码审计、架构说明与扩展玩法请参阅 [docs/](docs/AI_HANDOFF.md)。
