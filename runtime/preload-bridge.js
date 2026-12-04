/**
 * BetterHeyboxChat Preload Bridge
 * 在 preload 上下文中执行，可访问 Node.js 与 ipcRenderer。
 * 禁止改写 env.js：ELECTRON_ENV=local 会让正式包去拉调试前端，主界面变灰。
 */
(function () {
  'use strict';

  var fs = require('fs');
  var path = require('path');
  var ipcRenderer = require('electron').ipcRenderer;

  var DEVTOOLS_FLAG = path.join(__dirname, 'devtools.disabled');
  var STORAGE_KEY = 'bhchat.devtools.enabled';
  var PREVIEW_CACHE_MAX = 32;
  var previewCache = new Map();

  function stashPreview(res) {
    if (!res || !res.ok || !res.files) return res;
    var token =
      'pv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    if (previewCache.size >= PREVIEW_CACHE_MAX) {
      var oldest = previewCache.keys().next();
      if (oldest && !oldest.done) {
        previewCache.delete(oldest.value);
      }
    }
    previewCache.set(token, res);
    var out = {};
    Object.keys(res).forEach(function (k) {
      if (k === 'files' || k === 'prefix') return;
      out[k] = res[k];
    });
    var fileKeys = Object.keys(res.files || {});
    var totalBytes = typeof res.totalBytes === 'number' ? res.totalBytes : 0;
    if (typeof res.totalBytes !== 'number') {
      for (var i = 0; i < fileKeys.length; i++) {
        var b = res.files[fileKeys[i]];
        totalBytes += b ? b.length || Buffer.byteLength(String(b)) : 0;
      }
    }
    out.ok = true;
    out.manifest = res.manifest;
    out.fileCount = typeof res.fileCount === 'number' ? res.fileCount : fileKeys.length;
    out.totalBytes = totalBytes;
    out.source = res.source;
    out.root = res.root != null ? res.root : '';
    out.previewToken = token;
    delete out.files;
    delete out.prefix;
    return out;
  }

  function persistEnabled(enabled) {
    var json = JSON.stringify(!!enabled);
    if (global.electronAPI && global.electronAPI.setData) {
      return global.electronAPI.setData(STORAGE_KEY, json);
    }
    return Promise.resolve();
  }

  function readEnabled() {
    if (global.electronAPI && global.electronAPI.getData) {
      return global.electronAPI.getData(STORAGE_KEY).then(function (raw) {
        if (raw == null || raw === '') return null;
        try {
          var value = typeof raw === 'string' ? JSON.parse(raw) : raw;
          return !!value;
        } catch (err) {
          return null;
        }
      });
    }
    return Promise.resolve(null);
  }

  function writeDevToolsFlag(enabled) {
    if (enabled) {
      if (fs.existsSync(DEVTOOLS_FLAG)) fs.unlinkSync(DEVTOOLS_FLAG);
    } else {
      fs.writeFileSync(DEVTOOLS_FLAG, '1', 'utf8');
    }
  }

  function setNativeDevToolsEnabled(enabled) {
    var writeErr = null;
    try {
      writeDevToolsFlag(enabled);
    } catch (err) {
      writeErr = err;
      console.warn('[BetterHeyboxChat] set DevTools flag failed:', err);
    }
    if (writeErr) {
      var actualEnabled = true;
      try {
        actualEnabled = !fs.existsSync(DEVTOOLS_FLAG);
      } catch (statErr) {}
      var errMsg = (writeErr && writeErr.message) || String(writeErr);
      return Promise.resolve({
        enabled: actualEnabled,
        restarted: false,
        error: errMsg,
        message: '设置原生 DevTools 状态失败：' + errMsg,
      });
    }
    return persistEnabled(enabled).then(function () {
      var actual = true;
      try {
        actual = !fs.existsSync(DEVTOOLS_FLAG);
      } catch (statErr) {
        actual = !!enabled;
      }
      return {
        enabled: actual,
        restarted: false,
        message: actual
          ? '已启用。按 F12 或 Ctrl+Shift+I 打开原生 DevTools。'
          : '已关闭原生 DevTools 快捷键。重启后完全生效。',
      };
    });
  }

  function isNativeDevToolsEnabled() {
    return readEnabled().then(function (stored) {
      if (stored != null) return stored;
      return !fs.existsSync(DEVTOOLS_FLAG);
    });
  }

  function getNativeDevToolsStatus() {
    return isNativeDevToolsEnabled().then(function (enabled) {
      return enabled
        ? '已启用。按 F12 或 Ctrl+Shift+I 打开原生 DevTools。'
        : '未启用原生 DevTools。';
    });
  }

  function openNativeDevTools() {
    return isNativeDevToolsEnabled().then(function (enabled) {
      if (!enabled) {
        return { ok: false, message: '原生 DevTools 已关闭，请先在设置中启用。' };
      }
      try {
        ipcRenderer.send('bhchat:open-devtools');
        return { ok: true, message: '已请求打开 DevTools。也可按 F12 / Ctrl+Shift+I。' };
      } catch (err) {
        return { ok: false, message: '无法发送打开 DevTools 请求。' };
      }
    });
  }

  var lastUpdateProgress = { received: 0, total: 0, threads: 1 };
  var pluginStore = require('./lib/plugin-store.js');
  var patchGuard = require('./lib/patch-guard.js');
  var selfUpdate = require('./lib/self-update.js');
  var mirrorRace = require('./lib/mirror-race.js');
  var APP_DIR = path.join(__dirname, '..');
  var build = { version: 'dev', channel: 'dev', commit: 'unknown' };
  try {
    build = require('./lib/version.js');
  } catch (err) {
    /* 未跑 resolve-version 时保持 dev */
  }

  window.bhchatPreload = {
    version: build.version || 'dev',
    channel: build.channel || 'dev',
    commit: build.commit || 'unknown',
    ready: true,
    devtools: {
      isEnabled: isNativeDevToolsEnabled,
      getStatus: getNativeDevToolsStatus,
      setEnabled: setNativeDevToolsEnabled,
      open: openNativeDevTools,
    },
    plugins: {
      dataRoot: function () {
        return pluginStore.getDataRoot();
      },
      listUserPlugins: function () {
        return pluginStore.listUserPlugins();
      },
      inspectZipPath: function (p) {
        return stashPreview(pluginStore.inspectZipPath(p));
      },
      inspectZipBuffer: function (buf) {
        return stashPreview(pluginStore.inspectZipBuffer(Buffer.from(buf)));
      },
      inspectFolderPath: function (p) {
        return stashPreview(pluginStore.inspectFolderPath(p));
      },
      getPathForFile: function (file) {
        if (file && file.path) return file.path;
        try {
          var webUtils = require('electron').webUtils;
          if (webUtils && typeof webUtils.getPathForFile === 'function') {
            return webUtils.getPathForFile(file) || '';
          }
        } catch (err) {
          /* 旧版 Electron 没有 webUtils */
        }
        return '';
      },
      installZipPath: function (p) {
        return pluginStore.installZipPath(p);
      },
      installZipBuffer: function (buf) {
        return pluginStore.installZipBuffer(Buffer.from(buf));
      },
      installFolderPath: function (p) {
        return pluginStore.installFolderPath(p);
      },
      uninstall: function (id) {
        return pluginStore.uninstall(id);
      },
      fetchRegistry: function (opts) {
        if (opts && typeof opts === 'object') {
          return pluginStore.fetchRegistry(opts);
        }
        return pluginStore.fetchRegistry({ mirror: opts });
      },
      resolveLocalRoot: function (p) {
        return pluginStore.resolveLocalRoot(p);
      },
      inspectRemote: function (opts) {
        return Promise.resolve(pluginStore.inspectRemote(opts || {})).then(stashPreview);
      },
      installRemote: function (opts) {
        var nextOpts = opts || {};
        if (
          nextOpts.preview &&
          nextOpts.preview.previewToken &&
          previewCache.has(nextOpts.preview.previewToken)
        ) {
          var cached = previewCache.get(nextOpts.preview.previewToken);
          var copied = {};
          Object.keys(nextOpts).forEach(function (k) {
            copied[k] = nextOpts[k];
          });
          copied.preview = cached;
          return pluginStore.installRemote(copied);
        }
        return pluginStore.installRemote(nextOpts);
      },
      installPreview: function (preview) {
        if (preview && preview.previewToken && previewCache.has(preview.previewToken)) {
          return pluginStore.installPreview(previewCache.get(preview.previewToken));
        }
        return pluginStore.installPreview(preview);
      },
      readUserFile: function (id, rel) {
        var buf = pluginStore.readUserFile(id, rel);
        return buf ? buf.toString('utf8') : null;
      },
      getSourceReport: function (opts) {
        return mirrorRace.getSourceReport(opts || {});
      },
      probeSources: function (opts) {
        return mirrorRace.probeAllSources(opts || {});
      },
    },
    patch: {
      getStatus: function () {
        return patchGuard.readStatus(__dirname);
      },
      ensure: function () {
        return patchGuard.ensurePatches(APP_DIR);
      },
    },
    update: {
      fetchManifest: function (opts) {
        return selfUpdate.fetchManifest(opts || {});
      },
      downloadInstaller: function (opts) {
        opts = opts || {};
        lastUpdateProgress = { received: 0, total: 0, threads: 1 };
        return selfUpdate.downloadInstaller({
          manifest: opts.manifest,
          mirror: opts.mirror,
          threads: opts.threads,
          onProgress: function (progress) {
            lastUpdateProgress = {
              received: progress && progress.received ? progress.received : 0,
              total: progress && progress.total ? progress.total : 0,
              threads: progress && progress.threads ? progress.threads : 1,
            };
          },
        });
      },
      lastProgress: function () {
        return lastUpdateProgress;
      },
      launchInstaller: function (exePath, installRoot) {
        return selfUpdate.launchInstaller(exePath, installRoot);
      },
      cleanupOldInstallers: function (keepName) {
        return selfUpdate.cleanupOldInstallers(keepName);
      },
      resolveInstallRoot: function () {
        return selfUpdate.resolveInstallRoot(APP_DIR);
      },
      hasUpdate: function (local, remote) {
        return selfUpdate.hasUpdate(local, remote);
      },
      isIgnored: function (ignored, remote) {
        return selfUpdate.isIgnored(ignored, remote);
      },
    },
    updateBlock: {
      get: function () {
        return patchGuard.readBlockFlags(__dirname);
      },
      set: function (flags) {
        return patchGuard.writeBlockFlags(__dirname, flags);
      },
    },
    app: {
      getMainPid: function () {
        return ipcRenderer.invoke('bhchat:get-main-pid');
      },
      quit: function () {
        return ipcRenderer.invoke('bhchat:quit-app');
      },
    },
    guest: {
      watch: function (spec) {
        return ipcRenderer.invoke('bhchat:guest-watch', spec || {});
      },
      unwatch: function (id) {
        return ipcRenderer.invoke('bhchat:guest-unwatch', id);
      },
      list: function () {
        return ipcRenderer.invoke('bhchat:guest-list');
      },
      run: function (opts) {
        return ipcRenderer.invoke('bhchat:guest-run', opts || {});
      },
    },
    cookies: {
      get: function (url) {
        return ipcRenderer.invoke('bhchat:get-session-cookies', {
          url: url || 'https://api.xiaoheihe.cn',
        });
      },
      makeEmbeddable: function (opts) {
        return ipcRenderer.invoke('bhchat:cookies-make-embeddable', opts || {});
      },
    },
    perf: {
      getStatus: function () {
        return ipcRenderer.invoke('bhchat:perf-get-status');
      },
      setConfig: function (partial) {
        return ipcRenderer.invoke('bhchat:perf-set-config', partial || {});
      },
      windowState: function () {
        return ipcRenderer.invoke('bhchat:perf-window-state');
      },
      lightReclaim: function () {
        var result = { ok: true, cache: false, gc: false, http: false };
        try {
          var electron = require('electron');
          if (electron.webFrame && typeof electron.webFrame.clearCache === 'function') {
            electron.webFrame.clearCache();
            result.cache = true;
          }
        } catch (err) {}
        try {
          if (typeof gc === 'function') {
            gc();
            result.gc = true;
          }
        } catch (err) {}
        return ipcRenderer.invoke('bhchat:perf-clear-http-cache').then(function (http) {
          result.http = !!(http && http.ok);
          return result;
        }).catch(function () {
          return result;
        });
      },
      trimWorkingSet: function () {
        return ipcRenderer.invoke('bhchat:perf-trim');
      },
      boostCaptureThread: function (opts) {
        return ipcRenderer.invoke('bhchat:perf-boost-capture', opts || {});
      },
      getMemory: function () {
        return ipcRenderer.invoke('bhchat:perf-memory');
      },
    },
    tts: {
      edgeSpeak: function (opts) {
        return ipcRenderer.invoke('bhchat:tts-edge-speak', opts || {});
      },
    },
  };

  console.log('[BetterHeyboxChat] preload bridge loaded');
})();
