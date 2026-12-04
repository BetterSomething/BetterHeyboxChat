# 系统架构

如果你是来写插件的，不用先啃这份架构文档，直接去看 [插件开发指南](./09-plugin-dev.md) 和 [BHChat API 参考](./08-plugin-api.md) 就行。这份文档主要给想改框架本体、或者想搞清楚底层怎么把插件挂进黑盒语音的人看。

官方自带 `preload` 接口的内部速查记录放在本机 `internal-docs/`（不提交到 Git 仓库）。

## 整体思路

BetterHeyboxChat 不会去反编译或重新打包官方的可执行程序，而是只在官方客户端的几个入口文件里加一小段引导代码。客户端启动时，这些引导代码会先把 BetterHeyboxChat 的运行时拉起来，再去按启用列表加载各个插件。

```mermaid
flowchart TB
    subgraph installer [安装与补丁]
        GUI[图形安装器 bhchat-installer]
        CLI[命令行工具 pnpm bhchat]
    end

    subgraph patch [客户端入口补丁]
        P["source/preload/index.js → 加载 preload-bridge.js"]
        H["webapp/index.html → 先加载 webpack-hook.js，再加载 loader.js"]
        M["index.js → 加载 main-bridge.js"]
    end

    subgraph runtime [渲染进程运行时]
        W[webpack-hook.js 接管模块与注入设置页]
        R[runtime.js 提供 window.BHChat]
        L[loader.js 按开关加载插件]
    end

    subgraph plugins [插件来源]
        B[内置插件：仅 marketplace]
        X[用户插件：插件市场安装或本地导入]
    end

    GUI --> patch
    CLI --> patch
    P --> R
    H --> W
    W --> R
    L --> plugins
    R --> plugins
```

---

## 各部分负责什么

### 1. 安装器与命令行工具

安装器（Rust GUI）和命令行工具（`pnpm bhchat`）干的是同一件事：

- **找到客户端目录**：自动从注册表、`%LOCALAPPDATA%\Qingfeng\HeyboxChat` 或 `Program Files` 里查找黑盒语音当前版本的位置。
- **部署运行时**：把仓库里的 `runtime/` 复制到客户端目录下的 `betterheyboxchat/`。
- **打上三个入口补丁**：
  - `index.js`：在文件开头插入 `require('./betterheyboxchat/main-bridge.js')`，用来挂载主进程事件（注意：只监听事件，绝对不替换或代理 `BrowserWindow`）。
  - `source/preload/index.js`：在文件末尾引入 `betterheyboxchat/preload-bridge.js`。
  - `webapp/index.html`：注入 `<script>` 标签，顺序必须是先 `webpack-hook.js`，再 `loader.js`。
- **可逆卸载**：安装前会把改动到的原文件备份到 `.backup/`，卸载时按备份还原。有个细节：如果官方热更新替换过页面资源，导致备份里的旧 `index.html` 引用的本地 JS/CSS 已经不存在了，而当前 `index.html` 引用的文件还在，卸载时就不会粗暴回滚到旧文件，而是只把当前页面里的 BHC 注入标签删掉，避免卸载完客户端打不开。
- **自动关闭与拉起**：图形安装器在安装、重装或卸载前后，可以帮你关掉再重启 `HeyboxChat.exe`。

> **开发小贴士**：修改框架代码时只改仓库根目录的 `runtime/`。执行 `pnpm build` 会同步到 `packages/loader/runtime/`；如果用 Debug 版图形安装器重装，它会直接读取仓库里的 `runtime/`，不用每次都重新编译安装器。

---

### 2. 运行时各文件分工

