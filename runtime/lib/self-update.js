/**
 * BHC 本体更新：清单比较、镜像下载、拉起静默安装器。
 * preload 里 require；纯函数也可被 ci-test 引用。
 */
'use strict';

var DEFAULT_MIRROR = 'https://gh.qmqaq.top/';
var REPO_DOWNLOAD = 'https://github.com/BetterSomething/BetterHeyboxChat/releases/download/';
var LATEST_MANIFEST =
  'https://github.com/BetterSomething/BetterHeyboxChat/releases/latest/download/update.json';
var DEV_MANIFEST =
  'https://github.com/BetterSomething/BetterHeyboxChat/releases/download/dev/update.json';
var API_LATEST =
  'https://api.github.com/repos/BetterSomething/BetterHeyboxChat/releases/latest';
var API_DEV =
  'https://api.github.com/repos/BetterSomething/BetterHeyboxChat/releases/tags/dev';
var MAX_JSON_BYTES = 512 * 1024;
var MAX_INSTALLER_BYTES = 40 * 1024 * 1024;
var USER_AGENT = 'BetterHeyboxChat-self-update';
var DEFAULT_THREADS = 4;
var MAX_THREADS = 8;
var MIN_PART_BYTES = 256 * 1024;

var verifiedInstallers = new Map();
var activeDownloadPromise = null;
var activeDownloadArtifact = '';

function normalizeMirrorPrefix(mirror) {
  var raw = String(mirror || '').trim();
  if (!raw) raw = DEFAULT_MIRROR;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    raw = 'https://' + raw.replace(/^\/+/, '');
  }
  try {
    var parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_MIRROR;
    }
    raw = parsed.href;
  } catch (err) {
    return DEFAULT_MIRROR;
  }
  if (raw.charAt(raw.length - 1) !== '/') raw += '/';
  return raw;
}

function joinMirrorUrl(mirror, target) {
  return normalizeMirrorPrefix(mirror) + String(target || '').replace(/^\/+/, '');
}

function directManifestUrl(channel) {
  return channel === 'release' ? LATEST_MANIFEST : DEV_MANIFEST;
}

function manifestUrl(channel, mirror) {
  return joinMirrorUrl(mirror, directManifestUrl(channel));
}

function apiUrl(channel) {
  return channel === 'release' ? API_LATEST : API_DEV;
}

function installerUrl(manifest, mirror) {
  if (!manifest || !manifest.tag || !manifest.artifact) return '';
  if (
    !/^[A-Za-z0-9._-]+$/.test(String(manifest.tag)) ||
    String(manifest.tag).indexOf('..') !== -1 ||
    !/^bhchat-installer-[A-Za-z0-9._-]+\.exe$/.test(String(manifest.artifact)) ||
    String(manifest.artifact).indexOf('..') !== -1
  ) {
    return '';
  }
  return joinMirrorUrl(mirror, REPO_DOWNLOAD + manifest.tag + '/' + manifest.artifact);
}

function stripV(value) {
  var text = String(value || '').trim();
  return text.charAt(0) === 'v' || text.charAt(0) === 'V' ? text.slice(1) : text;
}

function parseSemver(value) {
  var parts = stripV(value).split('.');
  if (parts.length !== 3) return null;
  var nums = parts.map(function (part) {
    return /^\d+$/.test(part) ? parseInt(part, 10) : NaN;
  });
  if (nums.some(function (n) { return !isFinite(n); })) return null;
  return nums;
}

function normalizeSha(value) {
  var cleaned = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
  if (!/^[0-9a-f]+$/.test(cleaned)) return '';
  return cleaned;
}

function shaEqual(a, b) {
  var left = normalizeSha(a);
  var right = normalizeSha(b);
  if (!/^[0-9a-f]{7,64}$/.test(left) || !/^[0-9a-f]{7,64}$/.test(right)) return false;
  var len = Math.min(left.length, right.length);
  return left.slice(0, len) === right.slice(0, len);
}

