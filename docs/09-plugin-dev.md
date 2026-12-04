# 插件开发指南

这篇文档是给想自己动手写插件的开发者看的。写的过程中需要查具体接口参数，去看 [BHChat API 参考](./08-plugin-api.md)；想了解框架底层是怎么注入客户端的，可以看 [系统架构](./04-architecture.md)。用 AI 编程助手写插件时，可以把仓库里的 [bhc-plugin-dev Skill](../bhc-plugin-dev-skill/SKILL.md) 直接挂进去。

---

## 先了解运行环境

开始写代码之前，记住这四个前提能帮你少踩一半坑：

| 项目 | 实际情况 |
| --- | --- |
| 支持的客户端 | 黑盒语音 **1.56.0 及以上**（不设上限，新版本原则上直接兼容，详见下方「版本兼容」） |
| 前端技术栈 | **Vue 2.7（runtime-only）** + Vuex + Webpack |
| 插件运行位置 | 跑在**渲染进程**里；不要去改主进程或官方安装包里的二进制文件 |
| 调试手段 | 装好框架后在客户端按 `F12` / `Ctrl+Shift+I` 打开控制台；右下角有 **BHC vx.x.x** 角标说明运行时已正常加载 |

如果你同时也在修改框架本身的代码（`runtime/`）：
- **图形安装器**：改完直接用 **Debug 版安装器**重装一次就行，不用每次都 `cargo build`（Release 版才把 `runtime/` 打进了 exe）。
- **命令行工具**：先跑 `pnpm build` 同步文件，再跑 `pnpm bhchat install --yes`（需要管理员权限，且不会自动帮你重启客户端）。

---

## 从零写一个最小插件

### 1. 插件目录放哪

