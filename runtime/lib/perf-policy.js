/**
 * 性能回收的通用策略（无插件 UI）。
 * 配置在数据根 perf-tune.json；主进程启动前读，用来加 Chromium 开关。
 */
'use strict';

var fs = require('fs');
var path = require('path');
var { spawn } = require('child_process');

var CONFIG_NAME = 'perf-tune.json';
var PLUGIN_ID = 'perf-tune';
var TRIM_INTERVAL_MS = 5 * 60 * 1000;
var DISK_CACHE_A = 64 * 1024 * 1024;
var DISK_CACHE_C = 32 * 1024 * 1024;
var PROCESS_SET_QUOTA = 0x0100;
var PROCESS_QUERY_INFORMATION = 0x0400;
var NATIVE_PROCESS_NAME = 'HeyboxChat.exe';

var appliedAtBoot = null;
var lastTrim = null;
var lastTrimAt = 0;
var trimInFlight = null;
var cachedNativeLookup = null;

function normalizeMode(mode) {
  var text = String(mode || 'A').toUpperCase();
  if (text === 'B' || text === 'C') return text;
  return 'A';
}

function diskCacheBytesFor(mode) {
  return mode === 'C' ? DISK_CACHE_C : DISK_CACHE_A;
}

function normalizeConfig(raw) {
  raw = raw && typeof raw === 'object' ? raw : {};
  var mode = normalizeMode(raw.mode);
  return {
    enabled: raw.enabled !== false,
    mode: mode,
    diskCacheBytes: diskCacheBytesFor(mode),
  };
}

function snapshotOf(config) {
  config = normalizeConfig(config);
  return {
    enabled: !!config.enabled,
    diskCacheBytes: config.diskCacheBytes,
  };
}

function sameSnapshot(a, b) {
  if (!a || !b) return false;
  return !!a.enabled === !!b.enabled && Number(a.diskCacheBytes) === Number(b.diskCacheBytes);
}

function configPath() {
  try {
    var pluginStore = require('./plugin-store.js');
    return path.join(pluginStore.getDataRoot(), CONFIG_NAME);
  } catch (err) {
    return '';
  }
}

function readJson(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    var raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : fallback;
  } catch (err) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  if (!filePath) return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
  return true;
}

function hasPerfTunePlugin() {
  try {
    var pluginStore = require('./plugin-store.js');
    var list = pluginStore.listUserPlugins() || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === PLUGIN_ID) return true;
    }
  } catch (err) {}
  return false;
}

function readConfig() {
  return normalizeConfig(readJson(configPath(), { enabled: hasPerfTunePlugin(), mode: 'A' }));
}

function writeConfig(partial) {
  var current = readJson(configPath(), {});
  var next = normalizeConfig({
    enabled: partial && Object.prototype.hasOwnProperty.call(partial, 'enabled') ? partial.enabled : current.enabled,
    mode: partial && partial.mode != null ? partial.mode : current.mode,
  });
  if (!hasPerfTunePlugin()) next.enabled = false;
  writeJson(configPath(), { enabled: next.enabled, mode: next.mode });
  return next;
}

function effectiveConfig() {
  var cfg = readConfig();
  if (!hasPerfTunePlugin()) {
    return normalizeConfig({ enabled: false, mode: cfg.mode });
  }
  return cfg;
}

function applyCommandLine(app, config) {
  config = normalizeConfig(config);
  appliedAtBoot = snapshotOf(config);
  if (!app || !app.commandLine || typeof app.commandLine.appendSwitch !== 'function') {
    return { applied: false, reason: 'no-command-line' };
  }
  if (!config.enabled) return { applied: false, reason: 'disabled' };
  try {
    // 不要加 in-process-gpu 之类改进程模型的开关（GPU 进主进程后任何 GPU 故障都会让整个客户端退出）
    app.commandLine.appendSwitch('disk-cache-size', String(config.diskCacheBytes));
    return { applied: true };
  } catch (err) {
    return { applied: false, reason: String(err && err.message ? err.message : err) };
  }
}

