/**
 * 插件包 manifest 校验、路径安全、纯文本洗白。
 * 不含 Node 独有逻辑；inspectDirectory 接受传入的 fs。
 */
'use strict';

var MAX_DESC_LENGTH = 100;
var MAX_NAME_LENGTH = 80;
var MAX_AUTHOR_LENGTH = 80;
var MAX_DIR_FILES = 256;
var MAX_DIR_FILE_BYTES = 20 * 1024 * 1024;
var MAX_DIR_TOTAL_BYTES = 40 * 1024 * 1024;
var ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function sanitizePlainText(value, maxLen) {
  var text = value == null ? '' : String(value);
  text = text.replace(/<[^>]*>/g, '');
  text = text.replace(/[<>]/g, '');
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (maxLen && text.length > maxLen) text = text.slice(0, maxLen);
  return text;
}

function sanitizeHttpUrl(value) {
  var raw = value == null ? '' : String(value).trim();
  if (!raw) return '';
  try {
    var url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.href;
  } catch (err) {
    return '';
  }
}

function normalizeRelPath(rel) {
  return String(rel || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
}

function isSafeRelPath(rel) {
  var n = normalizeRelPath(rel);
  if (!n) return false;
  if (/^[a-zA-Z]:/.test(n)) return false;
  var parts = n.split('/');
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] === '' || parts[i] === '.' || parts[i] === '..') return false;
  }
  return true;
}

function parseManifestFiles(src) {
  var out = [];
  var raw = src && src.files;
  if (!Array.isArray(raw)) return out;
  for (var i = 0; i < raw.length; i++) {
    var rel = normalizeRelPath(raw[i]);
    if (!isSafeRelPath(rel)) continue;
    if (out.indexOf(rel) === -1) out.push(rel);
  }
  return out;
}

function parseManifest(raw) {
  var src = raw;
  if (typeof raw === 'string') {
    try {
      src = JSON.parse(raw);
    } catch (err) {
      return { ok: false, error: 'manifest.json 不是合法 JSON' };
    }
  }
  if (!src || typeof src !== 'object') {
    return { ok: false, error: 'manifest.json 无效' };
  }
  var id = sanitizePlainText(src.id, 64);
  if (!ID_RE.test(id)) {
    return { ok: false, error: '插件 id 只能是小写字母、数字和连字符' };
  }
  var entry = normalizeRelPath(src.entry || 'index.js');
  if (!isSafeRelPath(entry)) {
    return { ok: false, error: 'entry 路径不合法' };
  }
  var style = src.style ? normalizeRelPath(src.style) : '';
  if (style && !isSafeRelPath(style)) {
    return { ok: false, error: 'style 路径不合法' };
  }
  return {
    ok: true,
    manifest: {
      id: id,
      name: sanitizePlainText(src.name || id, MAX_NAME_LENGTH) || id,
      version: sanitizePlainText(src.version || '0.0.0', 32) || '0.0.0',
      author: sanitizePlainText(src.author, MAX_AUTHOR_LENGTH),
      repository: sanitizeHttpUrl(src.repository),
      desc: sanitizePlainText(src.desc, MAX_DESC_LENGTH),
      minClientVersion: sanitizePlainText(src.minClientVersion, 32),
      enabled: src.enabled !== false,
      entry: entry,
      style: style || '',
      files: parseManifestFiles(src),
    },
  };
}

function fileMapKeys(map) {
  return Object.keys(map).map(normalizeRelPath);
}

function findPluginRoot(names) {
  var normalized = names.map(normalizeRelPath);
  if (normalized.indexOf('manifest.json') !== -1) return '';
  var roots = {};
  normalized.forEach(function (name) {
    var idx = name.indexOf('/');
    if (idx > 0) roots[name.slice(0, idx)] = true;
  });
  var rootList = Object.keys(roots);
  if (rootList.length === 1) {
    var prefix = rootList[0] + '/';
    if (normalized.indexOf(prefix + 'manifest.json') !== -1) return rootList[0];
  }
  return null;
}