框架本身**只内置了一个插件市场**（`runtime/plugins/marketplace/`）。所有功能插件、示例插件和第三方投稿，都放在独立的插件仓库 [BetterHeyboxChat-plugins](https://github.com/BetterSomething/BetterHeyboxChat-plugins) 里，不要把新插件塞进框架仓库的 `runtime/plugins/`。

一个插件通常只需要两三个文件：

```text
my-plugin/
  manifest.json      # 必填：插件信息和入口配置
  index.js           # 必填：入口脚本
  style.css          # 可选：样式文件，填进 manifest.style 后框架会自动注入
```

### 2. 写好 `manifest.json`

```json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "1.0.0",
  "author": "你的名字",
  "repository": "https://github.com/you/my-plugin",
  "desc": "一句话说明这个插件能干嘛（纯文本，最多 100 字）",
  "minClientVersion": "1.56.0",
  "enabled": true,
  "entry": "index.js"
}
```

写清单时注意这几条：
- `id` 必须和你的插件文件夹名字完全一致。
- `desc` 最多 100 字，只能写纯文本，不要塞 HTML 标签（设置页会过滤掉）。
- `repository` 只能填 `http://` 或 `https://` 链接，用户可以在设置页点开。
- `enabled` 只是首次安装时的默认开关；用户后续在设置里关掉后，会优先按用户的选择来。
- `minClientVersion` 是**最低**兼容版本，不是“只支持这一个版本”。只要用到了基础接口，保持 `"1.56.0"` 就行，不要随手填成最新客户端版本号，免得老版本用户装不上。
- 如果你的插件拆了多个 JS 文件，把额外文件写进 `files` 数组（或配合打包/合并），不要在代码里写死 `../betterheyboxchat/plugins/...` 这种相对路径，因为用户插件其实放在 `{dataRoot}/plugins/`。

### 3. 写好 `index.js`

下面这个例子会在客户端加载完成后注入一行样式，并在设置页里注册一个属于自己的设置面板：

```javascript
(function () {
  'use strict';

  function activate() {
    BHChat.injectCSS('.my-plugin-mark { outline: 1px dashed #6ee7b7; }');

    BHChat.registerPanel({
      id: 'my-plugin', // 必须和 manifest.json 里的 id 一致，列表才会显示「设置 ›」按钮
      title: '我的插件',
      component: {
        render: function (h) {
          return h('div', [
            h('div', { class: 'cell-title' }, '我的插件'),
            h('p', { class: 'text-tx-2 text-[13px]' }, '当前框架版本：' + BHChat.version),
          ]);
        },
      },
    });
  }

  BHChat.onReady(activate);
})();
```

写脚本和设置页时有四个容易忽略的规矩：
1. **用立即执行函数（IIFE）包起来**，加上 `'use strict'`，不要把临时变量直接挂到 `window` 上污染全局。
2. **通过 `BHChat.onReady(activate)` 启动**，这样能保证运行时已经初始化好。
3. **设置组件必须写 `render(h)`**：官方打包出来的 Vue 是 runtime-only 版本，没有模板编译器。你如果写 `template: '<div>...</div>'`，点开设置页只会看到一片空白。
4. **复用内置样式类**：列表项用 `bhchat-list` + `row`，开关用 `bhchat-switch`，按钮用 `bhchat-btn` / `bhchat-btn-primary`，输入框用 `bhchat-native-input`，滑块用 `bhchat-native-range`。这样长相跟框架自带设置页完全一致，别把按钮或开关硬写成纯文本行。

---

## 常用开发套路

### 监听房间或官方状态变化

**千万不要自己写 `setInterval` 轮询 Vuex**。直接用框架提供的 `BHChat.watch`，它会在底层优先走 Vuex 的响应式监听（store 还没挂载时会暂时退化成 500ms 检查一次，挂载后自动切回响应式）。

因为 `watch` 默认只在**变化时**才触发，启动时记得手动先读一次当前状态：

```javascript
function getCurrentRoom() {
  return BHChat.mapState(['cur_room_data']).cur_room_data || null;
}

function handleRoomChange(room) {
  console.log(room ? '当前在房间：' + room.room_id : '当前不在房间里');
}

function activate() {
  handleRoomChange(getCurrentRoom());
  BHChat.watch(getCurrentRoom, handleRoomChange);
}
```

### 保存插件自己的配置

一定要用 `BHChat.storage.ns('你的插件id')`，它会自动在所有 key 前面加上 `bhchat.plugin.<id>.` 前缀，避免跟框架自己的存储键（比如 `bhchat.plugins.enabled`）撞车：

```javascript
var store = BHChat.storage.ns('my-plugin');

await store.set('volume', 0.8);
var volume = await store.get('volume'); // 返回 0.8，不存在时返回 null
await store.del('volume');
```

### 启停和重启生效怎么处理

用户在「设置 → BetterHeyboxChat → 已安装插件」里关闭某个插件时，框架只会记录开关状态，**不会**把当前正在跑的脚本强行从内存里删掉。

- 用 `BHChat.listPlugins()` 可以看到每个插件的 `enabled`（用户是否开启）和 `loaded`（本次启动有没有加载它）。只要 `enabled !== loaded`，框架就会在顶部提示用户需要重启。
- 如果你的插件需要提示或主动重启生效，直接调用 `BHChat.restart()`。它会先把用户当前所在的页面和语音频道记下来再重启客户端，重启后尽量帮你自动恢复现场。
- 除非你非常清楚自己在做什么，否则不用在插件里再自己写一套“关掉开关就热卸载所有 DOM”的复杂逻辑，老老实实让框架提示重启更稳。

### 主动打开设置页

```javascript
BHChat.openSettings('betterheyboxchat'); // 打开设置并切到 BHC 主页
BHChat.openPanel('marketplace');        // 打开设置并直接跳到插件市场
BHChat.openPanel('my-plugin');          // 打开设置并直接钻进你自己的插件面板
```

---

## 本地调试与发布

### 不用推 GitHub，直接在客户端里本地调试

1. 准备一个包含 `registry.json` 的本地插件仓库目录（可以直接克隆 [BetterHeyboxChat-plugins](https://github.com/BetterSomething/BetterHeyboxChat-plugins)）。
2. 在客户端打开 **设置 → BetterHeyboxChat → 插件市场**，打开**「本地调试」**开关，把路径指向你的本地仓库根目录。
3. 在市场里刷新并安装你的插件——它依然会被复制到用户数据目录（默认 `%APPDATA%\BetterHeyboxChat\plugins\<id>\`），改完代码后在市场里点更新/重装并重启客户端即可测试。关掉开关就切回线上仓库。
4. 也可以直接用市场里的「导入本地插件」导入 zip 包或单个插件文件夹。

### 上线前自查清单

1. 重装完能看到右下角有 `BHC vx.x.x` 角标（如果没关掉显示）。
2. 设置侧栏里能看到 `BetterHeyboxChat`（通常在「隐私设置」和「语音和屏幕共享」之间）。
3. 按 `F12` 看控制台，没有 `[BetterHeyboxChat] boot failed` 这类启动报错。
4. 已安装插件列表里你的插件旁边出现了「设置 ›」按钮；点进去能正常显示面板，点「← 返回插件列表」能正常退回。
5. 把你的插件开关关掉并点击「立即重启客户端」，重启后面板消失，脚本也不再执行。

### 投稿到插件市场

第三方插件请提交 PR 到独立仓 [BetterHeyboxChat-plugins](https://github.com/BetterSomething/BetterHeyboxChat-plugins)，不要往主框架仓库提 PR：

```text
BetterHeyboxChat-plugins/
  registry.json          # 插件市场总目录，客户端每次只拉这一个文件
  your-plugin/
    manifest.json
    index.js
```

你只需要把插件目录放进去，并在 `registry.json` 的 `plugins` 数组里加上你的插件条目（`id` 和目录名保持一致）就行。客户端安装时会自动按清单去拉目录里的 `manifest.json`、`entry`、`style` 和 `files`。

---

## 版本兼容

BetterHeyboxChat 的安装器和加载器只规定了**最低支持版本 1.56.0**（代码里对应常量 `MIN_SUPPORTED_CLIENT_VERSION`），**不设最高版本限制**。官方客户端发新版后，只要版本号不低于 1.56.0，框架不用发版也能直接识别并安装。

为了让一份插件能在所有受支持版本上跑通，请遵守两条方向不同的兼容习惯：

| 方向 | 意思是 | 应该怎么做 |
| --- | --- | --- |
| 向后兼容 | 用最新客户端接口写的新插件，在 1.56.0 上也不能崩 | 调用官方新出的 API、DOM 节点或 `$rtc` 方法前，先 `typeof` 或判空检查；没有就降级处理或给出提示，别假设一定存在。 |
| 向前兼容 | 以前写的插件，官方发了新版本后尽量还能跑 | `manifest.json` 里的 `minClientVersion` 只写你真正依赖的最低版本；有新版客户端时重点检查选择器、Vuex mutation 和探测到的内部导出有没有被官方改名或删掉。 |

再补几条硬性约定：

1. **优先走 `BHChat` 稳定接口**：像读状态（`mapState` / `watch`）、读写配置（`storage`）、跨版本弹窗等，能用 `BHChat` 就别直接去撬内部对象，更不要在插件里写死 `__bhchat_require__(数字)`。
2. **必须碰官方模块时先探测、能降级**：官方有时会删掉老版本才有的导出（比如 1.59.0 就删了房间装饰模块里的 `lI` 接口）。碰到这种外部依赖，拿不到就返回降级结果，别一上来就 `reject` 把整个功能卡死。
3. **Electron 版本有跨代差异**：1.56.0 是 Electron 33，1.57.0 及之后升到了 Electron 43.4.1。不要去依赖某个 Electron 小版本的怪癖或冷门行为。
4. **文档里怎么写兼容范围**：统一写「支持黑盒语音 1.56.0 及以上」，不要写死「仅支持 1.xx.x」。如果某个小功能在低版本或高版本缺失，写明「该版本缺少某能力，已自动降级」即可。
5. **官方更新客户端后怎么办**：如果官方只是原地小文件热修，主进程桥接会在下次启动时自动补回被覆盖的注入；如果官方整包替换了 `versions/<新版本>/` 目录，只需要重新运行一次安装器即可恢复 BHC。框架本身不需要改版本号上限，插件如果出问题只修对应的插件。

---

## 绝对不要踩的红线

- **别改 `ELECTRON_ENV`**：把它改成 `local` 会让正式版客户端去拉本地调试前端，结果就是整窗灰屏。
- **别 Proxy 或替换 `electron.BrowserWindow`**：容易和官方窗口管理、覆盖层或生命周期逻辑打架。
- **别在 Webpack 模块未就绪时强行 `__webpack_require__`**：会把不完整的模块写死进缓存，导致官方设置弹窗打不开。也不要把模块数字 ID 写死成唯一入口。
- **别 hook TRTC / 火山 RTC 音频管线**：语音底层非常敏感，乱 hook 轻则没声音重则闪退或被风控。
- **别伪造服务端协议、破解付费/权限校验、或修改 Overlay DLL**。
- **别把异常直接抛出去不管**：未捕获的异常可能会被官方的 Sentry 收集走。插件自己的逻辑务必包在 `try/catch` 里（`BHChat.on` / `BHChat.watch` 的回调框架已经帮你兜了一层，但异步逻辑还是要自己注意）。

---

## 从现有插件抄作业

想快速上手，最快的方式是去 [BetterHeyboxChat-plugins](https://github.com/BetterSomething/BetterHeyboxChat-plugins) 仓库直接复制 `custom-room-bg` 目录改着玩。不同场景也可以参考下面几个官方插件的做法：

- **`custom-room-bg`**：最标准的入门模板。展示了怎么用 `BHChat.watch` 盯住当前房间、怎么用 `registerPanel` 写配置表单，以及怎么在 `BHChat` 上挂插件自己的公开命令。
- **`channel-tts`**：想读聊天室新消息、或者用浏览器自带语音合成（`speechSynthesis`）做播报，可以参考它怎么从官方 EventBus 订阅消息。
- **`screen-share-danmaku`**：想往官方特定区域（如屏幕共享画面、操作栏）动态挂载悬浮层或画中画 UI，可以参考它的 DOM 挂载和状态判断方式。
- **`perf-tune`**：想配合框架做内存和性能策略，可以参考它怎么把策略留在插件里、把特权操作交给 `BHChat.perf` 和状态栏显示。
- **`block-update`**：想了解怎么配合主进程（`main-bridge.js`）拦截特定网络请求以及怎么在设置里触发 `BHChat.patch.ensure()`。
- **`heybox-dev-mcp`**：想做本地开发辅助工具（本地 HTTP 桥接、读取脱敏状态等），可以参考它的架构方式；搭配它目录里的 [MCP Skill](https://github.com/BetterSomething/BetterHeyboxChat-plugins/blob/main/heybox-dev-mcp/SKILL.md)，还能直接让支持通用 MCP 的 Agent 调试运行中的客户端。