function needsRestart(config) {
  if (!appliedAtBoot) return true;
  return !sameSnapshot(appliedAtBoot, snapshotOf(config));
}

function windowStateFrom(win) {
  if (!win || typeof win.isDestroyed === 'function' && win.isDestroyed()) {
    return { visible: true, minimized: false, focused: true, ok: false };
  }
  try {
    return {
      visible: typeof win.isVisible === 'function' ? !!win.isVisible() : true,
      minimized: typeof win.isMinimized === 'function' ? !!win.isMinimized() : false,
      focused: typeof win.isFocused === 'function' ? !!win.isFocused() : true,
      ok: true,
    };
  } catch (err) {
    return { visible: true, minimized: false, focused: true, ok: false };
  }
}

function collectAppPids(mod, sender) {
  var pids = {};
  var excluded = {};
  function add(id) {
    id = Number(id);
    if (id > 0) pids[id] = true;
  }
  function exclude(id) {
    id = Number(id);
    if (id > 0) excluded[id] = true;
  }
  add(process.pid);
  try {
    if (mod && mod.app && typeof mod.app.getAppMetrics === 'function') {
      (mod.app.getAppMetrics() || []).forEach(function (item) {
        if (!item || !item.pid) return;
        var type = item.type;
        if (type === 'GPU' || type === 'Utility') {
          exclude(item.pid);
          return;
        }
        if (type === 'Browser' || type === 'Tab') add(item.pid);
      });
    }
  } catch (err) {}
  try {
    if (sender && typeof sender.getOSProcessId === 'function') add(sender.getOSProcessId());
  } catch (err) {}
  try {
    if (mod && mod.BrowserWindow && typeof mod.BrowserWindow.getAllWindows === 'function') {
      mod.BrowserWindow.getAllWindows().forEach(function (win) {
        if (!win || !win.webContents || win.webContents.isDestroyed()) return;
        if (typeof win.webContents.getOSProcessId === 'function') {
          add(win.webContents.getOSProcessId());
        }
      });
    }
  } catch (err) {}
  return Object.keys(pids)
    .map(function (id) {
      return Number(id);
    })
    .filter(function (id) {
      return !excluded[id];
    });
}

function findShell() {
  var root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  var winPs = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  var raw = process.platform === 'win32' ? [winPs, 'pwsh.exe'] : ['pwsh', winPs];
  var seen = Object.create(null);
  var out = [];
  for (var i = 0; i < raw.length; i += 1) {
    var cmd = String(raw[i] || '').trim();
    var key = cmd.toLowerCase();
    if (!key || seen[key]) continue;
    seen[key] = true;
    out.push(cmd);
  }
  return out;
}

function loadNativeWorkingSetHelper(opts) {
  opts = opts || {};
  if (Object.prototype.hasOwnProperty.call(opts, 'nativeHelper')) {
    var injected = opts.nativeHelper;
    if (injected && typeof injected.setProcessWorkingSet === 'function') {
      return { ok: true, helper: injected, source: 'injected' };
    }
    return { ok: false, error: 'invalid-native-helper', helper: null };
  }

  var useCache = !opts.addonDir && !opts.arch;
  if (useCache && cachedNativeLookup) {
    return cachedNativeLookup;
  }

  var arch = opts.arch || process.arch;
  var archFile = arch === 'ia32' ? 'get_endpoint_info_32.node' : 'get_endpoint_info.node';
  var baseAddonDir = opts.addonDir || path.join(__dirname, '..', '..', 'addon');
  var addonPath = path.join(baseAddonDir, archFile);
  var res;
  try {
    if (!fs.existsSync(addonPath)) {
      res = { ok: false, error: 'native-not-found', path: addonPath, helper: null };
    } else {
      var mod = require(addonPath);
      if (mod && typeof mod.setProcessWorkingSet === 'function') {
        res = { ok: true, helper: mod, path: addonPath, source: 'addon' };
      } else {
        res = { ok: false, error: 'native-missing-export', path: addonPath, helper: null };
      }
    }
  } catch (err) {
    res = {
      ok: false,
      error: String(err && err.message ? err.message : err),
      path: addonPath,
      helper: null,
    };
  }

  if (useCache) {
    cachedNativeLookup = res;
  }
  return res;
}

