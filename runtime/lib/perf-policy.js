/**
 * 性能回收的通用策略（无插件 UI）。
 * 配置在数据根 perf-tune.json；主进程启动前读，用来加 Chromium 开关。
 */
'use strict';

var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');
var { EventEmitter } = require('events');
var originalSpawn = childProcess.spawn;

var CONFIG_NAME = 'perf-tune.json';
var PLUGIN_ID = 'perf-tune';
var TRIM_INTERVAL_MS = 5 * 60 * 1000;
var CAPTURE_BOOST_COOLDOWN_MS = 5000;
var DISK_CACHE_A = 64 * 1024 * 1024;
var DISK_CACHE_C = 32 * 1024 * 1024;
var PROCESS_SET_QUOTA = 0x0100;
var PROCESS_QUERY_INFORMATION = 0x0400;
var PROCESS_SET_INFORMATION = 0x0200;
var NATIVE_PROCESS_NAME = 'HeyboxChat.exe';

var appliedAtBoot = null;
var lastTrim = null;
var lastTrimAt = 0;
var trimInFlight = null;
var cachedNativeLookup = null;

var priorityState = {
  interceptedScripts: [],
  captureConfig: {
    threadNames: ['desktopCaptureThread'],
    level: 'above_normal',
  },
  gpuRuns: 0,
  gpuPidsApplied: 0,
  lastGpuAt: 0,
  lastGpuResult: null,
  captureRuns: 0,
  captureThreadsBoosted: 0,
  lastCaptureAt: 0,
  lastCaptureResult: null,
};
var gpuAppliedPids = new Set();
var gpuPendingPids = new Set();
var gpuDebounceTimer = null;
var gpuInFlight = null;
var lastCaptureBoostAt = 0;
var captureInFlight = null;
var captureRetryTimers = [];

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
    replacePriorityWorkers: raw.replacePriorityWorkers !== false,
  };
}

function snapshotOf(config) {
  config = normalizeConfig(config);
  return {
    enabled: !!config.enabled,
    diskCacheBytes: config.diskCacheBytes,
    replacePriorityWorkers: !!config.replacePriorityWorkers,
  };
}

function sameSnapshot(a, b) {
  if (!a || !b) return false;
  return (
    !!a.enabled === !!b.enabled &&
    Number(a.diskCacheBytes) === Number(b.diskCacheBytes) &&
    !!a.replacePriorityWorkers === !!b.replacePriorityWorkers
  );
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
  return normalizeConfig(
    readJson(configPath(), {
      enabled: hasPerfTunePlugin(),
      mode: 'A',
      replacePriorityWorkers: true,
    }),
  );
}

function writeConfig(partial) {
  var current = readJson(configPath(), {});
  var next = normalizeConfig({
    enabled: partial && Object.prototype.hasOwnProperty.call(partial, 'enabled') ? partial.enabled : current.enabled,
    mode: partial && partial.mode != null ? partial.mode : current.mode,
    replacePriorityWorkers:
      partial && Object.prototype.hasOwnProperty.call(partial, 'replacePriorityWorkers')
        ? partial.replacePriorityWorkers
        : current.replacePriorityWorkers,
  });
  if (!hasPerfTunePlugin()) next.enabled = false;
  writeJson(configPath(), {
    enabled: next.enabled,
    mode: next.mode,
    replacePriorityWorkers: next.replacePriorityWorkers,
  });
  return next;
}

