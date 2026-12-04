# BHChat API 参考

- **全局入口**：`window.BHChat`（实现位于 `runtime/runtime.js` 及 `runtime/lib/`）
- **兼容范围**：黑盒语音 **1.56.0 及以上**（与安装器和 loader 的 `MIN_SUPPORTED_CLIENT_VERSION` 一致）
- **入门教程**：第一次写插件先看 [插件开发指南](./09-plugin-dev.md)

写插件时请只使用下面列出的公开接口。`window.__bhchat_require__`、`window.__bhchat_module_map__` 这些属于框架内部实现，客户端一更新就可能变，不要依赖它们。如果某个客户端版本缺少你需要的官方能力，请先探测是否存在再降级处理，保证同一份插件在 1.56.0 及以上都能正常加载。

---

## 基础信息与角标

| 属性 / 方法 | 类型 / 返回值 | 说明 |
| --- | --- | --- |
| `BHChat.version` | `string` | 框架版本号。正式版类似 `0.1.0`，开发版是 git 短 SHA（如 `c357f16`） |
| `BHChat.channel` | `'release' \| 'dev'` | 当前安装的是正式版还是开发版通道 |
| `BHChat.commit` | `string` | 构建时的 git 短 SHA |
| `BHChat.clientVersion` | `string` | 客户端版本（取自 `window.asar_version`），拿不到时为 `'unknown'` |
| `BHChat.indicator.isVisible()` | `boolean` | 右下角的 `BHC vx.x.x` 角标当前是否显示 |
| `BHChat.indicator.setVisible(on)` | `Promise<{ visible }>` | 显示或隐藏右下角角标，并持久化到 `bhchat.indicator.visible` |

---

## 生命周期与补丁状态

### `BHChat.onReady(cb)`

等所有启用中的插件都加载完之后执行 `cb`。如果你在运行时已经就绪之后才调用 `onReady(cb)`，框架依然会通过微任务补调一次，不用担心错过时机。你也可以用 `BHChat.on('ready', cb)` 监听同名事件。

### `BHChat.onClientUpdate(cb)`

接收客户端补丁的完整性检查结果（通常在启动时，或者手动调用 `BHChat.patch.ensure()` 后触发）。如果注册得比较晚，只要之前已经有过检查结果，框架会立刻用上次的结果回调你一次。

```javascript
BHChat.onClientUpdate(function (info) {
  // info.repaired: 这次自动补回的文件列表（相对 app 根目录的路径）
  // info.intact: 原本就完好的文件列表
  // info.missing: 仍然缺失的文件列表
  // info.envFixed: 是否把误改成 local 的 ELECTRON_ENV 修回成了 prod
  // info.htmlBackupRefreshed: 热更新后是否同步刷新了过期的 index.html 备份
});
```

> 补充：官方热更新经常只覆盖 `webapp/index.html`。真正的补丁修补发生在 `main-bridge.js` 创建窗口之前，不会等这个回调才执行。

### `BHChat.patch.getStatus()` / `BHChat.patch.ensure()`

- `getStatus()`：读取最近一次的补丁状态。
- `ensure()`：手动再跑一次检查并自动修补缺失的 `index.html`、`preload`、`index.js` 注入，同时把误改的 `ELECTRON_ENV` 修回 `prod`。

---

## 读取官方界面状态（Vue / Vuex）

官方前端使用的是 **Vue 2.7 runtime-only**（没有模板编译器），所以任何挂到设置页的 Vue 组件**必须提供 `render(h)` 函数**，写 `template` 字符串会渲染成空白。

### `BHChat.getVue()` / `BHChat.getStore()`

- `getVue()`：返回 `#app.__vue__` 对应的 Vue 构造函数（优先取 `$root.constructor`），页面还没挂载时返回 `null`。
- `getStore()`：返回官方的 Vuex Store 实例（`#app.__vue__.$store`），未就绪时返回 `null`。

### `BHChat.mapState(keys?)`

按顺序从 `store.getters[key]` 读取，没有的话再从 `store.state[key]` 读取。Store 未就绪时返回空对象 `{}`。