function hasUpdate(local, remote) {
  if (!remote || !remote.version) return false;
  var channel = (local && local.channel) || 'dev';
  if (channel === 'release') {
    var remoteVer = parseSemver(remote.version);
    var localVer = parseSemver(local && local.version);
    if (!remoteVer) return false;
    if (!localVer) return true;
    for (var i = 0; i < 3; i++) {
      if (remoteVer[i] > localVer[i]) return true;
      if (remoteVer[i] < localVer[i]) return false;
    }
    return false;
  }
  var localSha = (local && (local.version || local.commit)) || '';
  return !shaEqual(localSha, remote.version || remote.commit);
}

function isIgnored(ignored, remote) {
  if (!ignored || !remote) return false;
  return (
    String(ignored.channel || '') === String(remote.channel || '') &&
    String(ignored.version || '') === String(remote.version || '')
  );
}

function normalizeSha256(value) {
  var cleaned = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
  if (!cleaned) return '';
  return /^[0-9a-f]+$/.test(cleaned) ? cleaned : '';
}

function parseManifest(raw) {
  var src = raw;
  if (typeof raw === 'string') {
    try {
      src = JSON.parse(raw);
    } catch (err) {
      return { ok: false, error: 'update.json 不是合法 JSON' };
    }
  }
  if (!src || typeof src !== 'object') return { ok: false, error: 'update.json 无效' };
  var version = String(src.version || '').trim();
  var channel = src.channel === 'release' ? 'release' : 'dev';
  var artifact = String(src.artifact || '').trim();
  var tag = String(src.tag || '').trim() || (channel === 'release' ? 'v' + version : 'dev');
  if (!version || !artifact) return { ok: false, error: 'update.json 缺少 version/artifact' };
  if (
    artifact.indexOf('/') !== -1 ||
    artifact.indexOf('\\') !== -1 ||
    artifact.indexOf('..') !== -1 ||
    !/^bhchat-installer-[A-Za-z0-9._-]+\.exe$/.test(artifact)
  ) {
    return { ok: false, error: '安装包文件名不合法' };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(tag) || tag.indexOf('..') !== -1) {
    return { ok: false, error: 'Release tag 不合法' };
  }
  return {
    ok: true,
    manifest: {
      version: version,
      channel: channel,
      commit: String(src.commit || version).trim(),
      tag: tag,
      artifact: artifact,
      sha256: normalizeSha256(src.sha256),
      notes: String(src.notes || ''),
      publishedAt: String(src.publishedAt || ''),
    },
  };
}

function pickInstallerAsset(assets) {
  var list = Array.isArray(assets) ? assets : [];
  for (var i = 0; i < list.length; i++) {
    var name = String((list[i] && list[i].name) || '');
    if (name.indexOf('..') === -1 && /^bhchat-installer-[A-Za-z0-9._-]+\.exe$/.test(name)) {
      return list[i];
    }
  }
  return null;
}

function manifestFromGithubApi(apiJson, channel) {
  if (!apiJson || typeof apiJson !== 'object') {
    return { ok: false, error: 'GitHub API 响应无效' };
  }
  var asset = pickInstallerAsset(apiJson.assets);
  if (!asset) return { ok: false, error: 'Release 没有安装包' };
  var tag = String(apiJson.tag_name || '').trim();
  var version =
    channel === 'release'
      ? stripV(tag || apiJson.name)
      : String(asset.name || '').replace(/^bhchat-installer-/, '').replace(/\.exe$/i, '');
  return parseManifest({
    version: version,
    channel: channel === 'release' ? 'release' : 'dev',
    commit: String(apiJson.target_commitish || version).slice(0, 7),
    tag: tag || (channel === 'release' ? 'v' + version : 'dev'),
    artifact: asset.name,
    sha256: asset.digest,
    notes: String(apiJson.body || '').split(/\r?\n/).filter(Boolean).slice(0, 6).join('\n').slice(0, 400),
    publishedAt: apiJson.published_at || '',
  });
}

