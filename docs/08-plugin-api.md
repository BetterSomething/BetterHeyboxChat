# BHChat API 参考

> 全局对象：`window.BHChat`  
> 实现：`runtime/runtime.js`  
> 兼容客户端：Heybox Chat **1.56.0 及以上**（与安装器 / loader 的 `MIN_SUPPORTED_CLIENT_VERSION` 对齐）
> 写法示例见 [09-plugin-dev.md](./09-plugin-dev.md)

插件只应依赖本页列出的稳定面。`window.__bhchat_require__`、`window.__bhchat_module_map__` 是内部实现，换版本可能失效。同一份插件必须能在最低支持版本 1.56.0 及以上的客户端上加载（无上限）；某一版本没有的 API 要探测后降级，不要写成「仅某某版本」。

## 元数据

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| `BHChat.version` | `string` | 框架版本。正式版为 `0.1.0` 这种 semver，开发版为短 SHA（如 `c357f16`） |
| `BHChat.channel` | `'release' \| 'dev'` | 构建通道 |
| `BHChat.commit` | `string` | 构建时的 git 短 SHA |
| `BHChat.clientVersion` | `string` | `window.asar_version`，未知时为 `'unknown'` |
| `BHChat.indicator.isVisible()` | `boolean` | 右下角角标是否显示（正式版 `BHC v0.1.0`，开发版 `BHC c357f16`） |
| `BHChat.indicator.setVisible(on)` | `Promise<{visible}>` | 显示/隐藏角标，写入 `bhchat.indicator.visible` |

### `BHChat.update`

框架本体检查更新。设置里可选跟踪「开发版」或「正式版」（默认跟随本机 `BHChat.channel`）。正式版比 Latest semver，开发版比 `dev` 短 SHA。清单校验优先直连 GitHub 官方 Release API / 清单获取可信哈希，仅在直连失败时回退插件市场加速源；安装包经加速源下载后强制校验 64 位 SHA-256。

| 方法 | 说明 |
| --- | --- |
| `check({ manual }?)` | 拉清单并比较。启动自动检查失败不弹。`action` 为 `dialog` / `auto` / `none` |
| `apply(remote)` | 经加速源分段多线程下载安装包（支持 Range 时默认 4 路）、强制校验 64 位 SHA-256 后拉起 `bhchat-installer.exe --reinstall --yes`。进度走 `self-update-progress` |
| `ignore(remote)` | 记下通道+版本，同版本不再弹、不自动装 |
| `getSettings()` / `setMode(mode)` / `setChannel(channel)` | `mode` 为 `notify`（默认）/ `quiet` / `auto`；`channel` 为 `dev` / `release` |
| `lastResult()` | 最近一次检查结果 |

配置在 `bhchat.update`。语音或屏幕共享进行中，`auto` 改弹窗。

## 生命周期

### `onReady(cb)`

运行时加载完启用中的插件后调用 `cb`。若在 `_ready` 之后注册，**不会**补触发——插件应在脚本顶层 `BHChat.onReady(activate)`（loader 先执行插件再 `_ready`）。

也可监听 `BHChat.on('ready', cb)`。

### `onClientUpdate(cb)`

启动时（以及手动 `BHChat.patch.ensure()` 后）收到补丁完整性结果。晚注册会补发上次结果。也可听 `BHChat.on('client-update', cb)`。

```js
BHChat.onClientUpdate(function (info) {
  // info.repaired / intact / missing: 相对 app 根的路径
  // info.envFixed: 是否把 ELECTRON_ENV 从 local 改回 prod
  // info.htmlBackupRefreshed: 是否因热更新把过期的 index.html 备份换成了当前页面
});
```

热更新常只覆盖 `webapp/index.html`。真正的补回发生在 **main-bridge** 创建窗口之前，不依赖这个回调。

### `BHChat.patch.getStatus()` / `BHChat.patch.ensure()`

读/再跑一次完整性检查。`ensure` 会补回缺失的 html / preload / index.js 标记，并把 `env.js` 的 `local` 改回 `prod`。

## Vue / Vuex