- 传数组时，例如 `mapState(['cur_room_data'])` → 返回 `{ cur_room_data }`。
- 不传参数时 `mapState()` → 返回一组常用状态的快照：`cur_room_data`、`room_list`、`all_notify_settings`、`cur_roles_list`、`show_friend_sidebar`。

### `BHChat.watch(getter, callback)`

监听官方状态变化，返回一个用来取消监听的 `unwatch()` 函数。

- Store 已经就绪时，底层直接调用 `store.watch(getter, callback)`。
- 如果启动瞬间 Store 还没挂载，框架会先每 500ms 用 `!==` 对比一次 `getter()` 的返回值，等 Store 就绪后自动切回 `store.watch`。
- 注意：**`watch` 不会在注册时立刻触发第一次回调**，需要初始值的话请先自己读一次；`getter` 最好返回引用会变化的值或基本类型（比如切换房间时会更换 `cur_room_data` 对象）。

```javascript
var stop = BHChat.watch(
  function () {
    return BHChat.mapState(['cur_room_data']).cur_room_data;
  },
  function (room) {
    console.log('房间变了：', room && room.room_id);
  }
);

// 不再需要时取消监听
stop();
```

---

## 事件总线

```javascript
BHChat.on(event, handler);
BHChat.off(event, handler);
BHChat.emit(event, ...args);
```

回调里如果抛出了未捕获异常，框架会抓下来打到控制台，不会连累其他监听者。

下面是框架会主动触发的事件：

| 事件名 | 回调参数 | 什么时候触发 |
| --- | --- | --- |
| `ready` | 无 | 所有启用插件加载完毕 |
| `session-ready` | 无 | 启动时的页面/语音恢复流程结束（就算没有需要恢复的快照也会发） |
| `client-update` | 补丁状态对象 | 启动自检或手动 `patch.ensure()` 之后 |
| `panel-registered` | `panelId` | 某个插件通过 `registerPanel` 成功注册了设置面板 |
| `plugin-enabled-changed` | `{ id, enabled, uninstalled?, refreshed? }` | 开关状态修改、卸载或刷新磁盘插件列表之后（当前进程内旧脚本仍按重启前状态运行） |
| `open-panel` | `panelId` | `openPanel` 或新手引导要求切换设置页面（`'marketplace'` 跳到市场页签，空字符串回到已安装列表） |
| `marketplace-catalog` | `{ catalog, settings }` | 插件市场拉取完目录或保存源设置之后 |
| `onboard-select-catalog` | `string[]` | 新手引导步骤里自动勾选推荐插件 |
| `onboard-set-batch-mode` | `boolean` | 新手引导开关市场批量多选模式 |
| `onboard-run-install` | `string[]` | 新手引导期间用户点击批量安装时触发 |
| `onboard-active` / `onboard-inactive` | 无 | 新手引导开始 / 结束 |
| `self-update` / `self-update-progress` | 检查结果 / 下载进度 | 框架自更新检查完成或下载安装包的过程中 |

---

## 界面、样式与设置面板

### `BHChat.injectCSS(css)` / `BHChat.injectStyleUrl(url)`

- `injectCSS(css)`：往 `document.head` 插入一个 `<style data-bhchat="injected">` 标签，返回该元素。
- `injectStyleUrl(url)`：往 `document.head` 插入一个 `<link rel="stylesheet">` 标签，返回该元素。不过写插件样式时，一般更推荐直接填进 `manifest.json` 的 `style` 字段，由 loader 自动加载。

### `BHChat.registerPanel({ id, title, component })`

把你插件的设置页挂到 **设置 → BetterHeyboxChat → 已安装插件** 里。返回 `boolean`（如果缺字段或没提供 `render(h)`，会返回 `false` 并在控制台打印警告）。

| 字段 | 是否必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | **必须和你的插件 `id` 一模一样**，已安装列表里才会出现「设置 ›」按钮。重复注册会覆盖旧的。 |
| `title` | 否 | 面板标题，不填默认用 `id`。外层容器会自动画顶部面包屑和「← 返回插件列表」按钮，你的组件里不用重复画。 |
| `component` | 是 | Vue 2 组件对象，**必须**包含 `render(h)` 方法。 |

