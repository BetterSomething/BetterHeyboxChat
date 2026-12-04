---
name: bhc-plugin-dev
description: Use when creating, editing, debugging, or reviewing BetterHeyboxChat (BHC) plugins, manifest.json files, Vue 2 render settings panels, BHChat API integrations, or cross-version webpack module probes
---

# BetterHeyboxChat Plugin Development

## Overview

BetterHeyboxChat (BHC) plugins run inside the HeyboxChat renderer process (Electron + **Vue 2.7 runtime-only** + Vuex + Webpack). Every plugin must support HeyboxChat **1.56.0 and above** (no upper cap; 1.56.0 uses Electron 33, 1.57.0+ uses Electron 43.4.1) using stable `BHChat` APIs and graceful degradation.

## Hard Rules (Never Violate)

- **Settings UI MUST use `render(h)`**: Official Vue is runtime-only (no template compiler); `template: '...'` renders blank.
- **Never hardcode webpack numeric IDs as sole entry**: IDs change across client builds. Use `BHChat` APIs first; when internal modules are required, probe via `window.__bhchat_resolve_id__(key)` or feature markers + `typeof fn === 'function'` checks, and degrade gracefully if missing.
- **Never block/break runtime invariants**: Never set `ELECTRON_ENV=local`, never proxy `BrowserWindow`, never call `__webpack_require__` before modules are ready, never hook TRTC/VolcEngine RTC audio pipelines, and never leak `pkey`/cookies/tokens.
- **Protect third-party & unlisted plugins**: Never modify contributed third-party plugins (such as `md3-skin`) unasked, and never reference private/unlisted plugins in `registry.json`, public docs, or examples.
- **Clean up temporary tests**: In `BetterHeyboxChat-plugins`, delete any one-off test/probe scripts after verification unless updating an existing suite in `tests/`.

## Plugin Structure & `manifest.json`

Place user/official plugins in `BetterHeyboxChat-plugins/<plugin-id>/` (never inside `BetterHeyboxChat/runtime/plugins/`, which only holds `marketplace`).

```json
{
  "id": "my-plugin",
  "name": "插件名称",
  "version": "1.0.0",
  "author": "Author",
  "repository": "https://github.com/BetterSomething/BetterHeyboxChat-plugins",
  "desc": "不超过 100 字的纯文本简介（禁止 HTML 标签）",
  "minClientVersion": "1.56.0",
  "enabled": true,
  "entry": "index.js"
}
```

- `id` must match folder name and `/^[a-z0-9]+(-[a-z0-9]+)*$/`.
- Keep `minClientVersion` at `"1.56.0"` unless an API strictly requires newer versions.
- Optional fields: `"style": "style.css"`, `"files": ["helper.js"]` (read extra files via `bhchatPreload.plugins.readUserFile(id, rel)` — never hardcode `../betterheyboxchat/...` paths).
- When adding/updating a public plugin in `BetterHeyboxChat-plugins`, also update root `registry.json` (`id`, `name`, `version`, `author`, `desc`, `minClientVersion`).

## `BHChat` API Quick Reference

| Need | API | Notes |
| --- | --- | --- |
| Boot hook | `BHChat.onReady(fn)` | Fires immediately via microtask if already ready |
| Storage | `BHChat.storage.ns(id)` | `.get(k)`, `.set(k, v)`, `.del(k)` — avoids key collisions |
| Vuex read | `BHChat.mapState(keys?)` / `BHChat.getStore()` | Returns `{}`/`null` before Store mounts |
| Vuex watch | `BHChat.watch(getter, cb)` | Does NOT fire initially; call once on init. Never `setInterval` poll Vuex |
| Settings UI | `BHChat.registerPanel({ id, title, component })` | `id` must equal `manifest.id`; component must define `render(h)` |
| Lifecycle | `BHChat.on('plugin-enabled-changed', fn)` | Stop timers/ports/observers when `ev.id === id && (ev.enabled === false \|\| ev.uninstalled)` |
| Styling | `manifest.style` or `BHChat.injectCSS(css, id)` | Reuse built-in classes (below) |
| Subframes | `BHChat.guest.watch(...)` / `BHChat.cookies.makeEmbeddable(...)` | Whitelisted `xiaoheihe.cn` / `max-c.com` iframes only |
| Restart | `BHChat.hasPendingRestart()` / `BHChat.restart()` | Saves route & voice state before restart |

Built-in panel CSS classes: `cell-title`, `bhchat-list` + `row`, `bhchat-row-text`, `bhchat-row-sub`, `bhchat-row-actions`, `bhchat-switch` (+ `.on` > `.bhchat-switch-core`), `bhchat-btn` (`bhchat-btn-primary` / `bhchat-btn-secondary` / `bhchat-btn-danger` / `bhchat-btn-compact`), `bhchat-native-input`, `bhchat-native-select`, `bhchat-native-range`, `bhchat-actions`, `bhchat-hint`.

## Minimal `index.js` Pattern

```javascript
(function () {
  'use strict';

  var PLUGIN_ID = 'my-plugin';
  var store = null;
  var timer = null;
  var unwatch = null;

  function stopSideEffects() {
    if (timer) { clearInterval(timer); timer = null; }
    if (typeof unwatch === 'function') { unwatch(); unwatch = null; }
  }

  function activate() {
    store = BHChat.storage && BHChat.storage.ns ? BHChat.storage.ns(PLUGIN_ID) : null;

    BHChat.on('plugin-enabled-changed', function (ev) {
      if (!ev || ev.id !== PLUGIN_ID) return;
      if (ev.enabled === false || ev.uninstalled) stopSideEffects();
    });

    BHChat.registerPanel({
      id: PLUGIN_ID,
      title: '我的插件',
      component: {
        data: function () { return { enabled: true }; },
        render: function (h) {
          return h('div', [
            h('div', { class: 'cell-title' }, '我的插件'),
            h('div', { class: 'bhchat-hint' }, 'BHC ' + BHChat.version + ' · 客户端 ' + BHChat.clientVersion),
          ]);
        },
      },
    });
  }

  BHChat.onReady(activate);
})();
```

## Verification & Local Debug

1. **Syntax & VM unit test**: Test plugin logic in Node `vm` with mocked `window.BHChat` and `node --test`.
2. **Local Marketplace debug**: In HeyboxChat **设置 → BetterHeyboxChat → 插件市场**, enable **本地调试** pointing to `BetterHeyboxChat-plugins`, update/reinstall plugin, and restart client.
3. **Runtime inspection**: Use `heybox-dev-mcp` (`bhc-dev-mcp` skill) — verify `heybox_plugins` (`enabled` & `loaded`), `heybox_console` (no uncaught errors), and `heybox_dom`.

## Common Mistakes

| Mistake | Fix |
| --- | --- |
| Blank settings panel | Replace `template` with Vue 2 `render(h)` |
| Plugin leaks timers/ports after disable | Listen to `plugin-enabled-changed` and tear down resources |
| Hardcoded webpack ID breaks on client update | Search with `heybox_webpack_search`, check export types, degrade gracefully |
| Unhandled promise rejection sent to Sentry | Wrap async logic in `try/catch` or `.catch(...)` |
| `desc` truncated or rejected | Keep `manifest.desc` plain text under 100 characters, sync with `registry.json` |