function resolveInstallRoot(appDir) {
  var fs = require('fs');
  var path = require('path');
  var resolved = path.resolve(String(appDir || ''));

  // 1) 优先匹配标准结构 .../<verDir>/resources/versions/<innerVer>/app -> 返回 <verDir> 的上一级安装根目录
  var cur = resolved;
  for (var step = 0; step < 6; step++) {
    var baseName = path.basename(cur).toLowerCase();
    var p1 = path.dirname(cur);
    var p2 = path.dirname(p1);
    var p3 = path.dirname(p2);
    var p4 = path.dirname(p3);
    var p5 = path.dirname(p4);
    if (
      baseName === 'app' &&
      path.basename(p2).toLowerCase() === 'versions' &&
      path.basename(p3).toLowerCase() === 'resources' &&
      p5 &&
      p5 !== p4
    ) {
      return p5;
    }
    if (p1 === cur) break;
    cur = p1;
  }

  // 2) 向上查找包含 HeyboxChat.exe 的祖先目录（若其父目录也有 HeyboxChat.exe 则取外层安装根）
  var exeHit = '';
  cur = resolved;
  for (var depth = 0; depth < 8; depth++) {
    try {
      if (fs.existsSync(path.join(cur, 'HeyboxChat.exe'))) {
        exeHit = cur;
      }
    } catch (err) {}
    var parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (exeHit) return exeHit;

  // 3) 回退默认上推 5 级
  return path.resolve(resolved, '..', '..', '..', '..', '..');
}

function tempDir() {
  return require('path').join(require('os').tmpdir(), 'BetterHeyboxChat');
}

function splitRanges(total, threads) {
  var size = Math.max(0, parseInt(total, 10) || 0);
  var count = Math.max(1, Math.min(MAX_THREADS, parseInt(threads, 10) || DEFAULT_THREADS));
  if (size <= 0) return [];
  while (count > 1 && Math.ceil(size / count) < MIN_PART_BYTES) count -= 1;
  var part = Math.ceil(size / count);
  var ranges = [];
  var start = 0;
  for (var i = 0; i < count && start < size; i++) {
    var end = Math.min(size - 1, start + part - 1);
    ranges.push({ start: start, end: end });
    start = end + 1;
  }
  return ranges;
}

function requestResponse(url, opts) {
  opts = opts || {};
  var maxBytes = opts.maxBytes || MAX_JSON_BYTES;
  var timeout = opts.timeout || 20000;
  var redirects = opts.redirects || 0;
  var extraHeaders = opts.headers || {};
  return new Promise(function (resolve, reject) {
    var settled = false;
    function doneResolve(val) {
      if (settled) return;
      settled = true;
      resolve(val);
    }
    function doneReject(err) {
      if (settled) return;
      settled = true;
      reject(err);
    }
    var parsedUrl;
    try {
      parsedUrl = new URL(String(url || ''));
    } catch (err) {
      doneReject(new Error('非法下载地址'));
      return;
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      doneReject(new Error('非法下载地址'));
      return;
    }
    var href = parsedUrl.toString();
    var lib = parsedUrl.protocol === 'https:' ? require('https') : require('http');
    var headers = { 'User-Agent': USER_AGENT, Accept: opts.accept || '*/*' };
    Object.keys(extraHeaders).forEach(function (key) {
      if (extraHeaders[key] != null) headers[key] = extraHeaders[key];
    });
    var reqOpts = { timeout: timeout, headers: headers };
    if (opts.agent && parsedUrl.protocol === 'https:') reqOpts.agent = opts.agent;
    var req = lib.get(href, reqOpts, function (res) {
      var loc = res.headers && res.headers.location;
      if (
        (res.statusCode === 301 ||
          res.statusCode === 302 ||
          res.statusCode === 303 ||
          res.statusCode === 307 ||
          res.statusCode === 308) &&
        loc
      ) {
        res.resume();
        if (redirects >= 5) {
          doneReject(new Error('重定向次数过多'));
          return;
        }
        var nextUrl;
        try {
          nextUrl = new URL(loc, href);
        } catch (err) {
          doneReject(new Error('非法重定向地址'));
          return;
        }
        if (parsedUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
          doneReject(new Error('禁止 HTTPS 重定向降级为 HTTP'));
          return;
        }
        if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
          doneReject(new Error('非法重定向协议'));
          return;
        }
        settled = true;
        resolve(requestResponse(nextUrl.toString(), Object.assign({}, opts, { redirects: redirects + 1 })));
        return;
      }
      if (opts.allowStatuses) {
        var allowed = opts.allowStatuses.indexOf(res.statusCode) >= 0;
        if (!allowed) {
          res.resume();
          doneReject(new Error('下载失败 HTTP ' + res.statusCode));
          return;
        }
      } else if (res.statusCode !== 200) {
        res.resume();
        doneReject(new Error('下载失败 HTTP ' + res.statusCode));
        return;
      }
      var chunks = [];
      var received = 0;
      var announced = parseInt(res.headers['content-length'], 10) || 0;
      res.on('data', function (chunk) {
        if (settled) return;
        received += chunk.length;
        if (received > maxBytes) {
          req.destroy();
          doneReject(new Error('文件过大'));
          return;
        }
        if (typeof opts.onProgress === 'function') {
          opts.onProgress({ received: received, total: announced });
        }
        chunks.push(chunk);
      });
      res.on('error', function (err) {
        doneReject(err);
      });
      res.on('end', function () {
        if (settled) return;
        doneResolve({
          statusCode: res.statusCode,
          headers: res.headers || {},
          buffer: Buffer.concat(chunks),
        });
      });
    });
    if (opts.onRequest) opts.onRequest(req);
    req.on('error', function (err) {
      doneReject(err);
    });
    req.on('timeout', function () {
      req.destroy();
      doneReject(new Error('下载超时'));
    });
  });
}