> 没被启用（未加载）的插件不会运行入口脚本，也就不会调用 `registerPanel`，列表里自然不会有它的「设置 ›」按钮。

### `BHChat.listPanels()`

返回当前已注册面板列表的浅拷贝数组：`Array<{ id, title, component }>`。

### `BHChat.openSettings(blockKey?)` / `BHChat.openPanel(panelId)` / `BHChat.openRoomBgPanel()`

- `openSettings(blockKey?)`：打开官方设置弹窗并切到指定侧栏分类，默认 `'betterheyboxchat'`。成功返回 `true`。
- `openPanel(panelId)`：先打开 BetterHeyboxChat 设置，再直接钻进对应的插件设置页（传 `'marketplace'` 可直达插件市场）。如果设置组件当时还没挂载，框架会先记下来，等挂载完再自动跳转。
- `openRoomBgPanel()`：快捷跳转方法，优先打开 BetterHeyboxChat 设置，如果旧版兼容挂载了 `BHChat.roomBg.openPanel()` 也会回退调用它。

### `BHChat.onboard`

控制首次使用的 6 步聚光灯新手引导。只有当本地既没有 `done`/`skipped` 记录、又还没有安装任何用户插件时，客户端启动才会自动弹出；重装或更新时已有插件的话不会打扰用户。设置页的「重看引导」按钮会调用这里的 `replay()`。

| 方法 / 属性 | 说明 |
| --- | --- |
| `recommend` | 推荐安装的插件 ID 列表 |
| `isActive()` | 新手引导当前是否正在显示 |
| `getStep()` | 当前进行到第几步 |
| `start()` / `replay()` | 启动引导 / 重新演示一遍（`replay` 不会抹掉原本的完成状态，直到再次走完或跳过） |
| `skip()` / `finish()` | 关闭引导；非重看模式下会把状态写入存储键 `bhchat.onboard` |

---

## 本地存储

`BHChat.storage` 封装了 `runtime/lib/storage.js`：优先使用官方的 `electronAPI.getData / setData / delData`，如果不可用则自动退回 `localStorage`。所有存入的值都会做一次 `JSON.stringify`。

| 方法 | 返回值 | 说明 |
| --- | --- | --- |
| `storage.get(key)` | `Promise<any \| null>` | 读取配置，没有则返回 `null` |
| `storage.set(key, value)` | `Promise<void>` | 保存配置 |
| `storage.del(key)` | `Promise<void>` | 删除配置 |
| `storage.ns(pluginId)` | `{ get, set, del }` | **插件强烈推荐用这个**。自动给 key 加上 `bhchat.plugin.{pluginId}.` 前缀 |

框架自己占用了 `bhchat.plugins.enabled`、`bhchat.devtools.enabled`、`bhchat.custom_room_bg`、`bhchat.onboard`、`bhchat.update` 等 key，插件请乖乖用 `storage.ns('你的插件id')`。

---

## 插件管理、状态查询与重启

内置插件来自 `runtime/plugins.json`（目前只有 `marketplace`），用户插件从 `{dataRoot}/plugins/` 扫描。就算用户在设置里禁用了某个插件，loader 依然会登记它的基本信息，好让设置列表里能看到并重新开启。

### `BHChat.listPlugins()` / `BHChat.getPlugin(id)` / `BHChat.refreshUserPlugins()`

每个插件对象长得像这样：

```javascript
{
  id, name, version, author, repository, desc, entry, minClientVersion,
  source,   // 'bundled'（内置）或 'user'（用户安装）
  enabled,  // 用户开关状态（未修改过则取 manifest 默认值）
  loaded    // 本次启动的进程里，是不是真的执行了它的入口脚本
}
```

- 如果 `enabled !== loaded`，说明用户改过开关还没重启。
- `refreshUserPlugins()` 会在安装、升级或卸载用户插件后，重新扫描 `{dataRoot}/plugins/` 并刷新内存里的插件列表（同样需要重启后才会真正执行新脚本或停止旧脚本）。

### `BHChat.isPluginEnabled(id)` / `BHChat.setPluginEnabled(id, enabled)`