| 文件 | 负责的事情 |
| --- | --- |
| `main-bridge.js` | 主进程桥接：接管 `F12` / `Ctrl+Shift+I` 调试快捷键、每次开窗前检查补丁有没有被热更新冲掉、配合插件做请求拦截和子 frame 脚本注入等。 |
| `preload-bridge.js` | 预加载桥接：提供 DevTools 开关标记、插件文件读写、Cookie 与性能原语等受控能力。**严禁**修改 `ELECTRON_ENV`。 |
| `webpack-hook.js` | 赶在官方前端代码打包执行前拦截 `webpackChunkheybox_chat.push`；往设置侧栏塞进 BetterHeyboxChat 菜单及三页签外壳（已安装插件 / 插件市场 / 常规与更新）、待重启提示横幅、子设置页导航；给官方强制更新弹窗补回「取消」按钮。 |
| `runtime.js` | 暴露稳定的全局对象 `window.BHChat`，统一封装 Vue/Vuex 访问、事件总线、配置存储、插件启停、自更新、补丁自检、性能控制和重启恢复等能力。 |
| `loader.js` | 读取 `bhchat.plugins.enabled` 开关表，跳过被用户禁用的插件，把启用中的插件加载完之后，触发 `BHChat._ready()`。 |
| `lib/storage.js` | 读写本地配置：优先走官方的 `electronAPI` 存储接口，不可用时自动退回 `localStorage`。 |
| `lib/session-restore.js` | 持续记录当前所在的房间和语音频道快照。安装、重装、自更新或点击界面上的重启按钮时打上恢复标记，下次打开客户端时自动通过官方 `$jump` 回到刚才的位置。 |
| `lib/onboard.js` | 首次使用时的 6 步聚光灯新手引导，引导用户去插件市场安装常用插件，状态持久化保存。 |
| `lib/perf-policy.js` | 启动阶段读取 `{dataRoot}/perf-tune.json`，在 Chromium 初始化前设置磁盘缓存上限；并提供工作集清理能力（只作用于主进程和渲染进程）。 |

---

### 3. 为什么不写死 Webpack 模块 ID

黑盒语音官方每发一个新版本，Webpack 重新打包后的模块数字 ID 都可能会变（比如设置页组件在 1.58.0 及以前是 `93509`，到了 1.59.0 就变成了 `53971`）。

所以框架**不按数字 ID 找模块**，而是在 `webpack-hook.js` 里根据模块源码中的稳定关键字去识别，所有特征必须全部命中才算数：

| 目标模块 | 源码里的识别关键字（需全部包含） |
| --- | --- |
| 设置菜单数组 | `about_heychat`、`feedback_history`、`InviteSetting`、`AboutHeychat` |
| 设置页主组件 | `config-content-wrapper`、`switchToBlock`、`prevent-hide-user-card`、`cpt-layout-config-content` |
| 强制更新弹窗 | `cpt-update-dialog`、`setUpdateConfig` |
| 全局 EventBus | `$dynamic`、`$jump`、`show-dynamic-dialog`、`timing_collector` |
| Vuex Store | `cur_private_user`、`reply_list_params`、`feedback_reply_params`、`timing_msg_list` |

这套特征在 1.56.0 及之后实测过的版本里都能唯一命中。找到后，实际模块号会记在 `window.__bhchat_module_map__` 里；内部需要取值时会通过 `window.__bhchat_resolve_id__(kind)` 来查——如果当前映射失效，它会重新扫一遍，实在找不到就返回空字符串，让调用方走降级逻辑，而不是直接报错崩掉。

插件作者不需要也不应该碰这层映射，直接使用 `window.BHChat` 提供的稳定接口即可。哪怕某些特殊插件非要探测官方模块，也应该检查导出的函数或属性存不存在，永远不要写死数字 ID。

---

### 4. Webpack Hook 踩坑记录（框架维护者必看）

- **必须最早加载**：`webpack-hook.js` 要在官方主包之前同步执行；而且主包运行后可能会重新赋值 `webpackChunkheybox_chat.push`，所以 hook 里会定时检查并重新挂上。
- **别在工厂未就绪时强行 `require`**：模块工厂函数还没注册完就调用 `__webpack_require__(id)`，会把空对象或坏缓存写死进 Webpack 缓存里，直接导致设置弹窗永久打不开。现在的做法是只探测到完整特征、确认导出可用后再去 `require`。
- **设置面板必须用 `render(h)`**：官方打包的是 Vue 2.7 runtime-only 版本，不带模板编译器，写 `template` 字符串渲染出来会是空白。
- **插件设置页由外框统一管理**：插件通过 `BHChat.registerPanel({ id, title, component })` 注册自己的设置页，框架会自动处理列表钻取、顶部面包屑和返回按钮，不需要改 `webpack-hook.js`。

---

### 5. 热更新怎么防丢补丁

黑盒语音自带的热更新经常只把 `webapp/index.html` 覆盖成新版，或者只更新部分资源：