function roundMs(startNs) {
  var diffMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  return Math.round(diffMs * 1000) / 1000;
}

function runPowerShell(script, opts) {
  var shells = findShell();
  var spawnExec = opts && typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;

  function runWith(cmd) {
    return new Promise(function (resolve) {
      var settled = false;
      function done(val) {
        if (settled) return;
        settled = true;
        resolve(val);
      }
      var child;
      try {
        child = spawnExec(cmd, ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true,
        });
      } catch (err) {
        done({ ok: false, error: String(err && err.message ? err.message : err) });
        return;
      }
      var out = '';
      var timedOut = false;
      var timer = setTimeout(function () {
        timedOut = true;
        try {
          child.kill();
        } catch (err) {}
      }, 12000);
      if (child && child.stdout) {
        child.stdout.on('data', function (buf) {
          out += String(buf);
        });
      }
      if (!child || typeof child.on !== 'function') {
        clearTimeout(timer);
        done({ ok: false, error: 'invalid-spawn-result' });
        return;
      }
      child.on('error', function (err) {
        clearTimeout(timer);
        done({ ok: false, error: String(err && err.message ? err.message : err) });
      });
      child.on('close', function (code) {
        clearTimeout(timer);
        if (timedOut) {
          done({ ok: false, error: 'timeout' });
          return;
        }
        var trimmed = parseInt(String(out).trim(), 10);
        if (!isFinite(trimmed)) trimmed = 0;
        done({
          ok: code === 0 && trimmed > 0,
          trimmed: trimmed,
          exit: code,
          error: code === 0 ? (trimmed > 0 ? '' : 'trim-failed') : 'exit-' + code,
        });
      });
    });
  }

  var lastFailure = null;
  function tryNext(i) {
    if (i >= shells.length) {
      return Promise.resolve(
        lastFailure || { ok: false, error: 'no-shell', trimmed: 0 },
      );
    }
    return runWith(shells[i]).then(function (result) {
      if (result && result.ok) {
        return result;
      }
      lastFailure = result;
      return tryNext(i + 1);
    });
  }

  return tryNext(0);
}

function emptyWorkingSet(pids, opts) {
  if (trimInFlight) {
    return trimInFlight;
  }
  opts = opts || {};
  var now = Date.now();
  if (lastTrimAt && now - lastTrimAt < TRIM_INTERVAL_MS) {
    lastTrim = { at: lastTrimAt, ok: false, skipped: 'rate-limit', trimmed: 0 };
    return Promise.resolve(lastTrim);
  }
  var list = (pids || [])
    .map(function (id) {
      return parseInt(id, 10);
    })
    .filter(function (id) {
      return id > 0;
    });
  if (!list.length) {
    lastTrim = { at: now, ok: false, error: 'no-pids', trimmed: 0 };
    return Promise.resolve(lastTrim);
  }

  var startNs = process.hrtime.bigint();
  var nativeLookup = loadNativeWorkingSetHelper(opts);
  if (nativeLookup && nativeLookup.ok && nativeLookup.helper) {
    try {
      var ret = nativeLookup.helper.setProcessWorkingSet(NATIVE_PROCESS_NAME, -1, -1);
      if (ret !== false) {
        lastTrimAt = Date.now();
        lastTrim = {
          at: lastTrimAt,
          ok: true,
          trimmed: list.length,
          method: 'native',
          durationMs: roundMs(startNs),
        };
        return Promise.resolve(lastTrim);
      }
    } catch (err) {
      // 原生接口异常时自动回退 PowerShell
    }
  }

  var script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class BhWs {',
    '  [DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);',
    '  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a, bool b, int p);',
    '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
    '  public static bool Trim(int pid) {',
    '    var h = OpenProcess(' + (PROCESS_SET_QUOTA | PROCESS_QUERY_INFORMATION) + ', false, pid);',
    '    if (h == IntPtr.Zero) return false;',
    '    var ok = EmptyWorkingSet(h);',
    '    CloseHandle(h);',
    '    return ok;',
    '  }',
    '}',
    '"@',
    '$ids = @(' + list.join(',') + ')',
    '$n = 0',
    'foreach ($id in $ids) { if ([BhWs]::Trim([int]$id)) { $n++ } }',
    'Write-Output $n',
  ].join('\n');

  trimInFlight = runPowerShell(script, opts)
    .then(function (result) {
      var durationMs = roundMs(startNs);
      if (result && result.ok) {
        lastTrimAt = Date.now();
        lastTrim = {
          at: lastTrimAt,
          ok: true,
          trimmed: result.trimmed,
          method: 'powershell',
          durationMs: durationMs,
        };
        return lastTrim;
      }
      lastTrim = {
        at: Date.now(),
        ok: false,
        method: 'powershell',
        durationMs: durationMs,
        error: result && result.error ? result.error : 'trim-failed',
        trimmed: result && result.trimmed ? result.trimmed : 0,
      };
      return lastTrim;
    })
    .finally(function () {
      trimInFlight = null;
    });

  return trimInFlight;
}