- `isPluginEnabled(id)`：如果 `bhchat.plugins.enabled` 里有用户的设置就返回用户值，否则看 `manifest.enabled !== false`。
- `setPluginEnabled(id, enabled)`：写入开关状态并返回 `Promise<{ id, enabled, restartRequired: true }>`。它**不会**热加载或热卸载脚本。

### `BHChat.hasPendingRestart()` / `BHChat.getPendingRestartDetails()`

- `hasPendingRestart()`：返回 `boolean`，判断当前是不是有安装、升级、卸载或开关改动等着重启生效（内置的 `marketplace` 不算在内）。
- `getPendingRestartDetails()`：返回待重启项数组，每项包含 `{ id, name, reason, version }`，其中 `reason` 可能是 `'install'`、`'upgrade'`、`'uninstall'`、`'enable'` 或 `'disable'`。

### `BHChat.restart()` / `BHChat.session`

- `BHChat.restart()`：先记录当前所在的页面和语音频道并打上「需要恢复」的标记，再调用 `electronAPI.restartApp()` 重启客户端（接口不可用时会 reject）。重启后只要在 15 分钟内且带了这个标记，框架就会自动尽量跳回原来的位置。普通自己点桌面图标启动客户端不会触发恢复。
- `BHChat.session`（主要是框架和安装器内部使用）：提供 `capture()`（写快照）、`markRestart()`（写快照并打恢复标记）、`restore()`（消费标记并执行页面跳转）和 `isRestoring()`（当前是否正在恢复）。

---

## 安装与插件市场接口（`BHChat.plugins`）

这部分接口由 preload 层实现，主要给插件市场和安装管理功能使用。装完或卸完用户插件都要重启后才会生效。

| 方法 | 说明 |
| --- | --- |
| `dataRoot()` | 返回当前用户数据根目录（默认 `%APPDATA%\BetterHeyboxChat`） |
| `listUserPlugins()` | 直接扫描并返回磁盘上用户目录里的插件清单 |
| `inspectZipPath(path)` / `inspectZipBuffer(buf)` / `inspectFolderPath(path)` | 校验并解析本地压缩包或文件夹里的插件，返回清理过 HTML/控制字符的 manifest 预览，不写入磁盘 |
| `installZipPath(path)` / `installZipBuffer(buf)` / `installFolderPath(path)` | 把本地插件安装写入 `{dataRoot}/plugins/<id>/` |
| `uninstall(id)` | 卸载用户插件（禁止卸载内置的 `marketplace`） |
| `getPathForFile(file)` / `readUserFile(id, rel)` | 获取拖拽 `File` 对象的真实磁盘路径 / 读取某个已安装用户插件目录下的文本文件 |
| `fetchRegistry(mirrorOrOpts?)` | 拉取线上或本地插件市场的 `registry.json`（可传加速源字符串，或 `{ mirror, localDebug, localRoot }`） |
| `resolveLocalRoot(path)` | 给定一个绝对路径，向上查找到包含 `registry.json` 的插件仓根目录（拒绝相对路径） |
| `inspectRemote({ id, mirror, clientVersion, localRoot })` | 并发拉取远程（或本地调试目录）的插件文件做预览校验，暂不落盘 |
| `installRemote({ id, mirror, clientVersion, localRoot })` | 下载并安装远程插件到用户目录 |
| `installPreview(preview)` | 如果已经调过 `inspectRemote` 拿到预览结果，直接用它落盘，省得重复下载一次 |

> 默认的官方线上仓库是 `https://raw.githubusercontent.com/BetterSomething/BetterHeyboxChat-plugins/main/`，`mirror` 可以换成其他 `https` 加速前缀。开启 `localDebug` 或指定了 `localRoot` 时，会直接读本地目录，失败了也不会回退去拉 GitHub。远程代码在确认安装落盘前绝对不会在页面里执行。

---

## 框架自更新（`BHChat.update`）

让框架自己检查并更新客户端里的 BHC 运行时。用户在设置里可以切换跟踪「开发版」或「正式版」（默认跟当前安装的 `BHChat.channel` 一致）。

检查更新时会优先直连 GitHub 官方 Release API / 清单拿可信哈希，直连不通才回退插件市场的加速源；下载安装包时会优先走加速源分段多线程下载（支持 Range 时默认 4 路），下载完必须通过 **64 位 SHA-256** 校验，才会拉起安装器执行重装。