function requestBuffer(url, opts) {
  return requestResponse(url, opts).then(function (res) {
    return res.buffer;
  });
}

function parseContentRangeTotal(header) {
  var match = /\/(\d+)\s*$/.exec(String(header || ''));
  return match ? parseInt(match[1], 10) : 0;
}

function probeRangeSupport(url, opts) {
  return requestResponse(url, {
    headers: { Range: 'bytes=0-0' },
    accept: opts.accept,
    timeout: opts.timeout || 20000,
    maxBytes: 16,
    allowStatuses: [200, 206],
    agent: opts.agent,
  }).then(function (res) {
    var total = parseContentRangeTotal(res.headers['content-range']);
    if (!total && res.statusCode === 200) {
      total = parseInt(res.headers['content-length'], 10) || 0;
    }
    return {
      ranged: res.statusCode === 206 && total > 0,
      total: total,
    };
  });
}

function downloadSingle(url, opts) {
  var received = 0;
  return requestBuffer(url, {
    maxBytes: opts.maxBytes,
    timeout: opts.timeout,
    accept: opts.accept,
    agent: opts.agent,
    onProgress: function (progress) {
      received = progress.received || 0;
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({
          received: received,
          total: progress.total || 0,
          threads: 1,
        });
      }
    },
  });
}