function collectAppMemory(mod) {
  var kb = 0;
  var count = 0;
  var cpuSum = 0;
  var breakdown = {
    browserKb: 0,
    rendererKb: 0,
    gpuKb: 0,
    utilityKb: 0,
    otherKb: 0,
  };
  try {
    if (mod && mod.app && typeof mod.app.getAppMetrics === 'function') {
      (mod.app.getAppMetrics() || []).forEach(function (item) {
        if (!item) return;
        var cpu = item.cpu && Number(item.cpu.percentCPUUsage);
        if (isFinite(cpu) && cpu >= 0) {
          cpuSum += cpu;
        }
        var mem = item.memory;
        if (!mem) return;
        var ws = Number(mem.workingSetSize);
        if (ws > 0) {
          kb += ws;
          count += 1;
          var kind = String(item.type || '').toLowerCase();
          if (kind === 'browser') {
            breakdown.browserKb += ws;
          } else if (kind === 'tab' || kind === 'renderer') {
            breakdown.rendererKb += ws;
          } else if (kind === 'gpu') {
            breakdown.gpuKb += ws;
          } else if (kind === 'utility') {
            breakdown.utilityKb += ws;
          } else {
            breakdown.otherKb += ws;
          }
        }
      });
    }
  } catch (err) {}
  return {
    ok: kb > 0,
    workingSetKb: kb,
    processes: count,
    cpuPercent: Math.round(cpuSum * 10) / 10,
    breakdown: breakdown,
  };
}

function getRuntimeStatus(config) {
  config = normalizeConfig(config);
  return {
    config: config,
    applied: appliedAtBoot,
    needsRestart: needsRestart(config),
    lastTrim: lastTrim,
  };
}

function resetRuntimeStateForTest() {
  lastTrim = null;
  lastTrimAt = 0;
  trimInFlight = null;
  cachedNativeLookup = null;
}

module.exports = {
  PLUGIN_ID: PLUGIN_ID,
  CONFIG_NAME: CONFIG_NAME,
  TRIM_INTERVAL_MS: TRIM_INTERVAL_MS,
  DISK_CACHE_A: DISK_CACHE_A,
  DISK_CACHE_C: DISK_CACHE_C,
  normalizeConfig: normalizeConfig,
  snapshotOf: snapshotOf,
  sameSnapshot: sameSnapshot,
  readConfig: readConfig,
  writeConfig: writeConfig,
  effectiveConfig: effectiveConfig,
  applyCommandLine: applyCommandLine,
  needsRestart: needsRestart,
  windowStateFrom: windowStateFrom,
  collectAppPids: collectAppPids,
  loadNativeWorkingSetHelper: loadNativeWorkingSetHelper,
  emptyWorkingSet: emptyWorkingSet,
  collectAppMemory: collectAppMemory,
  getRuntimeStatus: getRuntimeStatus,
  hasPerfTunePlugin: hasPerfTunePlugin,
  resetRuntimeStateForTest: resetRuntimeStateForTest,
};
