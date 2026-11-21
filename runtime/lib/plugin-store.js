/**
 * 用户插件目录读写：安装 / 卸载 / 列举。
 * 仅在 preload（Node）中使用。
 */
'use strict';

var fs = require('fs');
var os = require('os');
var path = require('path');
var pkg = require('./plugin-package.js');
var zip = require('./zip-inflate.js');
var registry = require('./plugin-registry.js');

var PROFILE_ENV = 'BETTERHEYBOXCHAT_PROFILE';
var APP_FOLDER = 'BetterHeyboxChat';
var POINTER_NAME = 'data-root.txt';

function configHome() {
  var appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appdata, APP_FOLDER);
}

function defaultDataRoot() {
  return configHome();
}

function getDataRoot() {
  var env = process.env[PROFILE_ENV];
  if (env && path.isAbsolute(env)) return env;
  try {
    var pointer = fs.readFileSync(path.join(configHome(), POINTER_NAME), 'utf8').trim();
    if (pointer && path.isAbsolute(pointer)) return pointer;
  } catch (err) {
    /* use default */
  }
  return defaultDataRoot();
}

function pluginsRoot() {
  return path.join(getDataRoot(), 'plugins');
}

function resolveSafePluginDir(id) {
  if (typeof id !== 'string' || !pkg.ID_RE.test(id)) return null;
  var root = path.resolve(pluginsRoot());
  var dest = path.resolve(root, id);
  var rel = path.relative(root, dest);
  if (
    !rel ||
    rel.indexOf('..') === 0 ||
    path.isAbsolute(rel) ||
    rel.indexOf(path.sep) !== -1 ||
    rel.indexOf('/') !== -1 ||
    rel.indexOf('\\') !== -1
  ) {
    return null;
  }
  return dest;
}

function readBundledIds() {
  try {
    var list = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugins.json'), 'utf8'));
    return list.map(function (item) {
      return item.id;
    });
  } catch (err) {
    return [];
  }
}

function listUserPlugins() {
  var root = pluginsRoot();
  var result = [];
  if (!fs.existsSync(root)) return result;
  var names = fs.readdirSync(root);
  for (var i = 0; i < names.length; i++) {
    var dir = resolveSafePluginDir(names[i]);
    if (!dir) continue;
    var manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      var parsed = pkg.parseManifest(fs.readFileSync(manifestPath, 'utf8'));
      if (!parsed.ok) continue;
      if (parsed.manifest.id !== names[i]) continue;
      parsed.manifest.source = 'user';
      parsed.manifest.dir = dir;
      result.push(parsed.manifest);
    } catch (err) {
      /* skip broken plugin */
    }
  }
  return result;
}

function previewFromInspect(inspected, source) {
  if (!inspected || !inspected.ok) return inspected || { ok: false, error: '安装数据无效' };
  var reparsed = pkg.parseManifest(inspected.manifest);
  if (!reparsed.ok) return reparsed;
  var bundled = readBundledIds();
  if (bundled.indexOf(reparsed.manifest.id) !== -1) {
    return { ok: false, error: '不能覆盖内置插件: ' + reparsed.manifest.id };
  }
  var dest = resolveSafePluginDir(reparsed.manifest.id);
  if (!dest) {
    return { ok: false, error: '非法插件目录' };
  }
  var files = inspected.files || {};
  var keys = Object.keys(files);
  var totalBytes = typeof inspected.totalBytes === 'number' ? inspected.totalBytes : 0;
  if (typeof inspected.totalBytes !== 'number') {
    for (var i = 0; i < keys.length; i++) {
      var buf = files[keys[i]];
      totalBytes += buf ? buf.length || Buffer.byteLength(String(buf)) : 0;
    }
  }
  return {
    ok: true,
    source: source,
    upgrade: fs.existsSync(path.join(dest, 'manifest.json')),
    manifest: reparsed.manifest,
    fileCount: typeof inspected.fileCount === 'number' ? inspected.fileCount : keys.length,
    totalBytes: totalBytes,
    root: inspected.root || '',
    prefix: inspected.prefix || '',
    files: files,
  };
}