- 每次启动窗口之前，`main-bridge.js` 会跑一遍 `ensurePatches()`，检查 `index.html`、`preload` 和 `index.js` 里的注入标记还在不在，少了就当场补回来。
- 如果热更新把旧版 `index.html` 引用的脚本删掉了，备份刷新逻辑也会把 `.backup/` 里的备份同步成“去掉注入后的当前页面”，免得日后卸载或重装时把页面回滚坏。
- 如果官方推了跨版本强制更新弹窗，框架会在前端给 `UpdateDialog` 补回一个「取消」按钮，避免刚装好 BHC 就被弹窗卡住进不去设置。如果你不想看到官方更新提示，去插件市场装 `block-update` 插件即可（它会在主进程网络层直接拦截检查更新的请求）。

---

## 插件是怎么存放和加载的

1. **内置插件**：框架仓库 `runtime/plugins/` 里**只内置了一个 `marketplace`（插件市场）**，清单在 `runtime/plugins.json`。其他官方插件和社区插件全部放在独立仓库 [BetterHeyboxChat-plugins](https://github.com/BetterSomething/BetterHeyboxChat-plugins)，由用户自己在市场里按需安装。
2. **用户插件目录**：用户在插件市场装的插件、或者从本地导入的插件，都保存在 `{dataRoot}/plugins/<插件id>/` 下。`dataRoot` 默认是 `%APPDATA%\BetterHeyboxChat`，可以在安装器里通过「修改数据地址」换到别的盘。`loader.js` 会把内置清单和用户目录合并扫描，但不允许用户目录覆盖内置的 `marketplace`。
3. **启停与重启生效**：用户的开关状态存在 `bhchat.plugins.enabled` 里，优先级高于 `manifest.json` 里的默认值。被禁用的插件**不会加载脚本**，但依然会显示在设置列表里方便重新打开。因为已执行的脚本没法凭空从内存里彻底卸载，切换开关后需要重启客户端生效；点击设置页的「立即重启客户端」会先保存当前页面和语音频道快照，再执行重启，重启后尽量帮你自动加回来（自己手动点桌面图标冷启动则不会触发恢复）。

---

## `window.BHChat` 稳定接口速览

完整的参数说明和返回值见 [BHChat API 参考](./08-plugin-api.md)，这里只列核心能力分区：

| 命名空间 / 方法 | 干什么用的 |
| --- | --- |
| `version` / `channel` / `commit` / `clientVersion` / `indicator` | 读取框架与客户端版本信息，控制右下角角标显示 |
| `onReady` / `onClientUpdate` / `patch` | 监听运行时就绪、热更新后补丁修复状态，或手动触发补丁修复 |
| `getVue` / `getStore` / `mapState` / `watch` | 读取官方 Vue 实例和 Vuex 状态，监听房间、语音等数据变化 |
| `on` / `off` / `emit` | 框架内部与插件之间的事件通信 |
| `injectCSS` / `injectStyleUrl` / `registerPanel` / `openSettings` / `openPanel` | 注入样式、在设置页挂载插件设置面板、打开指定面板 |
| `storage` / `storage.ns(id)` | 持久化读写配置（强烈建议插件用 `ns(id)` 隔离自己的 key） |
| `listPlugins` / `setPluginEnabled` / `refreshUserPlugins` / `plugins` | 查询、启停、扫描和安装/卸载用户插件 |
| `update` | 框架本体自更新检查、下载校验与拉起安装器 |
| `session` / `restart` | 保存会话位置并安全重启客户端 |
| `perf` | 内存清理、工作集压缩和窗口状态查询等通用性能接口 |
| `guest` / `cookies` | 往内置跨域 `http(s)` 子页面注入脚本/样式，以及处理内嵌登录 Cookie |
| `electron` / `overlay` / `steam` / `laughter` / `devtools` | 透传官方底层 API 与控制开发者工具 |

---

## 本地调试

- 装好框架后，在客户端里直接按 `F12` 或 `Ctrl+Shift+I` 就能打开原生的开发者工具（DevTools）。
- 平时确认框架有没有正常加载，看窗口右下角有没有 **BHC vx.x.x** 角标（可以在设置里关掉），或者看设置侧栏里有没有 **BetterHeyboxChat** 这一项。
- 改完 `runtime/` 下的代码后，直接用 **Debug 版图形安装器** 点一次重装就行，不需要重新 `cargo build`。
