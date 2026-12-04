<div align="center">

<img src="logo.jpg" alt="BetterHeyboxChat Logo" width="240">

# BetterHeyboxChat

**[黑盒语音](https://chat.xiaoheihe.cn/) Windows 客户端增强插件框架**

[![CI](https://github.com/BetterSomething/BetterHeyboxChat/actions/workflows/ci.yml/badge.svg)](https://github.com/BetterSomething/BetterHeyboxChat/actions/workflows/ci.yml)
[![Release installer](https://github.com/BetterSomething/BetterHeyboxChat/actions/workflows/release.yml/badge.svg)](https://github.com/BetterSomething/BetterHeyboxChat/actions/workflows/release.yml)
[![Dev installer](https://github.com/BetterSomething/BetterHeyboxChat/actions/workflows/dev.yml/badge.svg)](https://github.com/BetterSomething/BetterHeyboxChat/actions/workflows/dev.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

支持黑盒语音 **1.56.0 及以上** | 用户交流群：`1085416242`

<br>

<img src="docs/images/hero-overview.webp" alt="BetterHeyboxChat 总览" width="100%">

</div>

---

## ✨ 特性概览

- **宽版本兼容**：支持黑盒语音 **1.56.0 及以上**（不设上限）；支持官方热更新，若被覆盖重新运行一次安装器即可恢复
- **社区插件支持**：内置**插件市场**，支持从 [官方插件仓库](https://github.com/BetterSomething/BetterHeyboxChat-plugins) 一键安装插件，或本地导入 zip / 文件夹
- **无感状态恢复**：安装时若黑盒语音正在运行，因安装 / 重装 / 自更新触发客户端自动重启时，会尝试自动恢复上次所在的房间与语音频道
- **图形 & 命令行双支持**：提供 Rust 编写的独立 GUI 安装器，也支持面向开发者的 CLI 命令行补丁工具，插件市场中还有面向 Agent 的 MCP 工具

![BetterHeyboxChat 六大核心能力全景一览](docs/images/features-overview.webp)

---

## 📦 安装指南

> [!NOTE]
> - 运行安装器需要**管理员权限**。
> - 安装 / 重装 / 自更新触发客户端自动重启时，框架会尝试恢复重启前所在的房间与语音频道

### 方式一：GUI 一键图形安装器（推荐）

#### 普通用户

| 版本通道 | 下载地址 | 文件名格式 | 说明 |
| --- | --- | --- | --- |
| **正式版** | [Releases](https://github.com/BetterSomething/BetterHeyboxChat/releases/) | `bhchat-installer-x.x.x.exe` | 稳定版本，日常使用推荐 |
| **开发版** | [dev Pre-release](https://github.com/BetterSomething/BetterHeyboxChat/releases/tag/dev) | `bhchat-installer-<短SHA>.exe` | 享受最新功能，但可能有神秘 bug 和特性 |

下载对应 `.exe` 后直接双击运行，按界面提示一键完成安装或更新。

#### 开发者本地运行

```bash
cd installer
cargo build
.\target\debug\bhchat-installer.exe
```

> [!TIP]
> Debug 构建会直接读取仓库里的 `runtime/` 目录，修改插件或运行时代码后无需重新编译安装器

---

### 方式二：CLI 命令行（开发者）

```bash
# 安装依赖并构建运行时与 CLI
pnpm install
pnpm build

# 检测客户端与当前状态
pnpm bhchat detect
pnpm bhchat status

# 安装 / 重装 / 卸载
pnpm bhchat install --yes
pnpm bhchat reinstall --yes   # 已安装过、仅需更新运行时（先卸再装）
pnpm bhchat uninstall --yes
```

若黑盒语音未安装在默认路径，可手动指定安装根目录：

```bash
pnpm bhchat install --path "<黑盒语音安装根目录>" --yes
```

运行测试与校验：

```bash
pnpm test
```

> CI 会自动执行 TypeScript 编译、`pnpm test` 以及 `cargo test` / `cargo build`。

---

<details>
<summary>🚀 维护者发版说明</summary>

- **正式版**：推送版本标签 `git tag vx.x.x && git push origin vx.x.x`，或在 GitHub Actions 中手动触发 **Release installer** 并填写版本号（Release 说明会自动汇总上一正式版以来的所有变更）。
- **开发版**：推送提交至 `main` 分支后，CI 会自动构建并覆盖更新 [dev Pre-release](https://github.com/BetterSomething/BetterHeyboxChat/releases/tag/dev)。

</details>

---

## 🛠️ 插件开发

运行时源文件位于 `runtime/`，执行 `pnpm build` 会自动复制一份到 `packages/loader/runtime/`。

文档、框架代码与插件均按最低支持版本 **1.56.0 及以上** 编写，详细兼容规范见 [版本兼容](docs/09-plugin-dev.md#版本兼容)。

| 文档 / 仓库 | 说明 |
| --- | --- |
| [插件开发指南](docs/09-plugin-dev.md) | 环境前提、从零编写最小插件与常见开发套路 |
| [BHChat API 参考](docs/08-plugin-api.md) | 运行时暴露的全局 API、样式类与面板注册接口 |
| [系统架构说明](docs/04-architecture.md) | 入口补丁、运行时注入与插件加载流程 |
| [AI 插件开发 Skill](bhc-plugin-dev-skill/SKILL.md) | 给 Claude / Codex / Cursor 等 Agent 用的插件开发规范与 API 速查 |
| [官方插件仓库](https://github.com/BetterSomething/BetterHeyboxChat-plugins) | 官方及社区插件货架与投稿指南（内含通用 [MCP 调试 Skill](https://github.com/BetterSomething/BetterHeyboxChat-plugins/blob/main/heybox-dev-mcp/SKILL.md)） |

---

## 📁 目录结构

```text
BetterHeyboxChat/
├── bhc-plugin-dev-skill/  # AI Agent 插件开发 Skill
├── installer/             # Rust 图形化安装器 (bhchat-installer)
├── packages/loader/       # TypeScript 命令行补丁器 (bhchat)
├── runtime/               # 注入客户端的运行时与内置插件市场
├── docs/                  # 对外开发文档、架构说明与展示图片
│   └── images/            # README 概览宣传图
└── scripts/               # 构建、版本解析与测试脚本
```

---

## 🙏 鸣谢

- 各大 Agent

---

## 📄 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源。
