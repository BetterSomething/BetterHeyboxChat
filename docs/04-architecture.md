# 架构

插件作者先看 [08-plugin-api.md](./08-plugin-api.md) 和 [09-plugin-dev.md](./09-plugin-dev.md)。官方 preload 的细表在本机 `internal-docs/`（不入库）。

## 目标架构

```mermaid
flowchart TB
    subgraph installer [安装器]
        GUI[Rust GUI bhchat-installer]
        CLI[Node CLI pnpm bhchat]
    end

    subgraph patch [客户端补丁]
        P[preload/index.js → preload-bridge]
        H[webapp/index.html → webpack-hook + loader]
        M[index.js → main-bridge]
    end

    subgraph runtime [渲染进程运行时]
        W[webpack-hook.js]
        R[runtime.js / window.BHChat]
        L[loader.js 按启用表加载插件]
    end

    subgraph plugins [插件]
        B[marketplace 内置]
        X[货架 / 用户插件]
    end

    GUI --> patch
    CLI --> patch
    P --> R
    H --> W
    W --> R
    L --> plugins
    R --> plugins
```

## 组件职责

### 1. Loader / 安装器

- 检测安装路径与版本（注册表 / `%LOCALAPPDATA%\Qingfeng\HeyboxChat` / Program Files）
- Patch：
  - `source/preload/index.js` — 末尾 `require` `betterheyboxchat/preload-bridge.js`
  - `webapp/index.html` — 先注入 `webpack-hook.js`，再注入 `loader.js`
  - `index.js` — 文件头 `require('./betterheyboxchat/main-bridge.js')`（只挂 app 事件，不替换 `BrowserWindow`）
- 将仓库 `runtime/` 复制到客户端 `betterheyboxchat/`
- 卸载时从 `.backup/` 还原。`index.html` 的备份若引用的本地脚本或样式已经不在磁盘上，而当前页面引用的文件还在，则保留当前页面并去掉注入，不回滚到旧入口
- GUI 在操作前后可关闭 / 重启 `HeyboxChat.exe`

源文件只改仓库根目录 `runtime/`。`pnpm build` 复制到 `packages/loader/runtime/`。Debug 安装器直接读 `installer/../runtime/`。

### 2. 插件运行时（Renderer）

| 文件 | 职责 |
| --- | --- |
| `webpack-hook.js` | hook `webpackChunkheybox_chat.push`；注入设置侧栏与三页签外壳（已安装插件 / 插件市场 / 常规与更新）、全局待重启横幅与子面板面包屑；官方 `force_update` 弹窗补回「取消」 |
| `runtime.js` | 稳定 `window.BHChat`（Vue/Vuex、事件、存储、启停、`getPendingRestartDetails`、自更新 `update`、补丁完整性 `patch`、性能面 `perf`、插件管理 `plugins` / `refreshUserPlugins`、重启） |
| `loader.js` | 读 `bhchat.plugins.enabled`，跳过禁用插件，再 `_ready()` |
| `lib/storage.js` | `electronAPI` 优先，回退 `localStorage` |
| `lib/session-restore.js` | 持续快照并挂 `BHChat.session`；installer 安装 / 重装 / 自更新或 `BHChat.restart()` 打标记后，启动时走官方 `$jump` 恢复页面和语音 |
| `lib/onboard.js` | 6 步持久化挖空聚光灯新手教程 |
| `lib/perf-policy.js` | 读 `{dataRoot}/perf-tune.json`；启动前加磁盘缓存上限；`EmptyWorkingSet` 只对主进程和渲染进程 |
| `main-bridge.js` | F12 / Ctrl+Shift+I；禁止 Proxy 替换 `BrowserWindow` |
| `preload-bridge.js` | DevTools 开关；**禁止**改 `ELECTRON_ENV` |

官方模块的**数字 ID 会随版本变**（例：设置页组件在 1.58.0 及以前是 `93509`，1.59.0 起变成 `53971`），所以 hook 不把 ID 当入口，而是按工厂源码里的稳定标记探测：

| 模块 | 标记（须全中） |
| --- | --- |
| 设置菜单数组 | `about_heychat` + `feedback_history` + `InviteSetting` + `AboutHeychat` |
| 设置页组件 | `config-content-wrapper` + `switchToBlock` + `prevent-hide-user-card` + `cpt-layout-config-content` |
| 强制更新弹窗 | `cpt-update-dialog` + `setUpdateConfig` |
| EventBus | `$dynamic` + `$jump` + `show-dynamic-dialog` + `timing_collector` |
| Vuex store | `cur_private_user` + `reply_list_params` + `feedback_reply_params` + `timing_msg_list` |

这些标记在已实测的 1.56.0 及之后版本内各自**唯一**命中（标记可能随官方更新变化，未命中时按下方逻辑降级）。命中后把实际 ID 记进 `window.__bhchat_module_map__`；运行时要按 ID 取模块时用 `window.__bhchat_resolve_id__(kind)`，它会在未命中时重扫一遍并返回空串让调用方降级。这个映射对插件隐藏；插件走 `BHChat` 稳定面，必须碰官方模块时运行时探测导出，不要写死数字 ID。

### 3. Preload Bridge

- 现用于 DevTools 标记文件 `devtools.disabled` 与 IPC
- 不重复封装已有 `electronAPI`；插件优先走 `BHChat.electron` / `BHChat.storage`

### 4. 插件包格式

```
runtime/plugins/
  marketplace/       # 唯一内置插件
    manifest.json
    index.js
```