function downloadRanged(url, total, threads, opts) {
  var ranges = splitRanges(total, threads);
  if (ranges.length <= 1) return downloadSingle(url, opts);
  var received = ranges.map(function () {
    return 0;
  });
  var reqs = [];
  function report() {
    var sum = 0;
    for (var i = 0; i < received.length; i++) sum += received[i];
    if (typeof opts.onProgress === 'function') {
      opts.onProgress({ received: sum, total: total, threads: ranges.length });
    }
  }
  return Promise.all(
    ranges.map(function (range, index) {
      var expected = range.end - range.start + 1;
      return requestResponse(url, {
        headers: { Range: 'bytes=' + range.start + '-' + range.end },
        accept: opts.accept,
        timeout: opts.timeout,
        maxBytes: expected + 64,
        allowStatuses: [206],
        agent: opts.agent,
        onRequest: function (req) {
          reqs.push(req);
        },
        onProgress: function (progress) {
          received[index] = progress.received || 0;
          report();
        },
      }).then(function (res) {
        if (!res.buffer || res.buffer.length !== expected) {
          throw new Error('分段长度不符');
        }
        return res.buffer;
      });
    }),
  )
    .then(function (parts) {
      return Buffer.concat(parts);
    })
    .catch(function (err) {
      reqs.forEach(function (req) {
        try {
          req.destroy();
        } catch (destroyErr) {}
      });
      throw err;
    });
}

function isFullSha256(val) {
  return /^[0-9a-f]{64}$/.test(String(val || ''));
}

function mergeOfficialManifest(apiParsed, jsonParsed) {
  if (apiParsed && apiParsed.ok && jsonParsed && jsonParsed.ok) {
    var apiMan = apiParsed.manifest;
    var jsonMan = jsonParsed.manifest;
    if (jsonMan.artifact === apiMan.artifact && jsonMan.tag === apiMan.tag) {
      var merged = Object.assign({}, jsonMan);
      if (isFullSha256(apiMan.sha256)) {
        merged.sha256 = apiMan.sha256;
      }
      if (!merged.notes && apiMan.notes) {
        merged.notes = apiMan.notes;
      }
      if (!merged.publishedAt && apiMan.publishedAt) {
        merged.publishedAt = apiMan.publishedAt;
      }
      return { ok: true, manifest: merged };
    }
  }
  if (apiParsed && apiParsed.ok && isFullSha256(apiParsed.manifest.sha256)) {
    return apiParsed;
  }
  if (jsonParsed && jsonParsed.ok) {
    if (apiParsed && apiParsed.ok && isFullSha256(apiParsed.manifest.sha256)) {
      jsonParsed.manifest.sha256 = apiParsed.manifest.sha256;
    }
    return jsonParsed;
  }
  if (apiParsed && apiParsed.ok) {
    return apiParsed;
  }
  return null;
}

function fetchManifest(opts) {
  opts = opts || {};
  var channel = opts.channel === 'release' ? 'release' : 'dev';
  var mirror = opts.mirror || DEFAULT_MIRROR;

  function fetchOfficialApi() {
    return requestBuffer(apiUrl(channel), {
      accept: 'application/vnd.github+json',
      timeout: 15000,
    }).then(function (buf) {
      var json;
      try {
        json = JSON.parse(buf.toString('utf8'));
      } catch (err) {
        return { ok: false, error: 'GitHub API 不是 JSON' };
      }
      return manifestFromGithubApi(json, channel);
    });
  }

  function fetchUpdateJson(url, timeoutMs) {
    return requestBuffer(url, {
      accept: 'application/json',
      timeout: timeoutMs || 15000,
    }).then(function (buf) {
      return parseManifest(buf.toString('utf8'));
    });
  }

  var apiResult = null;
  var lastErr = null;

  return fetchOfficialApi()
    .then(
      function (parsed) {
        if (parsed && parsed.ok) {
          apiResult = parsed;
        }
        // 继续尝试官方 update.json 以补齐完整更新说明或 sha256（若 API 无 digest）
        return fetchUpdateJson(directManifestUrl(channel), 12000).catch(function (err) {
          lastErr = err;
          return null;
        });
      },
      function (err) {
        lastErr = err;
        return fetchUpdateJson(directManifestUrl(channel), 15000).catch(function (directErr) {
          lastErr = directErr;
          return null;
        });
      },
    )
    .then(function (directParsed) {
      var merged = mergeOfficialManifest(apiResult, directParsed);
      if (merged && merged.ok && isFullSha256(merged.manifest.sha256)) {
        return merged;
      }
      // 当官方直连均因网络问题失败（或官方 API 缺少 sha256 且直连 update.json 不可达）时，回退加速镜像
      return fetchUpdateJson(manifestUrl(channel, mirror), 20000)
        .then(function (mirrorParsed) {
          if (apiResult && apiResult.ok) {
            var combined = mergeOfficialManifest(apiResult, mirrorParsed);
            if (combined && combined.ok) return combined;
          }
          if (mirrorParsed && mirrorParsed.ok) return mirrorParsed;
          if (merged && merged.ok) return merged;
          return mirrorParsed || { ok: false, error: '获取更新清单失败' };
        })
        .catch(function (mirrorErr) {
          if (merged && merged.ok) return merged;
          var errObj = mirrorErr || lastErr;
          return { ok: false, error: (errObj && errObj.message) || String(errObj || '检查更新失败') };
        });
    })
    .catch(function (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    });
}