| 方法 | 说明 |
| --- | --- |
| `check({ manual }?)` | 拉取远端清单并比对版本。返回结果里的 `action` 为 `'dialog'`、`'auto'` 或 `'none'`。自动检查失败不会弹报错 |
| `apply(remote)` | 下载校验安装包并拉起 `bhchat-installer.exe --reinstall --yes`，过程中会通过 `self-update-progress` 事件报进度 |
| `ignore(remote)` | 记住当前跳过的通道和版本号，下次不再弹窗或自动装这一版 |
| `isApplying()` | 当前是否正在下载安装更新 |
| `getSettings()` / `setMode(mode)` / `setChannel(channel)` | 读写更新偏好。`mode` 可选 `'notify'`（默认提示）、`'quiet'`（静默）、`'auto'`（自动安装，但正在语音或屏幕共享时会自动改成弹窗提示）；`channel` 可选 `'dev'` / `'release'` |
| `lastResult()` | 返回最近一次检查更新的结果 |

---

## 性能辅助原语（`BHChat.perf`）

框架只提供底层的通用内存与窗口状态接口，具体的省电/清理策略由插件（比如 `perf-tune`）自己决定。配置保存在 `{dataRoot}/perf-tune.json`。

| 方法 | 说明 |
| --- | --- |
| `getStatus()` | 返回 `{ config, applied, needsRestart, window, lastTrim }` |
| `setConfig({ enabled, mode })` | `mode` 为 `'A'` / `'B'` / `'C'`，返回 `{ config, needsRestart }`。注意磁盘缓存上限只能在 Chromium 启动前加，改完可能需要重启 |
| `getWindowState()` | 返回 `{ visible, minimized, focused, ok }`，读取失败时 `ok` 为 `false` |
| `lightReclaim()` | 清理 WebKit 缓存、尝试触发 `gc()`、清 session HTTP 缓存，不影响正在用的功能 |
| `trimWorkingSet()` | 对主进程和渲染进程执行 `EmptyWorkingSet` 归还物理内存，不碰 GPU 和 Utility 进程；内置 5 分钟冷却保护 |
| `getMemory()` | 返回当前应用所有子进程的工作集内存总和（单位 KB）：`{ ok, workingSetKb, processes }` |

> **注意**：千万别在用户正在语音或屏幕共享时调用 `trimWorkingSet()`；框架也不会去做关闭硬件加速、`--single-process` 或 `--in-process-gpu` 之类容易把客户端搞崩的激进参数。

---

## 操作内嵌子页面与 Cookie（`BHChat.guest` / `BHChat.cookies`）

因为同源策略限制，普通插件代码读不到跨域 `<iframe>` 里的网页内容。框架通过主进程帮你提供了一套受控通道，只允许操作白名单域名（`xiaoheihe.cn`、`*.xiaoheihe.cn`、`max-c.com`、`*.max-c.com`）下的 `http(s)` 子 frame，不会动主窗口自己的 `file://` 页面。

### `BHChat.guest`

| 方法 | 说明 |
| --- | --- |
| `watch({ id, hostSuffix, css, js })` | 登记一条注入规则：每当匹配的子 frame 导航或 `dom-ready` 时自动注入。`id` 需符合 `[a-zA-Z][a-zA-Z0-9_-]{0,63}`，`js` 和 `css` 各不超过 65536 字符，重复 `id` 会覆盖。**推荐优先用这个**，免得 SPA 路由切换时赶不上 |
| `unwatch(id)` | 取消登记（之前已经注入进页面的节点不会自动撤回） |
| `list()` | 列出当前窗口里所有允许访问的子 frame：`[{ url, origin }]` |
| `run({ urlIncludes, code })` | 立刻向 URL 包含 `urlIncludes` 的子 frame 执行一段 `code`，返回 `{ ok, ran, results }` |

### `BHChat.cookies`

| 方法 | 说明 |
| --- | --- |
| `get(url?)` | 读取当前 session 里指定 URL 的 Cookie（受上面同一份白名单限制），不传默认读 `https://api.xiaoheihe.cn` |
| `makeEmbeddable({ url })` | 把该 URL 下已有的 Cookie 改成 `SameSite=None; Secure`，**不会把 Cookie 明文返给插件**，只返回 `{ ok, changed }` |