官方前端是 **Vue 2.7 runtime-only**（没有 `compileToFunctions`）。任何挂到设置页的组件必须提供 `render(h)`，不能写 `template` 字符串。

### `getVue(): Function | null`

`#app.__vue__` 的构造函数（优先 `$root.constructor`）。根实例未挂载时返回 `null`。

### `getStore(): VuexStore | null`

`#app.__vue__.$store`。

### `mapState(keys?: string[]): object`

按顺序读 `store.getters[key]`，没有则读 `store.state[key]`。

- `mapState(['cur_room_data'])` → `{ cur_room_data }`
- `mapState()` → 已知键的快照：`cur_room_data`、`room_list`、`all_notify_settings`、`cur_roles_list`、`show_friend_sidebar`

store 未就绪时返回 `{}`。

### `watch(getter, callback): () => void`

- 有 Vuex 时调用 `store.watch(getter, callback)`（**不会**立刻回调，请自己先读一次当前值）
- 否则每 500ms 用 `!==` 比较 `getter()` 的返回值

返回取消函数。`getter` 应返回可比较的引用（房间切换通常会换掉 `cur_room_data` 对象）。

```javascript
var stop = BHChat.watch(function () {
  return BHChat.mapState(['cur_room_data']).cur_room_data;
}, function (room) {
  console.log('room changed', room && room.room_id);
});
// 之后
stop();
```

## 事件

```javascript
BHChat.on(event, handler)
BHChat.off(event, handler)
BHChat.emit(event, ...args)
```

handler 抛错会被捕获并打日志，不中断其他监听者。

| 事件 | 载荷 | 何时 |
| --- | --- | --- |
| `ready` | 无 | 全部启用插件加载完 |
| `session-ready` | 无 | 会话恢复结束（没有要恢复的也会发） |
| `client-update` | patch 状态对象 | 启动检查或手动 `patch.ensure` 之后 |
| `panel-registered` | `panelId` | `registerPanel` 成功 |
| `plugin-enabled-changed` | `{ id, enabled }` | `setPluginEnabled` 写入后（脚本仍按旧状态运行） |
| `open-panel` | `panelId` | `openPanel` 或引导切换插件设置（`'marketplace'` 切到市场页签，空串回已安装列表） |
| `marketplace-catalog` | `{ catalog, settings }` | 插件市场拉取或保存源设置后同步货架列表 |
| `onboard-select-catalog` | `string[]` | 引导要求市场勾选推荐插件 |
| `onboard-set-batch-mode` | `boolean` | 引导开启或关闭市场批量多选模式 |
| `onboard-run-install` | `string[]` | 引导模式下在市场点批量安装时触发 |
| `onboard-active` / `onboard-inactive` | 无 | 新手引导开始 / 结束 |

## UI

### `injectCSS(css): HTMLStyleElement`

向 `document.head` 插入 `<style data-bhchat="injected">`。

### `injectStyleUrl(url): HTMLLinkElement`

插入 `<link rel="stylesheet">`。插件样式建议用相对路径：

`../betterheyboxchat/plugins/<id>/style.css`

### `registerPanel({ id, title, component }): boolean`

把插件设置页挂到设置 → BetterHeyboxChat → 已安装插件。列表里只有 `id` **等于插件 id** 的项会显示「设置 ›」按钮；点开后进入带面包屑与快速切换栏的子设置页，点「← 返回插件列表」回到列表。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 必须与插件 `id` 相同，否则列表不出现「设置 ›」。重复注册会覆盖 |
| `title` | 否 | 显示名，缺省为 `id`（子设置页顶部外框会自动展示面包屑标题，组件内无需重复画返回按钮） |
| `component` | 是 | Vue 2 选项对象，**必须**有 `render(h)` |

失败（缺字段或没有 `render`）返回 `false` 并 `console.warn`。未加载的插件不会执行 `registerPanel`，因此也没有设置按钮。

### `listPanels(): Array<{ id, title, component }>`

已注册区块的浅拷贝。

### `openSettings(blockKey?)`

打开官方设置弹窗并切到指定侧栏。默认 `'betterheyboxchat'`。成功返回 `true`。