function sha256Buffer(buf) {
  return require('crypto').createHash('sha256').update(buf).digest('hex');
}

function createDownloadAgent(threads) {
  var https = require('https');
  return new https.Agent({ keepAlive: true, maxSockets: Math.max(1, threads) });
}

function downloadInstaller(opts) {
  opts = opts || {};
  if (!opts.manifest) return Promise.reject(new Error('缺少清单'));
  var parsed = parseManifest(opts.manifest);
  if (!parsed.ok) {
    return Promise.reject(new Error(parsed.error || '更新清单无效'));
  }
  var manifest = parsed.manifest;
  if (!isFullSha256(manifest.sha256)) {
    return Promise.reject(new Error('安装包缺少有效的 SHA-256 校验值'));
  }

  if (activeDownloadPromise) {
    if (activeDownloadArtifact === manifest.artifact + ':' + manifest.sha256) {
      return activeDownloadPromise;
    }
    return Promise.reject(new Error('已有更新正在下载中'));
  }

  var url = installerUrl(manifest, opts.mirror || DEFAULT_MIRROR);
  if (!url) return Promise.reject(new Error('安装包地址无效'));
  var fs = require('fs');
  var path = require('path');
  var dir = path.resolve(tempDir());
  var dest = path.resolve(dir, manifest.artifact);
  var rel = path.relative(dir, dest);
  if (
    !rel ||
    rel.indexOf('..') === 0 ||
    path.isAbsolute(rel) ||
    rel.indexOf(path.sep) !== -1 ||
    rel.indexOf('/') !== -1 ||
    rel.indexOf('\\') !== -1
  ) {
    return Promise.reject(new Error('安装包目标路径不安全'));
  }

  var threads = Math.max(1, Math.min(MAX_THREADS, parseInt(opts.threads, 10) || DEFAULT_THREADS));
  var agent = createDownloadAgent(threads);
  var common = {
    maxBytes: MAX_INSTALLER_BYTES,
    timeout: 120000,
    onProgress: opts.onProgress,
    agent: agent,
  };
  function writeBuf(buf) {
    var actual = sha256Buffer(buf);
    if (actual !== manifest.sha256) {
      throw new Error('安装包校验失败');
    }
    fs.mkdirSync(dir, { recursive: true });
    var tmpFile =
      dest + '.part-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    fs.writeFileSync(tmpFile, buf);
    try {
      fs.renameSync(tmpFile, dest);
    } catch (renameErr) {
      fs.writeFileSync(dest, buf);
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (e) {}
    }
    var resolvedDest = path.resolve(dest);
    verifiedInstallers.set(resolvedDest, manifest.sha256);
    return resolvedDest;
  }

  activeDownloadArtifact = manifest.artifact + ':' + manifest.sha256;
  activeDownloadPromise = probeRangeSupport(url, common)
    .then(function (probe) {
      if (probe.ranged && probe.total > 0 && probe.total <= MAX_INSTALLER_BYTES) {
        return downloadRanged(url, probe.total, threads, common);
      }
      return downloadSingle(url, common);
    })
    .catch(function () {
      return downloadSingle(url, common);
    })
    .then(writeBuf)
    .finally(function () {
      activeDownloadPromise = null;
      activeDownloadArtifact = '';
      if (agent && typeof agent.destroy === 'function') agent.destroy();
    });

  return activeDownloadPromise;
}