> 客户端主页面跑在 `file://` 协议下，往里嵌 `https://` 网页时，`SameSite=Lax` 的登录态 Cookie 经常带不过去。嵌入前先调一次 `makeEmbeddable` 就能正常带过去。

---

## 官方原生桥接与调试工具

### 官方底层对象转发

| 属性 | 实际指向 |
| --- | --- |
| `BHChat.electron` | `window.electronAPI` |
| `BHChat.overlay` | `window.overlayAPI` |
| `BHChat.steam` | `window.steamAPI` |
| `BHChat.laughter` | `window.laughterAPI` |

里面的具体方法以当前客户端 `window.electronAPI` 实际暴露的为准。不要通过 `nodeRequire` 自己去加载原生 `.node` 模块。

### `BHChat.devtools`

| 方法 | 说明 |
| --- | --- |
| `isEnabled()` | `Promise<boolean>`，是否允许打开开发者工具 |
| `getStatus()` | `Promise<string>`，当前状态说明 |
| `setEnabled(bool)` | 写入或删除 `devtools.disabled` 标记文件；快捷键通常即时响应，完全生效可能需要重启 |
| `open()` | 请求主进程打开 DevTools 窗口 |

---

## 官方货架插件附加的 API

以下接口**不是框架自带的**，只有当用户去插件市场安装并启用了对应的官方插件之后，它们才会出现在 `window.BHChat` 上。除非你的插件明确依赖并检查了它们存在，否则不要直接假设这些接口一定有：

- **房间自定义背景（`custom-room-bg`）**：
  `BHChat.roomBg.get(roomId?)`、`set(url, { opacity, blur })`、`clear(roomId?)`、`getAll()`、`openPanel()`，以及兼容入口 `BHChat.openRoomBgPanel()`
- **杂项修复与语音收藏修复（`misc-fix`）**：
  `BHChat.miscFix.getSettings()`、`getStatus()`、`getCommentStatus()`、`refreshLaughter()`，以及兼容保留的 `BHChat.laughterFav.refresh()`、`getStatus()`、`getSettings()`
- **屏幕共享弹幕（`screen-share-danmaku`）**：
  `BHChat.screenShareDanmaku.send(text)`、`getStatus()`、`getSettings()`
- **屏蔽客户端自动更新（`block-update`）**：
  `BHChat.blockUpdate.getSettings()`、`getStatus()`、`ensurePatch()`
- **官方房间装饰实验（`official-room-deco`）**：
  `BHChat.officialRoomDeco.snapshot()`、`upload(file)`、`decorate(patch?)`、`applying()`（注：1.59.0 起官方删了进度查询接口，此时 `applying()` 会返回带 `degraded: true` 与 `reason` 的房间状态近似值，不会直接报错）
- **导出登录凭据（`export-credentials`）**：
  `BHChat.exportCredentials.snapshot()`（敏感信息，**严禁**写入仓库或发给他人）
- **性能优化策略（`perf-tune`）**：
  `BHChat.perfTune.getSettings()`、`getStatus()`
- **本地开发 MCP 桥（`heybox-dev-mcp`）**：
  `BHChat.heyboxDevMcp.getStatus()`、`start()`、`stop()`（只监听本机 `127.0.0.1`，**严禁**把握手 token / pkey 提交到仓库）

---

## 常见踩坑提醒

- `BHChat.on`、`BHChat.onReady` 的回调报错会被框架兜住并打印日志，但异步代码里的错误还是自己 `try/catch` 最安全。
- `BHChat.watch` 和 `BHChat.mapState` 在客户端刚启动、Vuex Store 还没准备好时会返回空或降级，别假设插件一加载就一定拿得到 `cur_room_data`。
- 设置组件必须写 `render(h)`，写 `template` 必空白。
- Webpack 模块数字 ID 每个版本都可能变，不要写死；真要探测官方内部模块，先检查你需要的方法或属性是不是函数（例如 `typeof api.DC === 'function'`），没有就走降级逻辑。