### `openPanel(panelId)`

先 `openSettings('betterheyboxchat')`，再切到已注册的插件设置页（`panelId` 等于插件 id）。设置组件未挂载时会记下，挂上后再钻取。

### `BHChat.onboard`

首次用户教练卡。自动弹出条件：没有 `done`/`skipped` 记录，且还没有用户插件。重装/更新若已有用户插件或已完成记录则不弹。设置页「重看引导」可再走一遍。

| 方法 | 说明 |
| --- | --- |
| `isActive()` | 教练卡是否正在显示 |
| `replay()` | 立刻再走一遍（不改完成记录，直到再次跳过或走完） |
| `skip()` / `finish()` | 关掉；非重看时写入 `skipped` / `done` |

框架占用存储键 `bhchat.onboard`：`{ version: 1, status: 'done' \| 'skipped' }`。

## 插件管理

内置清单来自 `plugins.json`（目前只有市场），用户插件来自 `{dataRoot}/plugins/` 扫描。即使用户禁用，loader 仍会 `_registerPlugin` 以便设置页列出。

### `listPlugins()` / `getPlugin(id)` / `refreshUserPlugins()`

```javascript
{
  id, name, version, author, repository, desc, entry, minClientVersion,
  source,   // 'bundled' | 'user'
  enabled,  // 用户覆盖 ∪ manifest 默认
  loaded    // 本次进程是否已执行入口脚本
}
```

`desc` 为不超过 100 字的纯文本简介。`source === 'user'` 表示安装在用户数据目录。`enabled !== loaded` 表示需要重启。`refreshUserPlugins()` 用于在安装或卸载用户插件后重新扫描 `{dataRoot}/plugins/` 并刷新运行时插件记录（脚本仍需重启后加载）。

### `isPluginEnabled(id): boolean`

1. 若 `bhchat.plugins.enabled` 里有该 id，用用户值  
2. 否则 `manifest.enabled !== false`

### `setPluginEnabled(id, enabled): Promise<{ id, enabled, restartRequired: true }>`

只写存储，**不**热加载 / 热卸载。设置页提示「重启后生效」。

### `restart()`

先把当前页面 / 语音频道写入快照并打上「请恢复」标记，再调用 `electronAPI.restartApp()`。不可用时 reject。重启后会尽量回到原来的页面和语音频道（15 分钟内、且这次重启带了标记）。普通点图标启动不恢复。

### `BHChat.session`

框架内部用。`capture()` 立刻写快照；`markRestart()` 写快照 + 恢复标记；`restore()` 消费标记并按快照 `$jump` / `router.push`。

### `BHChat.perf`

通用性能面，不含业务策略。配置在数据根 `perf-tune.json`。启动时只加磁盘缓存上限，必须在 Chromium 起来之前加上，改完可能要重启。支持范围内的客户端都先探测再调用。

| 方法 | 说明 |
| --- | --- |
| `getStatus()` | `{ config, applied, needsRestart, window, lastTrim }` |
| `setConfig({ enabled, mode })` | `mode` 为 `'A'` / `'B'` / `'C'`。返回 `{ config, needsRestart }` |
| `getWindowState()` | `{ visible, minimized, focused, ok }`。读失败时 `ok=false` |
| `lightReclaim()` | 清 WebKit 缓存、尽量 `gc()`、清 session HTTP 缓存。不关功能 |
| `trimWorkingSet()` | 对本应用主进程和渲染进程 `EmptyWorkingSet`，不碰 GPU / Utility 进程。5 分钟最多一次；失败不抛 |
| `getMemory()` | 本应用全部子进程工作集之和（KB）。`{ ok, workingSetKb, processes }` |

不要在语音 / 共享中调用 `trimWorkingSet`。窗口是否该压由插件判断。不关硬件加速，不加 `--single-process` / `--in-process-gpu`。

### `BHChat.plugins`

用户插件装载（preload 实现）。安装/卸载后需重启才加载脚本。