function cleanupOldInstallers(keepName) {
  var fs = require('fs');
  var path = require('path');
  var dir = path.resolve(tempDir());
  try {
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir).forEach(function (name) {
      if (keepName && name === keepName) return;
      if (!/^bhchat-installer-/.test(name)) return;
      var target = path.resolve(dir, name);
      try {
        fs.unlinkSync(target);
        verifiedInstallers.delete(target);
      } catch (err) {}
    });
  } catch (err) {}
}

function quoteCmdArg(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

function isSafeCmdValue(value) {
  return !/[\r\n\0&|<>^%]/.test(String(value || ''));
}

function launchInstaller(exePath, installRoot) {
  var fs = require('fs');
  var path = require('path');
  if (!exePath || typeof exePath !== 'string' || !exePath.trim()) {
    return { ok: false, error: '拒绝启动未经校验的安装包' };
  }
  var resolved = path.resolve(String(exePath));
  if (!verifiedInstallers.has(resolved)) {
    return { ok: false, error: '拒绝启动未经校验的安装包' };
  }
  try {
    var stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.size > MAX_INSTALLER_BYTES ||
        sha256Buffer(fs.readFileSync(resolved)) !== verifiedInstallers.get(resolved)) {
      throw new Error('安装包已改变');
    }
  } catch (err) {
    verifiedInstallers.delete(resolved);
    return { ok: false, error: '安装包校验失败，请重新下载' };
  }
  if (!isSafeCmdValue(resolved)) {
    return { ok: false, error: '安装包路径包含非法字符' };
  }

  var args = ['--reinstall', '--yes'];
  if (installRoot != null && String(installRoot).trim() !== '') {
    var rootStr = path.resolve(String(installRoot));
    if (!isSafeCmdValue(rootStr) || !fs.existsSync(rootStr)) {
      return { ok: false, error: '安装目录不存在或包含非法字符' };
    }
    args.push('--path', rootStr);
  }

  var spawn = require('child_process').spawn;
  // 安装器会按进程镜像名（HeyboxChat.exe）关闭客户端进程以释放文件锁。
  // 通过 cmd /c start "" 异步拉起独立进程，使安装器脱离当前客户端控制台与作业对象，
  // 避免客户端主进程退出时连带终止尚未写完文件的安装器进程。
  var command = 'start "" ' + [resolved].concat(args).map(quoteCmdArg).join(' ');
  try {
    var child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', command], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.on('error', function (err) {
      console.warn('[BetterHeyboxChat] launchInstaller child error:', err);
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

module.exports = {
  DEFAULT_MIRROR: DEFAULT_MIRROR,
  normalizeMirrorPrefix: normalizeMirrorPrefix,
  joinMirrorUrl: joinMirrorUrl,
  manifestUrl: manifestUrl,
  installerUrl: installerUrl,
  hasUpdate: hasUpdate,
  isIgnored: isIgnored,
  parseManifest: parseManifest,
  manifestFromGithubApi: manifestFromGithubApi,
  resolveInstallRoot: resolveInstallRoot,
  fetchManifest: fetchManifest,
  splitRanges: splitRanges,
  downloadInstaller: downloadInstaller,
  cleanupOldInstallers: cleanupOldInstallers,
  launchInstaller: launchInstaller,
  sha256Buffer: sha256Buffer,
};
