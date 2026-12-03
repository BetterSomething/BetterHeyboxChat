/**
 * 启动时补回被热更新盖掉的 patch，并按标记拦截官方更新 IPC。
 * index.html / preload / index.js 的 .backup 在热更新后自动同步保鲜。
 * 供 main-bridge / preload-bridge 共用（Node 上下文）。
 */
'use strict';

var fs = require('fs');
var path = require('path');
var normalizeEnv = require('./env-config.cjs');

var MARKER_BEGIN = '// BetterHeyboxChat:begin';
var MARKER_END = '// BetterHeyboxChat:end';
var HTML_MARKER = '<!-- BetterHeyboxChat:begin -->';

var PRELOAD_SNIPPET = [
  MARKER_BEGIN,
  "try { require('../../betterheyboxchat/preload-bridge.js'); } catch (e) { console.error('[BetterHeyboxChat] preload bridge failed:', e); }",
  MARKER_END,
].join('\n');

var HTML_SNIPPET =
  HTML_MARKER +
  '<script src="../betterheyboxchat/webpack-hook.js"></script>' +
  '<script src="../betterheyboxchat/loader.js"></script>';

var INDEX_SNIPPET = [
  MARKER_BEGIN,
  "try { require('./betterheyboxchat/main-bridge.js'); } catch (e) { console.error('[BetterHeyboxChat] main bridge failed:', e); }",
  MARKER_END,
].join('\n');

var BLOCK_FILE = 'update-block.json';
var STATUS_FILE = 'patch-status.json';
var BACKUP_DIR = '.backup';
var UPDATE_CHECK_PATH = '/chatroom/v2/settings/version/update/check';
var UPDATE_CONTENT_PATH = '/chatroom/v2/settings/version/content';
var UPDATE_API_FILTER = ['*://*/chatroom/v2/settings/version/*'];

function resolveAppDir(runtimeDir) {
  return path.join(runtimeDir, '..');
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    var raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : fallback;
  } catch (err) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function hasBlockUpdatePlugin() {
  try {
    var pluginStore = require('./plugin-store.js');
    var list = pluginStore.listUserPlugins() || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === 'block-update') return true;
    }
  } catch (err) {}
  return false;
}

function isUpdateApiUrl(url) {
  var text = String(url || '');
  return text.indexOf(UPDATE_CHECK_PATH) !== -1 || text.indexOf(UPDATE_CONTENT_PATH) !== -1;
}

function shouldBlockUpdateApi(flags, url) {
  flags = flags || {};
  var text = String(url || '');
  if (text.indexOf(UPDATE_CHECK_PATH) !== -1) return !!flags.client;
  if (text.indexOf(UPDATE_CONTENT_PATH) !== -1) return !!flags.hotfix;
  return false;
}

function readBlockFlags(runtimeDir) {
  if (!hasBlockUpdatePlugin()) {
    return { client: false, hotfix: false };
  }
  var saved = readJson(path.join(runtimeDir, BLOCK_FILE), {});
  return {
    client: !!saved.client,
    hotfix: !!saved.hotfix,
  };
}

function ensureDefaultBlockFlags(runtimeDir) {
  if (!hasBlockUpdatePlugin()) return { client: false, hotfix: false };
  var filePath = path.join(runtimeDir, BLOCK_FILE);
  if (fs.existsSync(filePath)) return readBlockFlags(runtimeDir);
  return writeBlockFlags(runtimeDir, { client: true, hotfix: true });
}

function writeBlockFlags(runtimeDir, flags) {
  flags = flags || {};
  var next = {
    client: !!flags.client,
    hotfix: !!flags.hotfix,
  };
  writeJson(path.join(runtimeDir, BLOCK_FILE), next);
  return next;
}

function readStatus(runtimeDir) {
  return readJson(path.join(runtimeDir, STATUS_FILE), null);
}

function writeStatus(runtimeDir, status) {
  writeJson(path.join(runtimeDir, STATUS_FILE), status);
  return status;
}