`runtime/plugins.json` 是**内置**加载清单（安装时随 runtime 部署），目前只有 `marketplace`。字段与该插件 `manifest.json` 对齐。官方功能插件在独立仓 [BetterHeyboxChat-plugins](https://github.com/BetterSomething/BetterHeyboxChat-plugins)，由用户从市场安装。

用户开关写入本地存储 `bhchat.plugins.enabled`，覆盖 manifest 默认值。禁用的插件**不加载脚本**，设置页仍列出以便重新打开。开关**重启后生效**；设置页有「立即重启客户端」按钮（`BHChat.restart()` 先写恢复标记再 `electronAPI.restartApp`）。installer 安装 / 重装并拉起客户端时也会写同一标记。普通点图标启动不恢复。

用户安装的插件不写入 `runtime/plugins/`，而在 `{dataRoot}/plugins/<id>/`。`dataRoot` 默认 `%APPDATA%\BetterHeyboxChat`，可用安装器「修改数据地址」更改。loader 合并 `plugins.json` 与用户目录扫描结果；内置 id（仅 `marketplace`）禁止覆盖。

## BHChat API（稳定面摘要）

完整签名见 [08-plugin-api.md](./08-plugin-api.md)。

```javascript
window.BHChat = {
  version, channel, commit, clientVersion, indicator,
  onReady, onClientUpdate, patch,
  getVue, getStore, mapState, watch,
  on, off, emit,
  injectCSS, injectStyleUrl,
  registerPanel, listPanels,
  registerPlugin, getPlugin, listPlugins, isPluginEnabled, setPluginEnabled, refreshUserPlugins,
  update, plugins, session, perf,
  restart, storage, storage.ns(pluginId),
  electron, overlay, steam, laughter, devtools, openSettings, openPanel, onboard,
  guest, cookies,
}
```

| 命名空间 / 方法 | 概览 |
| --- | --- |
| `onClientUpdate` / `patch` | 监听或主动触发（`patch.getStatus()` / `patch.ensure()`）热更新后的 html / preload / index.js 补丁完整性检查与自动补回 |
| `update` | 本体自更新（`check` / `apply` / `ignore` / `getSettings` / `setMode` / `setChannel` / `lastResult`）：优先直连 GitHub 官方 Release API / 清单取可信哈希，经加速源分段下载后强制校验 64 位 SHA-256 |
| `plugins` / `refreshUserPlugins` | 用户插件装载与在线货架拉取（`inspect*` / `install*` / `uninstall` / `fetchRegistry`），`refreshUserPlugins` 重新扫描 `{dataRoot}/plugins/` 同步已安装列表 |
| `session` | 会话快照与恢复控制（`capture` / `markRestart` / `restore`），支撑安装、重装、自更新及 `BHChat.restart()` 后的房间与语音频道恢复 |
| `perf` | 通用性能原语（`getStatus` / `setConfig` / `getWindowState` / `lightReclaim` / `trimWorkingSet` / `getMemory`），供性能策略插件调用 |

插件**不要**直接使用 `__bhchat_require__` 或模块 ID。

## Webpack Hook（已实现要点）

- 必须在 webpack 主包之前同步加载；主包会覆盖 `push`，因此定时 re-hook
- 禁止在工厂未就绪时 `__webpack_require__(id)`（会污染缓存，设置弹窗永久打不开）；本 hook 只在自己探测到标记、确认导出可用后才 require
- 设置组件必须用 `render(h)`：官方 Vue 是 runtime-only
- 插件设置通过 `registerPanel({ id, title, component })` 挂载（`id` 须等于插件 id）；设置页从已安装插件列表钻取打开，不要改 hook 源码

## 阶段状态

| 阶段 | 状态 |
| --- | --- |
| Phase 1 Loader（CLI + GUI、可还原、MVP 房间背景） | 已完成 |
| Phase 2 BHChat API、Vuex watch、插件启停、开发文档 | 已完成 |
| Phase 2 热更新后 patch 完整性校验 | 已落地（main-bridge `ensurePatches` + `BHChat.onClientUpdate`） |
| Phase 3 在线货架（独立插件仓 `registry.json`） | 已落地（只拉清单，按需下载；市场可改读本地仓） |
| Phase 3 社区模板、多版本映射 | 已改为特征探测，不再维护 ID 映射表；兼容约定见 [09-plugin-dev.md](./09-plugin-dev.md)「版本兼容」 |

## 关键 Patch 点（1.56.0 及之后实测版本，路径相同）

| 文件 | 路径（相对 app 根） | 操作 |
|------|---------------------|------|
| Preload | `source/preload/index.js` | 末尾 require bridge |
| 主界面 HTML | `webapp/index.html` | 双 script：hook 然后 loader |
| 主进程入口 | `index.js` | 头部 require main-bridge |
| 运行时 | `betterheyboxchat/` | 复制 `runtime/` |

热更新可能覆盖 `webapp`。`main-bridge` 在窗口加载前跑 `ensurePatches`，缺标记就补回 html / preload / index.js。若 `.backup` 里的 `index.html` 引用的本地文件已经消失，而当前页面的引用还在，会把备份换成去掉注入后的当前页面，避免之后重装回滚到旧入口。货架插件 `block-update` 阻断 `/chatroom/v2/settings/version/update/check`；main-bridge 用 session webRequest 取消该请求，IPC 只作下载兜底。框架本身不屏蔽检查更新，但会给官方 `force_update` 弹窗补回「取消」（`webpack-hook` 探测 `UpdateDialog`，不写死模块号），避免全新安装时被卡住进不了设置。

## 调试

- 安装后默认启用原生 DevTools：`F12` / `Ctrl+Shift+I`
- 无需 DevTools：右下角 **BHC vx.x.x** 角标 + 设置侧栏 BetterHeyboxChat（「显示角标」可关）
- 改 `runtime/` 后用 **Debug 安装器重装**即可，不必 `cargo build`