function effectiveConfig() {
  var cfg = readConfig();
  if (!hasPerfTunePlugin()) {
    return normalizeConfig({
      enabled: false,
      mode: cfg.mode,
      replacePriorityWorkers: cfg.replacePriorityWorkers,
    });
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

function hasPidTrimExport(mod) {
  return Boolean(
    mod &&
      (typeof mod.emptyWorkingSet === 'function' ||
        typeof mod.trimPids === 'function' ||
        typeof mod.setProcessWorkingSetByPid === 'function'),
  );
}

function invokePidTrimHelper(helper, pids) {
  if (typeof helper.emptyWorkingSet === 'function') {
    return helper.emptyWorkingSet(pids);
  }
  if (typeof helper.trimPids === 'function') {
    return helper.trimPids(pids);
  }
  if (typeof helper.setProcessWorkingSetByPid === 'function') {
    var count = 0;
    for (var i = 0; i < pids.length; i += 1) {
      if (helper.setProcessWorkingSetByPid(pids[i], -1, -1) !== false) {
        count += 1;
      }
    }
    return count > 0 ? count : false;
  }
  return false;
}

function loadNativeWorkingSetHelper(opts) {
  opts = opts || {};
  if (Object.prototype.hasOwnProperty.call(opts, 'nativeHelper')) {
    var injected = opts.nativeHelper;
    if (hasPidTrimExport(injected)) {
      return { ok: true, helper: injected, source: 'injected' };
    }
    return {
      ok: false,
      error: injected && typeof injected.setProcessWorkingSet === 'function'
        ? 'native-pid-unsupported'
        : 'invalid-native-helper',
      helper: null,
    };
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
      if (hasPidTrimExport(mod)) {
        res = { ok: true, helper: mod, path: addonPath, source: 'addon' };
      } else {
        // get_endpoint_info.node 的 setProcessWorkingSet 仅支持按进程名调用，会连带修剪 GPU/Utility 进程，必须跳过
        res = {
          ok: false,
          error: mod && typeof mod.setProcessWorkingSet === 'function'
            ? 'native-pid-unsupported'
            : 'native-missing-export',
          path: addonPath,
          helper: null,
        };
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
  var spawnExec = opts && typeof opts.spawnFn === 'function' ? opts.spawnFn : originalSpawn;
  var requirePositive = !(opts && opts.requirePositive === false);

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
        var isOk = code === 0 && (!requirePositive || trimmed > 0);
        done({
          ok: isOk,
          trimmed: trimmed,
          exit: code,
          error: code === 0 ? (isOk ? '' : 'trim-failed') : 'exit-' + code,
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
      var ret = invokePidTrimHelper(nativeLookup.helper, list);
      if (ret !== false) {
        lastTrimAt = Date.now();
        lastTrim = {
          at: lastTrimAt,
          ok: true,
          trimmed: typeof ret === 'number' && ret > 0 ? ret : list.length,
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
    'try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = "BelowNormal" } catch {}',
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

function isPowerShellCommand(command) {
  var base = path.basename(String(command || '').trim()).toLowerCase();
  return base === 'powershell.exe' || base === 'powershell' || base === 'pwsh.exe' || base === 'pwsh';
}

function normalizeCaptureLevel(level) {
  var s = String(level || 'above_normal').trim().toLowerCase();
  if (s === 'time_critical' || s === 'highest' || s === 'above_normal') return s;
  return 'above_normal';
}

function capturePriorityValue(level) {
  var norm = normalizeCaptureLevel(level);
  if (norm === 'time_critical') return 15;
  if (norm === 'highest') return 2;
  return 1;
}

function parseThreadNamesArg(raw) {
  var list = String(raw || '')
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(function (s) {
      return /^[A-Za-z0-9_.\-]+$/.test(s);
    });
  return list.length ? list : ['desktopCaptureThread'];
}

function parsePriorityWorkerSpawn(command, args) {
  if (!isPowerShellCommand(command) || !Array.isArray(args)) return null;
  var kind = null;
  var script = '';
  for (var i = 0; i < args.length; i += 1) {
    var arg = String(args[i] || '').replace(/\\/g, '/').toLowerCase();
    if (arg === 'gpu-process-priority.ps1' || arg.endsWith('/gpu-process-priority.ps1')) {
      kind = 'gpu';
      script = 'gpu-process-priority.ps1';
      break;
    }
    if (arg === 'capture-thread-priority.ps1' || arg.endsWith('/capture-thread-priority.ps1')) {
      kind = 'capture';
      script = 'capture-thread-priority.ps1';
      break;
    }
  }
  if (!kind) return null;

  var info = { kind: kind, script: script };
  if (kind === 'capture') {
    for (var j = 0; j < args.length; j += 1) {
      var key = String(args[j] || '').trim().toLowerCase();
      if (key === '-threadname' && j + 1 < args.length) {
        info.threadNames = parseThreadNamesArg(args[j + 1]);
      } else if (key === '-level' && j + 1 < args.length) {
        info.level = normalizeCaptureLevel(args[j + 1]);
      }
    }
  }
  return info;
}

function createDummyChildProcess() {
  var child = new EventEmitter();
  child.pid = 0;
  child.killed = false;
  child.exitCode = 0;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write: function () {
      return true;
    },
    end: function () {},
    destroy: function () {},
  };
  child.kill = function () {
    child.killed = true;
    return true;
  };
  child.unref = function () {};
  child.ref = function () {};
  process.nextTick(function () {
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  });
  return child;
}

function installPriorityWorkerGuard(opts) {
  opts = opts || {};
  var targetModule = opts.childProcessModule || childProcess;
  if (!targetModule || typeof targetModule.spawn !== 'function') return false;
  if (targetModule.spawn.__bhchat_perf_guard) return true;

  var baseSpawn = opts.originalSpawn || targetModule.spawn;
  var getConfig = typeof opts.getConfig === 'function' ? opts.getConfig : effectiveConfig;

  function guardedSpawn(command, args) {
    var matched = parsePriorityWorkerSpawn(command, args);
    if (matched) {
      var cfg = normalizeConfig(getConfig());
      if (cfg.enabled && cfg.replacePriorityWorkers) {
        if (priorityState.interceptedScripts.indexOf(matched.script) === -1) {
          priorityState.interceptedScripts.push(matched.script);
        }
        if (matched.kind === 'capture') {
          if (matched.threadNames && matched.threadNames.length) {
            priorityState.captureConfig.threadNames = matched.threadNames.slice();
          }
          if (matched.level) {
            priorityState.captureConfig.level = matched.level;
          }
        }
        return createDummyChildProcess();
      }
    }
    return baseSpawn.apply(this, arguments);
  }

  guardedSpawn.__bhchat_perf_guard = true;
  guardedSpawn.__bhchat_orig_spawn = baseSpawn;
  targetModule.spawn = guardedSpawn;
  return true;
}

function collectAllElectronPids(app) {
  var seen = Object.create(null);
  function add(id) {
    var num = parseInt(id, 10);
    if (num > 0) seen[num] = true;
  }
  add(process.pid);
  try {
    if (app && typeof app.getAppMetrics === 'function') {
      (app.getAppMetrics() || []).forEach(function (item) {
        if (item && item.pid) add(item.pid);
      });
    }
  } catch (err) {}
  return Object.keys(seen).map(function (k) {
    return Number(k);
  });
}

function applyGpuPriorityOnce(pids, opts) {
  opts = opts || {};
  if (process.platform !== 'win32' && typeof opts.spawnFn !== 'function') {
    return Promise.resolve({ ok: false, skipped: 'non-win32', applied: 0 });
  }
  var list = (pids || [])
    .map(function (id) {
      return parseInt(id, 10);
    })
    .filter(function (id) {
      return id > 0 && (opts.force || !gpuAppliedPids.has(id));
    });
  if (!list.length) {
    return Promise.resolve({ ok: true, skipped: 'already-applied', applied: 0 });
  }
  for (var i = 0; i < list.length; i += 1) {
    gpuAppliedPids.add(list[i]);
  }

  var script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    'try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = "BelowNormal" } catch {}',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class BhGpuPrio {',
    '  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a, bool b, uint p);',
    '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("gdi32.dll", EntryPoint = "D3DKMTSetProcessSchedulingPriorityClass")] public static extern uint SetPrio(IntPtr h, int c);',
    '  public static bool Apply(int pid) {',
    '    var h = OpenProcess(' + (PROCESS_QUERY_INFORMATION | PROCESS_SET_INFORMATION) + ', false, (uint)pid);',
    '    if (h == IntPtr.Zero) return false;',
    '    try { return SetPrio(h, 5) == 0; } finally { CloseHandle(h); }',
    '  }',
    '}',
    '"@',
    '$ids = @(' + list.join(',') + ')',
    '$n = 0',
    'foreach ($id in $ids) { if ([BhGpuPrio]::Apply([int]$id)) { $n++ } }',
    'Write-Output $n',
  ].join('\n');

  var run = runPowerShell(script, Object.assign({}, opts, { requirePositive: false })).then(function (result) {
    priorityState.gpuRuns += 1;
    priorityState.lastGpuAt = Date.now();
    var count = result && typeof result.trimmed === 'number' ? result.trimmed : 0;
    priorityState.gpuPidsApplied += count;
    priorityState.lastGpuResult = {
      ok: Boolean(result && result.ok),
      applied: count,
      requested: list.length,
      error: (result && result.error) || '',
    };
    return priorityState.lastGpuResult;
  });
  gpuInFlight = run;
  return run.finally(function () {
    if (gpuInFlight === run) gpuInFlight = null;
  });
}

function initPriorityReplacement(app, config, opts) {
  opts = opts || {};
  config = normalizeConfig(config || effectiveConfig());
  if (!config.enabled || !config.replacePriorityWorkers) {
    return { active: false, reason: 'disabled' };
  }
  if (process.platform !== 'win32' && typeof opts.spawnFn !== 'function') {
    return { active: false, reason: 'non-win32' };
  }
  if (!app || typeof app.on !== 'function') {
    return { active: false, reason: 'no-app' };
  }
  if (app.__bhchat_perf_priority_init) {
    return { active: true, alreadyInitialized: true };
  }
  app.__bhchat_perf_priority_init = true;

  var debounceMs = typeof opts.debounceMs === 'number' ? opts.debounceMs : 500;
  var followupMs = typeof opts.followupMs === 'number' ? opts.followupMs : 1500;

  function flushPending() {
    gpuDebounceTimer = null;
    var pids = collectAllElectronPids(app);
    gpuPendingPids.forEach(function (pid) {
      if (pids.indexOf(pid) === -1) pids.push(pid);
    });
    gpuPendingPids.clear();
    applyGpuPriorityOnce(pids, opts);
  }

  function schedulePids(pids) {
    var added = false;
    (pids || []).forEach(function (id) {
      var num = parseInt(id, 10);
      if (num > 0 && !gpuAppliedPids.has(num)) {
        gpuPendingPids.add(num);
        added = true;
      }
    });
    if (!added) return;
    if (gpuDebounceTimer) clearTimeout(gpuDebounceTimer);
    gpuDebounceTimer = setTimeout(flushPending, debounceMs);
    if (gpuDebounceTimer && typeof gpuDebounceTimer.unref === 'function') gpuDebounceTimer.unref();
  }

  app.on('child-process-created', function (_event, details) {
    if (details && details.pid) {
      schedulePids([details.pid]);
    }
  });

  function onReadySweep() {
    applyGpuPriorityOnce(collectAllElectronPids(app), opts);
    var t = setTimeout(function () {
      applyGpuPriorityOnce(collectAllElectronPids(app), opts);
    }, followupMs);
    if (t && typeof t.unref === 'function') t.unref();
  }

  if (typeof app.isReady === 'function' && app.isReady()) {
    onReadySweep();
  } else if (typeof app.whenReady === 'function') {
    app.whenReady().then(onReadySweep);
  }

  return { active: true };
}

function runCaptureBoostPass(pids, threadNames, level, opts) {
  var prioVal = capturePriorityValue(level);
  var namesLiteral = threadNames
    .map(function (n) {
      return '"' + String(n).replace(/"/g, '') + '"';
    })
    .join(',');

  var script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    'try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = "BelowNormal" } catch {}',
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'public static class BhCapPrio {',
    '  [StructLayout(LayoutKind.Sequential)] struct THREADENTRY32 { public uint dwSize, cntUsage, th32ThreadID, th32OwnerProcessID; public int tpBasePri, tpDeltaPri; public uint dwFlags; }',
    '  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint f, uint p);',
    '  [DllImport("kernel32.dll")] static extern bool Thread32First(IntPtr s, ref THREADENTRY32 e);',
    '  [DllImport("kernel32.dll")] static extern bool Thread32Next(IntPtr s, ref THREADENTRY32 e);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint a, bool b, uint t);',
    '  [DllImport("kernel32.dll")] static extern bool SetThreadPriority(IntPtr t, int p);',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetThreadDescription(IntPtr t, out IntPtr d);',
    '  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr m);',
    '  public static int Boost(int[] pids, string[] names, int prio) {',
    '    var wanted = new HashSet<int>(pids);',
    '    var wantedNames = new HashSet<string>(names, StringComparer.OrdinalIgnoreCase);',
    '    var snap = CreateToolhelp32Snapshot(4, 0);',
    '    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 0;',
    '    int count = 0;',
    '    try {',
    '      var e = new THREADENTRY32(); e.dwSize = (uint)Marshal.SizeOf(typeof(THREADENTRY32));',
    '      if (!Thread32First(snap, ref e)) return 0;',
    '      do {',
    '        if (!wanted.Contains((int)e.th32OwnerProcessID)) continue;',
    '        var th = OpenThread(0x0020 | 0x0040 | 0x0800, false, e.th32ThreadID);',
    '        if (th == IntPtr.Zero) continue;',
    '        try {',
    '          IntPtr dp;',
    '          if (GetThreadDescription(th, out dp) < 0) continue;',
    '          var desc = Marshal.PtrToStringUni(dp); LocalFree(dp);',
    '          if (!string.IsNullOrEmpty(desc) && wantedNames.Contains(desc) && SetThreadPriority(th, prio)) count++;',
    '        } finally { CloseHandle(th); }',
    '      } while (Thread32Next(snap, ref e));',
    '    } finally { CloseHandle(snap); }',
    '    return count;',
    '  }',
    '}',
    '"@',
    '$n = [BhCapPrio]::Boost([int[]]@(' + pids.join(',') + '), [string[]]@(' + namesLiteral + '), ' + prioVal + ')',
    'Write-Output $n',
  ].join('\n');

  return runPowerShell(script, Object.assign({}, opts, { requirePositive: false })).then(function (result) {
    priorityState.captureRuns += 1;
    priorityState.lastCaptureAt = Date.now();
    var boosted = result && typeof result.trimmed === 'number' ? result.trimmed : 0;
    priorityState.captureThreadsBoosted += boosted;
    priorityState.lastCaptureResult = {
      ok: Boolean(result && result.ok),
      boosted: boosted,
      error: (result && result.error) || '',
    };
    return priorityState.lastCaptureResult;
  });
}

function clearCaptureRetryTimers() {
  for (var i = 0; i < captureRetryTimers.length; i += 1) {
    clearTimeout(captureRetryTimers[i]);
  }
  captureRetryTimers = [];
}

function boostCaptureThread(mod, opts) {
  opts = opts || {};
  var cfg = effectiveConfig();
  if (!opts.force && (!cfg.enabled || !cfg.replacePriorityWorkers)) {
    return Promise.resolve({ ok: false, skipped: 'disabled', boosted: 0 });
  }
  if (process.platform !== 'win32' && typeof opts.spawnFn !== 'function') {
    return Promise.resolve({ ok: false, skipped: 'non-win32', boosted: 0 });
  }
  if (captureInFlight) return captureInFlight;

  var now = Date.now();
  if (!opts.force && lastCaptureBoostAt && now - lastCaptureBoostAt < CAPTURE_BOOST_COOLDOWN_MS) {
    return Promise.resolve({ ok: false, skipped: 'cooldown', boosted: 0 });
  }
  lastCaptureBoostAt = now;

  var pids = collectAllElectronPids(mod && mod.app);
  if (!pids.length) {
    return Promise.resolve({ ok: false, error: 'no-pids', boosted: 0 });
  }

  var threadNames =
    Array.isArray(opts.threadNames) && opts.threadNames.length
      ? opts.threadNames
      : priorityState.captureConfig.threadNames;
  var level = opts.level || priorityState.captureConfig.level;
  var delayMs = typeof opts.delayMs === 'number' ? opts.delayMs : 1200;
  var retryDelayMs = typeof opts.retryDelayMs === 'number' ? opts.retryDelayMs : 2500;

  clearCaptureRetryTimers();

  function waitMs(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise(function (resolve) {
      var t = setTimeout(resolve, ms);
      if (t && typeof t.unref === 'function') t.unref();
      captureRetryTimers.push(t);
    });
  }

  var run = waitMs(delayMs)
    .then(function () {
      return runCaptureBoostPass(pids, threadNames, level, opts);
    })
    .then(function (firstRes) {
      if (firstRes && firstRes.boosted > 0) return firstRes;
      if (retryDelayMs <= 0) return firstRes;
      return waitMs(retryDelayMs).then(function () {
        var latestPids = collectAllElectronPids(mod && mod.app);
        return runCaptureBoostPass(latestPids.length ? latestPids : pids, threadNames, level, opts);
      });
    })
    .finally(function () {
      clearCaptureRetryTimers();
      if (captureInFlight === run) captureInFlight = null;
    });

  captureInFlight = run;
  return run;
}

function getPriorityStatus(config) {
  config = normalizeConfig(config || effectiveConfig());
  return {
    active: Boolean(appliedAtBoot ? appliedAtBoot.enabled && appliedAtBoot.replacePriorityWorkers : config.enabled && config.replacePriorityWorkers),
    interceptedScripts: priorityState.interceptedScripts.slice(),
    captureConfig: {
      threadNames: priorityState.captureConfig.threadNames.slice(),
      level: priorityState.captureConfig.level,
    },
    gpuRuns: priorityState.gpuRuns,
    gpuPidsApplied: priorityState.gpuPidsApplied,
    lastGpuAt: priorityState.lastGpuAt,
    lastGpuResult: priorityState.lastGpuResult,
    captureRuns: priorityState.captureRuns,
    captureThreadsBoosted: priorityState.captureThreadsBoosted,
    lastCaptureAt: priorityState.lastCaptureAt,
    lastCaptureResult: priorityState.lastCaptureResult,
  };
}

function getRuntimeStatus(config) {
  config = normalizeConfig(config);
  return {
    config: config,
    applied: appliedAtBoot,
    needsRestart: needsRestart(config),
    lastTrim: lastTrim,
    priorityReplacement: getPriorityStatus(config),
  };
}

function resetRuntimeStateForTest() {
  lastTrim = null;
  lastTrimAt = 0;
  trimInFlight = null;
  cachedNativeLookup = null;
  appliedAtBoot = null;
  gpuAppliedPids.clear();
  gpuPendingPids.clear();
  if (gpuDebounceTimer) {
    clearTimeout(gpuDebounceTimer);
    gpuDebounceTimer = null;
  }
  gpuInFlight = null;
  lastCaptureBoostAt = 0;
  captureInFlight = null;
  clearCaptureRetryTimers();
  priorityState = {
    interceptedScripts: [],
    captureConfig: {
      threadNames: ['desktopCaptureThread'],
      level: 'above_normal',
    },
    gpuRuns: 0,
    gpuPidsApplied: 0,
    lastGpuAt: 0,
    lastGpuResult: null,
    captureRuns: 0,
    captureThreadsBoosted: 0,
    lastCaptureAt: 0,
    lastCaptureResult: null,
  };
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
  collectAllElectronPids: collectAllElectronPids,
  loadNativeWorkingSetHelper: loadNativeWorkingSetHelper,
  emptyWorkingSet: emptyWorkingSet,
  collectAppMemory: collectAppMemory,
  parsePriorityWorkerSpawn: parsePriorityWorkerSpawn,
  installPriorityWorkerGuard: installPriorityWorkerGuard,
  applyGpuPriorityOnce: applyGpuPriorityOnce,
  initPriorityReplacement: initPriorityReplacement,
  boostCaptureThread: boostCaptureThread,
  getPriorityStatus: getPriorityStatus,
  getRuntimeStatus: getRuntimeStatus,
  hasPerfTunePlugin: hasPerfTunePlugin,
  resetRuntimeStateForTest: resetRuntimeStateForTest,
};