function stripHtmlSnippet(content) {
  var out = String(content || '').split(HTML_SNIPPET).join('');
  out = out.replace(/<script\b[^>]*\bsrc=["']\.\.\/betterheyboxchat\/(?:webpack-hook|loader)\.js["'][^>]*>\s*<\/script>/gi, '');
  out = out.split(HTML_MARKER).join('');
  return out;
}

function stripMarkedBlock(content) {
  var text = String(content || '');
  var start = text.indexOf(MARKER_BEGIN);
  var endIndex = text.indexOf(MARKER_END);
  if (start === -1 && endIndex === -1) return text;
  if (start === -1 || endIndex < start ||
      text.indexOf(MARKER_BEGIN, start + MARKER_BEGIN.length) !== -1 ||
      text.indexOf(MARKER_END, endIndex + MARKER_END.length) !== -1) {
    return null;
  }
  var before = text.slice(0, start).replace(/\s*$/, '');
  var after = text.slice(endIndex + MARKER_END.length).replace(/^\s*/, '');
  if (!before) return after ? (after.slice(-1) === '\n' ? after : after + '\n') : '';
  if (!after) return before + '\n';
  return before + '\n\n' + after;
}

function repairHtml(appDir, result) {
  var filePath = path.join(appDir, 'webapp', 'index.html');
  if (!fs.existsSync(filePath)) {
    result.missing.push('webapp/index.html');
    return;
  }
  var original = fs.readFileSync(filePath, 'utf8');
  if (
    original.indexOf(HTML_MARKER) !== -1 &&
    original.indexOf('webpack-hook.js') !== -1 &&
    original.indexOf('loader.js') !== -1
  ) {
    result.intact.push('webapp/index.html');
    return;
  }
  var cleaned = stripHtmlSnippet(original);
  var headRe = /<head(\s[^>]*)?>/i;
  var injected = headRe.test(cleaned)
    ? cleaned.replace(headRe, function (match) {
        return match + HTML_SNIPPET;
      })
    : HTML_SNIPPET + cleaned;
  fs.writeFileSync(filePath, injected, 'utf8');
  result.repaired.push('webapp/index.html');
}

function repairPreload(appDir, result) {
  var filePath = path.join(appDir, 'source', 'preload', 'index.js');
  if (!fs.existsSync(filePath)) {
    result.missing.push('source/preload/index.js');
    return;
  }
  var original = fs.readFileSync(filePath, 'utf8');
  var cleaned = stripMarkedBlock(original);
  if (cleaned === null) {
    result.ambiguous.push('source/preload/index.js');
    return;
  }
  if (
    original.indexOf(MARKER_BEGIN) !== -1 &&
    original.indexOf(MARKER_END) !== -1 &&
    original.indexOf('preload-bridge.js') !== -1
  ) {
    result.intact.push('source/preload/index.js');
    return;
  }
  fs.writeFileSync(filePath, cleaned.replace(/\s*$/, '') + '\n\n' + PRELOAD_SNIPPET + '\n', 'utf8');
  result.repaired.push('source/preload/index.js');
}

function repairIndexJs(appDir, result) {
  var filePath = path.join(appDir, 'index.js');
  if (!fs.existsSync(filePath)) {
    result.missing.push('index.js');
    return;
  }
  var original = fs.readFileSync(filePath, 'utf8');
  var cleaned = stripMarkedBlock(original);
  if (cleaned === null) {
    result.ambiguous.push('index.js');
    return;
  }
  if (
    original.indexOf(MARKER_BEGIN) !== -1 &&
    original.indexOf(MARKER_END) !== -1 &&
    original.indexOf('main-bridge.js') !== -1
  ) {
    result.intact.push('index.js');
    return;
  }
  fs.writeFileSync(filePath, INDEX_SNIPPET + '\n\n' + cleaned.replace(/^\s*/, ''), 'utf8');
  result.repaired.push('index.js');
}

function repairEnv(appDir, result) {
  var filePath = path.join(appDir, 'env.js');
  if (!fs.existsSync(filePath)) return;
  var original = fs.readFileSync(filePath, 'utf8');
  var updated = normalizeEnv(original);
  if (updated === original) return;
  fs.writeFileSync(filePath, updated, 'utf8');
  result.envFixed = true;
}

function htmlLocalAssetRefs(html) {
  var refs = [];
  var re = /(?:^|\s)(?:src|href)\s*=\s*(["'])(.*?)\1/gi;
  var match;
  while ((match = re.exec(html))) {
    var rel = localWebappAsset(match[2]);
    if (rel) refs.push(rel);
  }
  return refs;
}

function localWebappAsset(value) {
  var pathOnly = String(value || '').trim().split(/[?#]/)[0];
  if (
    !pathOnly ||
    pathOnly.charAt(0) === '#' ||
    pathOnly.charAt(0) === '/' ||
    pathOnly.indexOf('//') === 0 ||
    pathOnly.indexOf('://') !== -1 ||
    pathOnly.indexOf('..') !== -1
  ) {
    return '';
  }
  return pathOnly;
}

function htmlLocalAssetsExist(webappDir, html) {
  var refs = htmlLocalAssetRefs(html);
  if (!refs.length) return null;
  for (var i = 0; i < refs.length; i++) {
    var filePath = path.join(webappDir, refs[i]);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
  }
  return true;
}

function syncHtmlBackup(appDir, result) {
  var runtimeDir = path.join(appDir, 'betterheyboxchat');
  var livePath = path.join(appDir, 'webapp', 'index.html');
  if (!fs.existsSync(runtimeDir) || !fs.existsSync(livePath)) return;
  var official = stripHtmlSnippet(fs.readFileSync(livePath, 'utf8'));
  var webappDir = path.join(appDir, 'webapp');
  if (htmlLocalAssetsExist(webappDir, official) !== true) return;
  var backupPath = path.join(runtimeDir, BACKUP_DIR, 'webapp', 'index.html');
  if (!fs.existsSync(backupPath) || fs.readFileSync(backupPath, 'utf8') !== official) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(backupPath, official, 'utf8');
    result.htmlBackupRefreshed = true;
  }
}

function syncJsBackups(appDir, result) {
  var runtimeDir = path.join(appDir, 'betterheyboxchat');
  if (!fs.existsSync(runtimeDir)) return;
  var targets = [
    path.join('source', 'preload', 'index.js'),
    'index.js',
  ];
  for (var i = 0; i < targets.length; i++) {
    var rel = targets[i];
    var livePath = path.join(appDir, rel);
    if (!fs.existsSync(livePath)) continue;
    var cleanJs = stripMarkedBlock(fs.readFileSync(livePath, 'utf8'));
    if (cleanJs === null || !cleanJs.trim()) continue;
    var backupPath = path.join(runtimeDir, BACKUP_DIR, rel);
    if (!fs.existsSync(backupPath) || fs.readFileSync(backupPath, 'utf8') !== cleanJs) {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, cleanJs, 'utf8');
      result.jsBackupRefreshed = true;
    }
  }
}

function ensurePatches(appDir) {
  var result = {
    repaired: [],
    intact: [],
    ambiguous: [],
    missing: [],
    envFixed: false,
    htmlBackupRefreshed: false,
    jsBackupRefreshed: false,
    at: new Date().toISOString(),
  };
  repairHtml(appDir, result);
  syncHtmlBackup(appDir, result);
  repairPreload(appDir, result);
  repairIndexJs(appDir, result);
  syncJsBackups(appDir, result);
  repairEnv(appDir, result);

  var runtimeDir = path.join(appDir, 'betterheyboxchat');
  if (fs.existsSync(runtimeDir)) {
    writeStatus(runtimeDir, result);
  }
  return result;
}

function isBlockedChannel(channel) {
  return (
    channel === 'update-client' ||
    channel === 'updateAsarResource' ||
    channel === 'setAsarVersion' ||
    channel === 'exe-update:status' ||
    channel === 'exe-update:download' ||
    channel === 'exe-update:install-now'
  );
}

function blockedHandleResponse(channel) {
  if (channel === 'exe-update:status') {
    return {
      status: 'idle',
      ok: false,
      blocked: true,
      message: 'BetterHeyboxChat 已屏蔽客户端更新',
    };
  }
  if (channel === 'exe-update:download' || channel === 'exe-update:install-now') {
    return {
      status: 'blocked',
      ok: false,
      blocked: true,
      message: 'BetterHeyboxChat 已屏蔽客户端更新',
    };
  }
  return { ok: false, blocked: true };
}

function shouldInterceptChannel(channel, flags, event) {
  if (
    (channel === 'update-client' ||
      channel === 'exe-update:status' ||
      channel === 'exe-update:download' ||
      channel === 'exe-update:install-now') &&
    flags.client
  ) {
    if (channel === 'update-client' && event && event.sender && typeof event.sender.send === 'function') {
      try {
        event.sender.send('update-result', {
          ok: false,
          blocked: true,
          message: 'BetterHeyboxChat 已屏蔽客户端更新',
        });
      } catch (err) {}
    }
    return true;
  }
  if ((channel === 'updateAsarResource' || channel === 'setAsarVersion') && flags.hotfix) {
    if (channel === 'updateAsarResource' && event && event.sender && typeof event.sender.send === 'function') {
      try {
        // 1.63.0 updateAsar 收到 'error' 会回退触发 downloadExeUpdate，发 'blocked' 中止热更且不触发回退
        event.sender.send('updateAsarResource:callback', 'blocked', {
          blocked: true,
          message: 'BetterHeyboxChat 已屏蔽热更新',
        });
      } catch (err) {}
    }
    return true;
  }
  return false;
}

function wrapIpcMain(ipcMain, getFlags) {
  if (!ipcMain || typeof ipcMain.on !== 'function' || ipcMain.__bhchat_update_wrap) return ipcMain;
  ipcMain.__bhchat_update_wrap = true;

  var origOn = ipcMain.on.bind(ipcMain);
  ipcMain.on = function (channel, listener) {
    if (isBlockedChannel(channel) && typeof listener === 'function') {
      return origOn(channel, function (event) {
        var flags = typeof getFlags === 'function' ? getFlags() || {} : {};
        if (shouldInterceptChannel(channel, flags, event)) return;
        return listener.apply(this, arguments);
      });
    }
    return origOn.apply(this, arguments);
  };

  if (typeof ipcMain.once === 'function') {
    var origOnce = ipcMain.once.bind(ipcMain);
    ipcMain.once = function (channel, listener) {
      if (isBlockedChannel(channel) && typeof listener === 'function') {
        return origOnce(channel, function (event) {
          var flags = typeof getFlags === 'function' ? getFlags() || {} : {};
          if (shouldInterceptChannel(channel, flags, event)) return;
          return listener.apply(this, arguments);
        });
      }
      return origOnce.apply(this, arguments);
    };
  }

  if (typeof ipcMain.handle === 'function') {
    var origHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = function (channel, listener) {
      if (isBlockedChannel(channel) && typeof listener === 'function') {
        return origHandle(channel, function (event) {
          var flags = typeof getFlags === 'function' ? getFlags() || {} : {};
          if (shouldInterceptChannel(channel, flags, event)) {
            return blockedHandleResponse(channel);
          }
          return listener.apply(this, arguments);
        });
      }
      return origHandle.apply(this, arguments);
    };
  }

  return ipcMain;
}

function attachUpdateApiFilter(session, getFlags) {
  if (!session || !session.webRequest || typeof session.webRequest.onBeforeRequest !== 'function') {
    return session;
  }
  if (session.webRequest.__bhchat_update_api) return session;
  session.webRequest.__bhchat_update_api = true;
  session.webRequest.onBeforeRequest({ urls: UPDATE_API_FILTER }, function (details, callback) {
    try {
      var flags = typeof getFlags === 'function' ? getFlags() || {} : {};
      if (shouldBlockUpdateApi(flags, details && details.url)) {
        callback({ cancel: true });
        return;
      }
    } catch (err) {
      /* ensure callback is always invoked */
    }
    callback({});
  });
  return session;
}

module.exports = {
  MARKER_BEGIN: MARKER_BEGIN,
  MARKER_END: MARKER_END,
  HTML_MARKER: HTML_MARKER,
  PRELOAD_SNIPPET: PRELOAD_SNIPPET,
  HTML_SNIPPET: HTML_SNIPPET,
  INDEX_SNIPPET: INDEX_SNIPPET,
  BLOCK_FILE: BLOCK_FILE,
  STATUS_FILE: STATUS_FILE,
  UPDATE_CHECK_PATH: UPDATE_CHECK_PATH,
  UPDATE_CONTENT_PATH: UPDATE_CONTENT_PATH,
  UPDATE_API_FILTER: UPDATE_API_FILTER,
  resolveAppDir: resolveAppDir,
  stripMarkedBlock: stripMarkedBlock,
  ensurePatches: ensurePatches,
  readBlockFlags: readBlockFlags,
  writeBlockFlags: writeBlockFlags,
  ensureDefaultBlockFlags: ensureDefaultBlockFlags,
  readStatus: readStatus,
  writeStatus: writeStatus,
  isUpdateApiUrl: isUpdateApiUrl,
  shouldBlockUpdateApi: shouldBlockUpdateApi,
  wrapIpcMain: wrapIpcMain,
  attachUpdateApiFilter: attachUpdateApiFilter,
};
