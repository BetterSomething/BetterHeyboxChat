/**
 * BetterHeyboxChat 渲染进程入口
 * 依赖 index.html 中先于本脚本同步加载的 webpack-hook.js
 */
(function () {
  'use strict';

  var VERSION_SCRIPT = '../betterheyboxchat/lib/version.js';
  var RUNTIME_SCRIPT = '../betterheyboxchat/runtime.js';
  var STORAGE_SCRIPT = '../betterheyboxchat/lib/storage.js';
  var SESSION_SCRIPT = '../betterheyboxchat/lib/session-restore.js';
  var ONBOARD_SCRIPT = '../betterheyboxchat/lib/onboard.js';
  var INDICATOR_SCRIPT = '../betterheyboxchat/indicator.js';
  var PLUGINS_MANIFEST = '../betterheyboxchat/plugins.json';

  function loadScript(src) {
    return new Promise(function (resolve) {
      var syncErr = null;
      function onWindowError(ev) {
        if (!ev) return;
        var file = String(ev.filename || '');
        var tail = String(src || '').replace(/^(?:\.\.\/|\.\/)+/, '');
        if (!file || (tail && file.indexOf(tail) !== -1)) {
          syncErr = ev.error || ev.message || new Error('Script execution error: ' + src);
        }
      }
      var script = document.createElement('script');
      script.src = src;
      script.onload = function () {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('error', onWindowError);
        }
        if (syncErr) {
          console.error('[BetterHeyboxChat] script execution failed:', src, syncErr);
          resolve(false);
          return;
        }
        resolve(true);
      };
      script.onerror = function () {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('error', onWindowError);
        }
        console.warn('[BetterHeyboxChat] Failed to load script:', src);
        resolve(false);
      };
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('error', onWindowError);
      }
      try {
        document.head.appendChild(script);
      } catch (err) {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('error', onWindowError);
        }
        console.error('[BetterHeyboxChat] script append failed:', src, err);
        resolve(false);
      }
    });
  }

  function injectCSS(cssText, pluginId) {
    if (window.BHChat && typeof window.BHChat.injectCSS === 'function') {
      var injected = window.BHChat.injectCSS(cssText, pluginId);
      if (injected && pluginId && typeof injected.setAttribute === 'function') {
        injected.setAttribute('data-bhchat-plugin', String(pluginId));
      }
      return injected;
    }
    var style = document.createElement('style');
    style.setAttribute('data-bhchat', 'injected');
    if (pluginId) {
      style.setAttribute('data-bhchat-plugin', String(pluginId));
    }
    style.textContent = cssText;
    document.head.appendChild(style);
    return style;
  }

  function injectTextScript(code, id) {
    var syncErr = null;
    function onWindowError(ev) {
      syncErr = (ev && (ev.error || ev.message)) || new Error('Inline plugin script error');
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('error', onWindowError);
    }
    try {
      var script = document.createElement('script');
      script.text = code;
      if (id) {
        script.setAttribute('data-bhchat-plugin', String(id));
      }
      document.head.appendChild(script);
    } catch (err) {
      syncErr = err;
    } finally {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('error', onWindowError);
      }
    }
    if (syncErr) {
      console.error('[BetterHeyboxChat] user plugin script failed:', id, syncErr);
      return false;
    }
    return true;
  }

  function loadBundledPlugin(plugin) {
    if (!plugin || !plugin.id) return Promise.resolve();
    try {
      window.BHChat._registerPlugin(plugin, false);
      if (window.BHChat.isPluginEnabled && !window.BHChat.isPluginEnabled(plugin.id)) {
        console.log('[BetterHeyboxChat] plugin disabled, skip:', plugin.id);
        return Promise.resolve();
      }
    } catch (err) {
      console.error('[BetterHeyboxChat] bundled plugin register failed:', plugin && plugin.id, err);
      return Promise.resolve();
    }

    var stylePromise = plugin.style
      ? fetch('../betterheyboxchat/plugins/' + plugin.id + '/' + plugin.style)
          .then(function (res) {
            if (!res.ok) throw new Error('style not found: ' + plugin.style);
            return res.text();
          })
          .then(function (cssText) {
            if (cssText) injectCSS(cssText, plugin.id);
          })
          .catch(function (err) {
            console.error('[BetterHeyboxChat] bundled plugin style failed:', plugin.id, err);
          })
      : Promise.resolve();

    var entry = plugin.entry || 'index.js';
    return stylePromise
      .then(function () {
        return loadScript('../betterheyboxchat/plugins/' + plugin.id + '/' + entry);
      })
      .then(function (ok) {
        if (!ok) {
          console.error('[BetterHeyboxChat] bundled plugin entry failed:', plugin.id);
        }
        window.BHChat._registerPlugin(plugin, !!ok);
      })
      .catch(function (err) {
        console.error('[BetterHeyboxChat] bundled plugin load failed:', plugin.id, err);
        window.BHChat._registerPlugin(plugin, false);
      });
  }

  function loadBundledPlugins() {
    return fetch(PLUGINS_MANIFEST)
      .then(function (res) {
        if (!res.ok) throw new Error('plugins.json not found (' + res.status + ')');
        return res.json();
      })
      .then(function (plugins) {
        if (!Array.isArray(plugins)) return;
        return Promise.all(
          plugins.map(function (plugin) {
            return loadBundledPlugin(plugin).catch(function (err) {
              console.error('[BetterHeyboxChat] bundled plugin error:', plugin && plugin.id, err);
            });
          }),
        );
      })
      .catch(function (err) {
        console.error('[BetterHeyboxChat] plugins.json load failed:', err);
      });
  }

  function loadUserPlugins() {
    var api = window.bhchatPreload && window.bhchatPreload.plugins;
    if (!api || typeof api.listUserPlugins !== 'function') {
      return Promise.resolve();
    }
    var list = [];
    try {
      list = api.listUserPlugins() || [];
    } catch (err) {
      console.error('[BetterHeyboxChat] listUserPlugins failed:', err);
      return Promise.resolve();
    }
    list.forEach(function (plugin) {
      if (!plugin || !plugin.id) return;
      plugin.source = 'user';
      if (window.BHChat.getPlugin && window.BHChat.getPlugin(plugin.id)) {
        console.warn('[BetterHeyboxChat] skip user plugin, id 与内置冲突:', plugin.id);
        return;
      }
      window.BHChat._registerPlugin(plugin, false);
      if (window.BHChat.isPluginEnabled && !window.BHChat.isPluginEnabled(plugin.id)) {
        console.log('[BetterHeyboxChat] user plugin disabled, skip:', plugin.id);
        return;
      }
      var code = '';
      try {
        code = api.readUserFile(plugin.id, plugin.entry || 'index.js');
      } catch (readErr) {
        console.error('[BetterHeyboxChat] user plugin read failed:', plugin.id, readErr);
        return;
      }
      if (!code) {
        console.warn('[BetterHeyboxChat] user plugin missing entry:', plugin.id);
        return;
      }
      var ok = injectTextScript(typeof code === 'string' ? code : String(code), plugin.id);
      if (plugin.style) {
        try {
          var css = api.readUserFile(plugin.id, plugin.style);
          if (css) injectCSS(String(css), plugin.id);
        } catch (cssErr) {
          console.error('[BetterHeyboxChat] user plugin style failed:', plugin.id, cssErr);
        }
      }
      window.BHChat._registerPlugin(plugin, ok);
    });
    return Promise.resolve();
  }

  function boot() {
    if (!window.__bhchat_webpack_hook__) {
      console.error('[BetterHeyboxChat] webpack hook missing — check patch order');
    }

    loadScript(VERSION_SCRIPT)
      .then(function () {
        return loadScript(STORAGE_SCRIPT);
      })
      .then(function () {
        return loadScript(INDICATOR_SCRIPT);
      })
      .then(function () {
        if (window.__bhchat_bootstrap_patch__) {
          window.__bhchat_bootstrap_patch__();
        }
        return loadScript(RUNTIME_SCRIPT);
      })
      .then(function () {
        if (!window.BHChat) {
          throw new Error('BHChat runtime missing after load');
        }
        return loadScript(SESSION_SCRIPT).catch(function (err) {
          console.warn('[BetterHeyboxChat] session restore skipped:', err);
        });
      })
      .then(function () {
        if (window.BHChat._loadEnabledMap) {
          return Promise.resolve(window.BHChat._loadEnabledMap()).catch(function (err) {
            console.error('[BetterHeyboxChat] loadEnabledMap failed:', err);
          });
        }
      })
      .then(function () {
        return loadBundledPlugins();
      })
      .then(function () {
        return loadUserPlugins().catch(function (err) {
          console.error('[BetterHeyboxChat] user plugins load failed:', err);
        });
      })
      .then(function () {
        return loadScript(ONBOARD_SCRIPT).catch(function (err) {
          console.warn('[BetterHeyboxChat] onboard skipped:', err);
        });
      })
      .then(function () {
        window.BHChat._ready();
        console.log('[BetterHeyboxChat] loaded v' + window.BHChat.version);
      })
      .catch(function (err) {
        console.error('[BetterHeyboxChat] boot failed:', err);
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