function inspectFileMap(map) {
  var names = fileMapKeys(map);
  var bad = names.filter(function (n) {
    return !isSafeRelPath(n);
  });
  if (bad.length) {
    return { ok: false, error: 'zip/目录含有非法路径' };
  }
  var root = findPluginRoot(names);
  if (root === null) {
    return { ok: false, error: '未找到唯一的 manifest.json' };
  }
  var prefix = root ? root + '/' : '';
  var manifestRaw = map[prefix + 'manifest.json'] || map[normalizeRelPath(prefix + 'manifest.json')];
  if (!manifestRaw) {
    return { ok: false, error: '缺少 manifest.json' };
  }
  var parsed = parseManifest(
    Buffer.isBuffer(manifestRaw) ? manifestRaw.toString('utf8') : String(manifestRaw),
  );
  if (!parsed.ok) return parsed;
  var entryPath = prefix + parsed.manifest.entry;
  var hasEntry = Object.prototype.hasOwnProperty.call(map, entryPath);
  if (!hasEntry) {
    hasEntry = names.indexOf(normalizeRelPath(entryPath)) !== -1;
  }
  if (!hasEntry) {
    return { ok: false, error: '缺少入口文件 ' + parsed.manifest.entry };
  }
  var fileCount = 0;
  var totalBytes = 0;
  var keys = Object.keys(map);
  for (var i = 0; i < keys.length; i++) {
    var item = map[keys[i]];
    fileCount += 1;
    totalBytes += item ? item.length || Buffer.byteLength(String(item)) : 0;
  }
  return {
    ok: true,
    root: root,
    prefix: prefix,
    manifest: parsed.manifest,
    fileCount: fileCount,
    totalBytes: totalBytes,
    files: map,
  };
}

function walkDirectory(dir, fsApi, base, out, state) {
  state = state || { fileCount: 0, totalBytes: 0 };
  var pathMod = require('path');
  var statFn =
    typeof fsApi.lstatSync === 'function'
      ? function (p) {
          return fsApi.lstatSync(p);
        }
      : function (p) {
          return fsApi.statSync(p);
        };
  var entries = fsApi.readdirSync(dir);
  for (var i = 0; i < entries.length; i++) {
    var name = entries[i];
    if (name === '.' || name === '..' || name === 'node_modules' || name === '.git') continue;
    var full = pathMod.join(dir, name);
    var rel = pathMod.relative(base, full).replace(/\\/g, '/');
    var stat = statFn(full);
    if (stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      walkDirectory(full, fsApi, base, out, state);
    } else if (stat.isFile()) {
      if (!isSafeRelPath(rel)) {
        throw new Error('非法路径: ' + rel);
      }
      state.fileCount += 1;
      if (state.fileCount > MAX_DIR_FILES) {
        throw new Error('插件目录文件数超过 256 个上限');
      }
      if (typeof stat.size === 'number' && stat.size > MAX_DIR_FILE_BYTES) {
        throw new Error('单文件大小超过 20MB 上限: ' + rel);
      }
      var buf = fsApi.readFileSync(full);
      if (buf.length > MAX_DIR_FILE_BYTES) {
        throw new Error('单文件大小超过 20MB 上限: ' + rel);
      }
      state.totalBytes += buf.length;
      if (state.totalBytes > MAX_DIR_TOTAL_BYTES) {
        throw new Error('插件目录总大小超过 40MB 上限');
      }
      out[rel] = buf;
    }
  }
}

function inspectDirectory(dir, fsApi) {
  try {
    var map = {};
    walkDirectory(dir, fsApi, dir, map, { fileCount: 0, totalBytes: 0 });
    return inspectFileMap(map);
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

function normalizeVersionSegments(version) {
  var cleaned = String(version || '')
    .trim()
    .replace(/^[vV]/, '')
    .split(/[-+]/)[0];
  return cleaned.split('.').map(function (n) {
    return parseInt(n, 10) || 0;
  });
}

function compareClientVersion(clientVersion, minClientVersion) {
  if (!minClientVersion) return true;
  var cur = normalizeVersionSegments(clientVersion);
  var min = normalizeVersionSegments(minClientVersion);
  var len = Math.max(cur.length, min.length);
  for (var i = 0; i < len; i++) {
    var a = cur[i] || 0;
    var b = min[i] || 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
}

module.exports = {
  MAX_DESC_LENGTH: MAX_DESC_LENGTH,
  MAX_DIR_FILES: MAX_DIR_FILES,
  MAX_DIR_FILE_BYTES: MAX_DIR_FILE_BYTES,
  MAX_DIR_TOTAL_BYTES: MAX_DIR_TOTAL_BYTES,
  sanitizePlainText: sanitizePlainText,
  sanitizeHttpUrl: sanitizeHttpUrl,
  parseManifest: parseManifest,
  inspectFileMap: inspectFileMap,
  inspectDirectory: inspectDirectory,
  isSafeRelPath: isSafeRelPath,
  normalizeRelPath: normalizeRelPath,
  compareClientVersion: compareClientVersion,
  ID_RE: ID_RE,
};