| 方法 | 说明 |
| --- | --- |
| `dataRoot()` | 当前用户数据根目录 |
| `inspectZipPath(path)` / `inspectZipBuffer(buf)` / `inspectFolderPath(path)` | 解析包并返回洗白后的 manifest，不写盘 |
| `installZipPath` / `installZipBuffer` / `installFolderPath` | 写入 `{dataRoot}/plugins/<id>/` |
| `uninstall(id)` | 仅允许用户插件 |
| `fetchRegistry(mirrorOrOpts?)` | 拉货架 `registry.json`（Promise）。可传字符串加速源，或 `{ mirror, localDebug, localRoot }` |
| `resolveLocalRoot(path)` | 把绝对路径上溯到含 `registry.json` 的仓根；相对路径拒绝 |
| `inspectRemote({ id, mirror, clientVersion, localRoot })` | 按需并发拉取插件文件，不写盘 |
| `installRemote({ id, mirror, clientVersion, localRoot })` | 确认后写入用户插件目录。若已有 inspect 结果可走 `installPreview`，避免再下一次 |
| `installPreview(preview)` | 把已下载的 inspect 结果写入用户插件目录 |

默认货架：`https://raw.githubusercontent.com/BetterSomething/BetterHeyboxChat-plugins/main/`。`mirror` 为可替换的 https 前缀。`localDebug` 为真或 `localRoot` 非空时改为读本地目录，失败不回落 GitHub。不在页面里执行远程脚本。

inspect 结果供设置页确认框使用。`desc`/`name`/`author` 已去除 HTML 与控制字符。`repository` 只保留 http(s)。

## 存储

`BHChat.storage` 封装 `runtime/lib/storage.js`：优先 `electronAPI.getData/setData/delData`，否则 `localStorage`。值会 `JSON.stringify`。

| 方法 | 说明 |
| --- | --- |
| `storage.get(key)` | `Promise<any \| null>` |
| `storage.set(key, value)` | `Promise<void>` |
| `storage.del(key)` | `Promise<void>` |
| `storage.ns(pluginId)` | `{ get, set, del }`，key 自动加 `bhchat.plugin.{id}.` |

框架占用的 key：`bhchat.plugins.enabled`、`bhchat.devtools.enabled`、`bhchat.custom_room_bg`、`bhchat.onboard`。插件请用 `storage.ns(自己的 id)`。

## 子 frame（guest）

跨域 iframe 里的页面插件读不到。主进程只对 **http(s) 子 frame** 执行插件登记的 css/js，不动 `file://` 主页面。Host 白名单与 session cookies 相同：`xiaoheihe.cn`、`*.xiaoheihe.cn`、`max-c.com`、`*.max-c.com`。

| 方法 | 说明 |
| --- | --- |
| `BHChat.guest.watch({ id, hostSuffix, css, js })` | 子 frame 导航 / `dom-ready` 时注入。`id` 为 `[a-zA-Z][a-zA-Z0-9_-]{0,63}`；`js`/`css` 各不超过 65536 字。重复 `id` 覆盖 |
| `BHChat.guest.unwatch(id)` | 取消登记（已注入的节点不会自动撤） |
| `BHChat.guest.list()` | 当前窗口里已允许的子 frame：`[{ url, origin }]` |
| `BHChat.guest.run({ urlIncludes, code })` | 对 URL 包含 `urlIncludes` 的子 frame 执行 `code`，返回 `{ ok, ran, results }` |

`watch` 优先于自己听导航再 `run`，避免站点 SPA 跳转赶不上。

## Cookie

| 方法 | 说明 |
| --- | --- |
| `BHChat.cookies.get(url?)` | 读当前 session 里该 URL 的 Cookie（白名单同上）。默认 `https://api.xiaoheihe.cn` |
| `BHChat.cookies.makeEmbeddable({ url })` | 把该 URL 下已有 Cookie 改成 `SameSite=None; Secure`，**不把值回给插件**。返回 `{ ok, changed }` |

`file://` 嵌 `https://` 时 Lax Cookie 可能带不过去，嵌入页面前应先 `makeEmbeddable`。

## 官方 API 封装