function inspectZipBuffer(buffer) {
  var unzipped = zip.unzip(buffer);
  if (!unzipped.ok) return unzipped;
  return previewFromInspect(pkg.inspectFileMap(unzipped.files), 'zip');
}

function inspectZipPath(zipPath) {
  try {
    return inspectZipBuffer(fs.readFileSync(zipPath));
  } catch (err) {
    return { ok: false, error: '无法读取 zip: ' + ((err && err.message) || err) };
  }
}

function inspectFolderPath(folderPath) {
  var dir = folderPath;
  try {
    if (fs.statSync(folderPath).isFile()) {
      dir = path.dirname(folderPath);
    }
  } catch (err) {
    return { ok: false, error: '路径不存在' };
  }
  for (var i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) {
      return previewFromInspect(pkg.inspectDirectory(dir, fs), 'folder');
    }
    var parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { ok: false, error: '未找到 manifest.json' };
}

function writeInspected(inspected) {
  if (!inspected || !inspected.ok) {
    return (inspected && !inspected.ok && inspected) || { ok: false, error: '安装数据不完整' };
  }
  var reparsed = pkg.parseManifest(inspected && inspected.manifest);
  if (!reparsed.ok) return reparsed;
  var id = reparsed.manifest.id;
  var bundled = readBundledIds();
  if (bundled.indexOf(id) !== -1) {
    return { ok: false, error: '不能覆盖内置插件: ' + id };
  }
  var dest = resolveSafePluginDir(id);
  if (!dest) {
    return { ok: false, error: '非法插件目录' };
  }
  var tmp =
    dest +
    '.tmp-' +
    process.pid +
    '-' +
    Date.now() +
    '-' +
    Math.random().toString(36).slice(2, 8);
  var tmpResolved = path.resolve(tmp);
  try {
    if (fs.existsSync(tmpResolved)) fs.rmSync(tmpResolved, { recursive: true, force: true });
    fs.mkdirSync(tmpResolved, { recursive: true });
    var prefix = typeof inspected.prefix === 'string' ? inspected.prefix : '';
    var files = inspected.files || {};
    var writtenCount = 0;
    Object.keys(files).forEach(function (name) {
      var rel = pkg.normalizeRelPath(String(name).slice(prefix.length));
      if (!rel || !pkg.isSafeRelPath(rel)) return;
      var targetResolved = path.resolve(tmpResolved, rel);
      var innerRel = path.relative(tmpResolved, targetResolved);
      if (!innerRel || innerRel.indexOf('..') === 0 || path.isAbsolute(innerRel)) {
        throw new Error('非法插件文件路径: ' + rel);
      }
      fs.mkdirSync(path.dirname(targetResolved), { recursive: true });
      fs.writeFileSync(targetResolved, files[name]);
      writtenCount += 1;
    });
    if (writtenCount === 0) {
      throw new Error('插件包内没有可写入的文件');
    }
    fs.mkdirSync(path.resolve(pluginsRoot()), { recursive: true });
    var backup = tmpResolved + '.previous';
    var replacing = fs.existsSync(dest);
    if (replacing) fs.renameSync(dest, backup);
    try {
      fs.renameSync(tmpResolved, dest);
    } catch (swapErr) {
      if (replacing) {
        try {
          fs.renameSync(backup, dest);
        } catch (restoreErr) {
          throw new Error(swapErr.message + '；旧版保存在 ' + backup + '，恢复失败: ' + restoreErr.message);
        }
      }
      throw swapErr;
    }
    if (replacing) {
      try {
        fs.rmSync(backup, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.warn('[BetterHeyboxChat] 无法清理旧插件备份:', backup, cleanupErr);
      }
    }
    return { ok: true, id: id, dest: dest };
  } catch (err) {
    try {
      if (fs.existsSync(tmpResolved)) fs.rmSync(tmpResolved, { recursive: true, force: true });
    } catch (cleanup) {
      /* ignore */
    }
    return { ok: false, error: '写入插件失败: ' + ((err && err.message) || err) };
  }
}

function installZipBuffer(buffer) {
  var unzipped = zip.unzip(buffer);
  if (!unzipped.ok) return unzipped;
  return writeInspected(pkg.inspectFileMap(unzipped.files));
}

function installZipPath(zipPath) {
  try {
    return installZipBuffer(fs.readFileSync(zipPath));
  } catch (err) {
    return { ok: false, error: '无法读取 zip: ' + ((err && err.message) || err) };
  }
}

function installFolderPath(folderPath) {
  var inspected = inspectFolderPath(folderPath);
  if (!inspected.ok) return inspected;
  return writeInspected(inspected);
}

function uninstall(id) {
  var parsed = pkg.parseManifest({ id: id, name: id, version: '0', entry: 'index.js' });
  if (!parsed.ok) return { ok: false, error: '非法插件 id' };
  if (readBundledIds().indexOf(parsed.manifest.id) !== -1) {
    return { ok: false, error: '不能卸载内置插件' };
  }
  var dest = resolveSafePluginDir(parsed.manifest.id);
  if (!dest) return { ok: false, error: '非法插件 id' };
  if (!fs.existsSync(dest)) return { ok: false, error: '未安装该用户插件' };
  fs.rmSync(dest, { recursive: true, force: true });
  if (parsed.manifest.id === 'block-update') {
    try {
      var patchGuard = require('./patch-guard.js');
      patchGuard.writeBlockFlags(path.resolve(__dirname, '..'), { client: false, hotfix: false });
    } catch (err) {
      /* ignore */
    }
  }
  return { ok: true, id: parsed.manifest.id };
}

function inspectRemote(opts) {
  return registry.inspectRemote(opts).then(function (inspected) {
    if (!inspected.ok) return inspected;
    return previewFromInspect(inspected, inspected.source || 'remote');
  });
}

function installRemote(opts) {
  if (opts && opts.preview && opts.preview.files) {
    return Promise.resolve(writeInspected(opts.preview));
  }
  return inspectRemote(opts).then(function (preview) {
    if (!preview.ok) return preview;
    return writeInspected(preview);
  });
}

function installPreview(preview) {
  return writeInspected(preview || { ok: false, error: '安装数据不完整' });
}

function readUserFile(id, rel) {
  var pluginDir = resolveSafePluginDir(id);
  if (!pluginDir) return null;
  var normRel = pkg.normalizeRelPath(rel);
  if (!pkg.isSafeRelPath(normRel)) return null;
  var target = path.resolve(pluginDir, normRel);
  var relCheck = path.relative(pluginDir, target);
  if (!relCheck || relCheck.indexOf('..') === 0 || path.isAbsolute(relCheck)) return null;
  try {
    if (!fs.existsSync(target)) return null;
    var stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return fs.readFileSync(target);
  } catch (err) {
    return null;
  }
}

module.exports = {
  getDataRoot: getDataRoot,
  pluginsRoot: pluginsRoot,
  resolveSafePluginDir: resolveSafePluginDir,
  listUserPlugins: listUserPlugins,
  inspectZipBuffer: inspectZipBuffer,
  inspectZipPath: inspectZipPath,
  inspectFolderPath: inspectFolderPath,
  installZipBuffer: installZipBuffer,
  installZipPath: installZipPath,
  installFolderPath: installFolderPath,
  uninstall: uninstall,
  readUserFile: readUserFile,
  fetchRegistry: registry.fetchRegistry,
  resolveLocalRoot: registry.resolveLocalRoot,
  inspectRemote: inspectRemote,
  installRemote: installRemote,
  installPreview: installPreview,
};