| 属性 | 指向 |
| --- | --- |
| `BHChat.electron` | `window.electronAPI` |
| `BHChat.overlay` | `window.overlayAPI` |
| `BHChat.steam` | `window.steamAPI` |
| `BHChat.laughter` | `window.laughterAPI` |

具体方法以运行时 `window.electronAPI` 为准。不要调用 `nodeRequire` 加载 `.node`。

## DevTools

| 方法 | 说明 |
| --- | --- |
| `devtools.isEnabled()` | `Promise<boolean>` |
| `devtools.getStatus()` | `Promise<string>` |
| `devtools.setEnabled(bool)` | 写标记文件；快捷键即时，完全生效可能需重启 |
| `devtools.open()` | 请求主进程打开 DevTools |

主进程 hook 见 `main-bridge.js`。`ELECTRON_ENV` 必须保持 `prod`。

## 官方货架插件附加 API

以下 API 仅在用户从插件市场安装并启用对应插件后存在。框架本身不再内置这些插件。

`custom-room-bg` 启用后挂载：

```javascript
BHChat.roomBg.get(roomId?)
BHChat.roomBg.set(url, { opacity, blur })
BHChat.roomBg.clear(roomId?)
BHChat.roomBg.getAll()
BHChat.roomBg.openPanel()
BHChat.openRoomBgPanel()
```

`misc-fix` 启用后挂载（含原 `laughter-fav-fix`）：

```javascript
BHChat.miscFix.getSettings()
BHChat.miscFix.getStatus()
BHChat.miscFix.getCommentStatus()
BHChat.miscFix.refreshLaughter()
BHChat.laughterFav.refresh()
BHChat.laughterFav.getStatus()
BHChat.laughterFav.getSettings()
```

`screen-share-danmaku` 启用后挂载：

```javascript
BHChat.screenShareDanmaku.send(text)
BHChat.screenShareDanmaku.getStatus()
BHChat.screenShareDanmaku.getSettings()
```

`block-update` 启用后挂载：

```javascript
BHChat.blockUpdate.getSettings()
BHChat.blockUpdate.getStatus()
BHChat.blockUpdate.ensurePatch()
```

`official-room-deco` 启用后挂载（支持范围内的客户端；走官方 `uploadCustomFile` + `POST /chatroom/v2/room/decorate`，忽略客户端 `can_change_bg_pic`）：

```javascript
BHChat.officialRoomDeco.snapshot()
BHChat.officialRoomDeco.upload(file)
BHChat.officialRoomDeco.decorate(patch?)
BHChat.officialRoomDeco.applying()
```

`applying()` 在 1.58.0 及更早走官方 `lI`（`GET /chatroom/v2/room/decorate/applying`）；1.59.0 起官方把该导出和接口都删了，此时不 reject，而是返回房间状态里的 `bg_pic` 近似值并带 `degraded: true` 与 `reason`，调用方据此判断数据来源。

`export-credentials` 启用后挂载（从当前登录态收集官方 API query / Cookie，**不要**把结果写入仓库）：

```javascript
BHChat.exportCredentials.snapshot()
```

`perf-tune` 启用后挂载：

```javascript
BHChat.perfTune.getSettings()
BHChat.perfTune.getStatus()
```

`heybox-dev-mcp` 启用后挂载（本机 `127.0.0.1` HTTP 桥，给 Cursor MCP 用；**不要**把握手 token / pkey 写入仓库）：

```javascript
BHChat.heyboxDevMcp.getStatus()
BHChat.heyboxDevMcp.start()
BHChat.heyboxDevMcp.stop()
```

第三方插件不要依赖这些名字，除非你明确依赖该插件。

## 错误与边界

- 事件 handler、`onReady` 回调内的异常只打日志
- `watch` / `mapState` 在 store 未就绪时降级，不要假设启动瞬间一定有房间数据
- 设置组件必须 `render(h)`；`template` 会渲染成空白
- webpack 模块 ID 是内部实现，换版本会变（例：设置页组件 1.58.0 及以前是 `93509`，1.59.0 起是 `53971`）。插件不要写死数字 ID，框架自身也不写死；必须用时先探测导出（如 `typeof api.DC === 'function'`），没有就降级
