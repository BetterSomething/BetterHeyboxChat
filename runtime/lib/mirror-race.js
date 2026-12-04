/**
 * 公共多源并发优选模块：OpenList 分享直链解析 + 多 GitHub 镜像并发竞速与自动容灾。
 * 供 self-update.js（客户端更新）与 plugin-registry.js（插件市场）共用。
 */
'use strict';

var DEFAULT_MIRROR = 'https://gh.qmqaq.top/';
var DEFAULT_GITHUB_MIRRORS = [
  'https://gh.qmqaq.top/',
  'https://gh-proxy.com/',
  'https://cdn.gh-proxy.com/',
  'https://ghfast.top/',
  'https://ghproxy.net/',
];
var OPENLIST_ORIGIN = 'https://op.qmqaq.top';
var OPENLIST_SHARE_ROOT = '/@s/bhc-installer';
var OPENLIST_API_RETRIES = 2;
var DEFAULT_USER_AGENT = 'Mozilla/5.0 BetterHeyboxChat/1.0';
var DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024;
var sharedHttpsAgent = new (require('https').Agent)({ keepAlive: true, maxSockets: 8 });

var lastSourceReport = {
  scope: '',
  winner: '',
  winnerLabel: '',
  updatedAt: 0,
  results: [],
};

function sourceDisplayName(name) {
  var raw = String(name || '').trim();
  if (!raw) return '';
  if (raw === 'openlist') return 'BHC 主站 (op.qmqaq.top)';
  if (raw === 'github-direct') return 'GitHub 直连';
  try {
    return new URL(raw).hostname || raw;
  } catch (err) {
    return raw;
  }
}

function recordRaceResult(scope, winnerName, results) {
  var nextScope = String(scope || '');
  var incoming = Array.isArray(results) ? results.slice() : [];
  var list = incoming;
  if (nextScope !== 'probe' && incoming.length <= 1 && lastSourceReport.results.length > 1) {
    list = lastSourceReport.results.map(function (item) {
      if (winnerName && item.name === winnerName && incoming[0]) {
        return Object.assign({}, item, incoming[0]);
      }
      return item;
    });
  }
  lastSourceReport = {
    scope: nextScope,
    winner: String(winnerName || ''),
    winnerLabel: sourceDisplayName(winnerName),
    updatedAt: Date.now(),
    results: list,
  };
  return getSourceReport();
}

function buildProbeSourceNames(opts) {
  opts = opts || {};
  var mirrors = resolveMirrorPool(opts.mirror, opts.mirrors);
  var loopbackOnly = isLoopbackMirror(opts.mirror) && !Array.isArray(opts.mirrors);
  var names = [];
  if (opts.openlist !== false && (!loopbackOnly || !!opts.openlistOrigin)) {
    names.push('openlist');
  }
  for (var i = 0; i < mirrors.length; i++) {
    names.push(mirrors[i]);
  }
  if (opts.direct !== false && !loopbackOnly) {
    names.push('github-direct');
  }
  return names;
}

function getSourceReport(opts) {
  var expectedNames = buildProbeSourceNames(opts);
  var present = Object.create(null);
  for (var i = 0; i < lastSourceReport.results.length; i++) {
    var item = lastSourceReport.results[i];
    if (item && item.name) present[item.name] = true;
  }
  var hasAllSources = expectedNames.length > 0;
  for (var j = 0; j < expectedNames.length; j++) {
    if (!present[expectedNames[j]]) {
      hasAllSources = false;
      break;
    }
  }
  return {
    scope: lastSourceReport.scope,
    winner: lastSourceReport.winner,
    winnerLabel: lastSourceReport.winnerLabel,
    updatedAt: lastSourceReport.updatedAt,
    expectedCount: expectedNames.length,
    hasAllSources: hasAllSources,
    results: lastSourceReport.results.slice(),
  };
}

function normalizeMirrorPrefix(mirror, fallback) {
  var fb = fallback !== undefined ? fallback : DEFAULT_MIRROR;
  var raw = String(mirror || '').trim();
  if (!raw) raw = fb;
  if (!raw) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    raw = 'https://' + raw.replace(/^\/+/, '');
  }
  try {
    var parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fb;
    }
    raw = parsed.href;
  } catch (err) {
    return fb;
  }
  if (raw.charAt(raw.length - 1) !== '/') raw += '/';
  return raw;
}

function joinMirrorUrl(mirror, target, fallback) {
  var prefix = normalizeMirrorPrefix(mirror, fallback);
  if (!prefix) return '';
  return prefix + String(target || '').replace(/^\/+/, '');
}

function isLoopbackMirror(mirror) {
  var raw = String(mirror || '').trim();
  if (!raw) return false;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    raw = 'https://' + raw.replace(/^\/+/, '');
  }
  try {
    var host = new URL(raw).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch (err) {
    return false;
  }
}

function resolveMirrorPool(primaryMirror, extraMirrors) {
  var seen = Object.create(null);
  var out = [];
  function pushMirror(m) {
    var raw = String(m || '').trim();
    if (!raw) return;
    var norm = normalizeMirrorPrefix(raw);
    if (norm && !seen[norm]) {
      seen[norm] = true;
      out.push(norm);
    }
  }
  if (Array.isArray(extraMirrors) && extraMirrors.length > 0) {
    if (primaryMirror) pushMirror(primaryMirror);
    for (var i = 0; i < extraMirrors.length; i++) {
      pushMirror(extraMirrors[i]);
    }
    return out;
  }
  if (isLoopbackMirror(primaryMirror)) {
    pushMirror(primaryMirror);
    return out;
  }
  if (primaryMirror) pushMirror(primaryMirror);
  for (var j = 0; j < DEFAULT_GITHUB_MIRRORS.length; j++) {
    pushMirror(DEFAULT_GITHUB_MIRRORS[j]);
  }
  return out;
}

function requestResponse(url, opts) {
  opts = opts || {};
  var maxBytes = opts.maxBytes || DEFAULT_MAX_JSON_BYTES;
  var timeout = opts.timeout || 20000;
  var redirects = opts.redirects || 0;
  var extraHeaders = opts.headers || {};
  var userAgent = opts.userAgent || DEFAULT_USER_AGENT;
  return new Promise(function (resolve, reject) {
    var settled = false;
    var req = null;
    var deadlineTimer = setTimeout(function () {
      if (settled) return;
      if (req) {
        try {
          req.destroy();
        } catch (err) {}
      }
      doneReject(new Error('下载超时'));
    }, timeout);
    function clearDeadline() {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    }
    function doneResolve(val) {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(val);
    }
    function doneReject(err) {
      if (settled) return;
      settled = true;
      clearDeadline();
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
    var headers = { 'User-Agent': userAgent, Accept: opts.accept || '*/*' };
    Object.keys(extraHeaders).forEach(function (key) {
      if (extraHeaders[key] != null) headers[key] = extraHeaders[key];
    });
    var reqOpts = {
      timeout: timeout,
      headers: headers,
      agent: parsedUrl.protocol === 'https:' ? opts.agent || sharedHttpsAgent : undefined,
    };
    req = lib.get(href, reqOpts, function (res) {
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
        clearDeadline();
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
      res.on('error', doneReject);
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
    req.on('error', doneReject);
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

function requestJsonPost(url, payload, opts) {
  opts = opts || {};
  var timeout = opts.timeout || 10000;
  var maxBytes = opts.maxBytes || DEFAULT_MAX_JSON_BYTES;
  var userAgent = opts.userAgent || DEFAULT_USER_AGENT;
  return new Promise(function (resolve, reject) {
    var settled = false;
    var req = null;
    var deadlineTimer = setTimeout(function () {
      if (settled) return;
      if (req) {
        try {
          req.destroy();
        } catch (err) {}
      }
      doneReject(new Error('接口请求超时'));
    }, timeout);
    function clearDeadline() {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    }
    function doneResolve(val) {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(val);
    }
    function doneReject(err) {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(err);
    }
    var parsedUrl;
    try {
      parsedUrl = new URL(String(url || ''));
    } catch (err) {
      doneReject(new Error('非法接口地址'));
      return;
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      doneReject(new Error('非法接口地址'));
      return;
    }
    var bodyStr = JSON.stringify(payload || {});
    var lib = parsedUrl.protocol === 'https:' ? require('https') : require('http');
    var reqOpts = {
      method: 'POST',
      timeout: timeout,
      agent: parsedUrl.protocol === 'https:' ? opts.agent || sharedHttpsAgent : undefined,
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(bodyStr)),
      },
    };
    req = lib.request(parsedUrl.toString(), reqOpts, function (res) {
      var chunks = [];
      var received = 0;
      res.on('data', function (chunk) {
        if (settled) return;
        received += chunk.length;
        if (received > maxBytes) {
          req.destroy();
          doneReject(new Error('响应过大'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', doneReject);
      res.on('end', function () {
        if (settled) return;
        if (res.statusCode < 200 || res.statusCode >= 300) {
          doneReject(new Error('接口请求失败 HTTP ' + res.statusCode));
          return;
        }
        try {
          doneResolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          doneReject(new Error('接口返回不是合法 JSON'));
        }
      });
    });
    if (opts.onRequest) opts.onRequest(req);
    req.on('error', doneReject);
    req.on('timeout', function () {
      req.destroy();
      doneReject(new Error('接口请求超时'));
    });
    req.end(bodyStr);
  });
}

function delayMs(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function openlistShareDirectUrl(shareFilePath, opts) {
  opts = opts || {};
  var origin = String(opts.openlistOrigin || OPENLIST_ORIGIN).replace(/\/+$/, '');
  var rel = String(shareFilePath || '').replace(/^\/@s\//, '').replace(/^\/+/, '');
  return origin + '/sd/' + rel;
}

function openlistResolveAndFetch(shareFilePath, fetchFn, opts) {
  opts = opts || {};
  if (opts.openlistOrigin) {
    return openlistGetDownloadUrl(shareFilePath, opts).then(fetchFn);
  }
  var directUrl = openlistShareDirectUrl(shareFilePath, opts);
  return Promise.resolve(fetchFn(directUrl)).catch(function () {
    return Promise.resolve(fetchFn(directUrl)).catch(function () {
      return openlistGetDownloadUrl(
        shareFilePath,
        Object.assign({}, opts, { retries: 0 }),
      ).then(fetchFn);
    });
  });
}

function openlistGetDownloadUrl(shareFilePath, opts) {
  opts = opts || {};
  var origin = String(opts.openlistOrigin || OPENLIST_ORIGIN).replace(/\/+$/, '');
  var apiEndpoint = origin + '/api/fs/get';
  var attempts = 1 + (opts.retries != null ? opts.retries : OPENLIST_API_RETRIES);

  function attempt(n) {
    return requestJsonPost(
      apiEndpoint,
      { path: shareFilePath, password: '' },
      {
        timeout: opts.timeout || 8000,
        onRequest: opts.onRequest,
        agent: opts.agent,
        userAgent: opts.userAgent,
      },
    )
      .then(function (json) {
        if (!json || json.code !== 200 || !json.data) {
          throw new Error((json && json.message) || 'OpenList 解析失败');
        }
        var rawUrl = String(json.data.raw_url || '').trim();
        if (/^https?:\/\//i.test(rawUrl)) {
          return rawUrl;
        }
        var sign = String(json.data.sign || '').trim();
        if (sign) {
          return origin + '/d' + shareFilePath + '?sign=' + encodeURIComponent(sign);
        }
        throw new Error('OpenList 未返回可用下载地址');
      })
      .catch(function (err) {
        if (n < attempts) {
          return delayMs(300 * n).then(function () {
            return attempt(n + 1);
          });
        }
        throw err;
      });
  }

  return attempt(1);
}

/**
 * 并发执行多个任务，首个满足 isWinner(res) 的结果立即胜出并调用 onAbortAll()。
 * 若无一满足 isWinner，则收集第一个满足 isFallback(res) 的结果或最后一个错误。
 */
function raceFirst(tasks, isWinner, opts) {
  opts = opts || {};
  var isFallback = opts.isFallback || null;
  var onAbortAll = opts.onAbortAll || null;
  return new Promise(function (resolve) {
    var total = tasks.length;
    if (total === 0) {
      resolve({ winner: null, fallback: null, lastErr: new Error('无可用源') });
      return;
    }
    var finished = 0;
    var settled = false;
    var fallback = null;
    var lastErr = null;
    function maybeFinish() {
      if (settled) return;
      if (finished >= total) {
        settled = true;
        resolve({ winner: null, fallback: fallback, lastErr: lastErr });
      }
    }
    tasks.forEach(function (task) {
      Promise.resolve()
        .then(task)
        .then(
          function (res) {
            finished += 1;
            if (settled) return;
            if (isWinner(res)) {
              settled = true;
              if (onAbortAll) onAbortAll();
              resolve({ winner: res, fallback: fallback, lastErr: lastErr });
              return;
            }
            if (isFallback && isFallback(res) && !fallback) {
              fallback = res;
            }
            maybeFinish();
          },
          function (err) {
            finished += 1;
            if (!settled) lastErr = err;
            maybeFinish();
          },
        );
    });
  });
}

function probeJsonEndpoint(url, timeout) {
  return requestResponse(url, {
    accept: 'application/json',
    maxBytes: 256 * 1024,
    timeout: timeout,
  }).then(function (res) {
    var text = res.buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!text || text.charAt(0) === '<') {
      throw new Error('源返回了非 JSON/HTML 页面');
    }
    var parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('源返回 JSON 无效');
    }
    return res;
  });
}

function probeAllSources(opts) {
  opts = opts || {};
  var timeout = opts.timeout || 4500;
  var sourceNames = buildProbeSourceNames(opts);
  var probeTarget =
    'https://raw.githubusercontent.com/BetterSomething/BetterHeyboxChat-plugins/main/registry.json';
  var tasks = sourceNames.map(function (name) {
    if (name === 'openlist') {
      var openlistTimeout = Math.max(timeout, 5500);
      return {
        name: 'openlist',
        run: function () {
          return openlistResolveAndFetch(
            OPENLIST_SHARE_ROOT + '/plugins/registry.json',
            function (dlUrl) {
              return probeJsonEndpoint(dlUrl, openlistTimeout);
            },
            {
              openlistOrigin: opts.openlistOrigin,
              timeout: openlistTimeout,
              retries: 1,
            },
          ).catch(function (err) {
            if (err && /object not found|HTTP 404/i.test(err.message)) {
              return openlistResolveAndFetch(
                OPENLIST_SHARE_ROOT + '/dev/update.json',
                function (dlUrl) {
                  return probeJsonEndpoint(dlUrl, openlistTimeout);
                },
                {
                  openlistOrigin: opts.openlistOrigin,
                  timeout: openlistTimeout,
                  retries: 1,
                },
              );
            }
            throw err;
          });
        },
      };
    }
    if (name === 'github-direct') {
      return {
        name: 'github-direct',
        run: function () {
          return probeJsonEndpoint(probeTarget, timeout);
        },
      };
    }
    return {
      name: name,
      run: function () {
        return probeJsonEndpoint(joinMirrorUrl(name, probeTarget), timeout);
      },
    };
  });

  return Promise.all(
    tasks.map(function (t) {
      var start = Date.now();
      return t
        .run()
        .then(function () {
          return {
            name: t.name,
            label: sourceDisplayName(t.name),
            ok: true,
            latencyMs: Math.max(1, Date.now() - start),
          };
        })
        .catch(function (err) {
          return {
            name: t.name,
            label: sourceDisplayName(t.name),
            ok: false,
            latencyMs: Math.max(1, Date.now() - start),
            error: (err && err.message) || String(err),
          };
        });
    }),
  ).then(function (results) {
    results.sort(function (a, b) {
      if (a.ok !== b.ok) return a.ok ? -1 : 1;
      return a.latencyMs - b.latencyMs;
    });
    var winner = results.find(function (r) {
      return r.ok;
    });
    return recordRaceResult('probe', winner ? winner.name : '', results);
  });
}

module.exports = {
  DEFAULT_MIRROR: DEFAULT_MIRROR,
  DEFAULT_GITHUB_MIRRORS: DEFAULT_GITHUB_MIRRORS,
  OPENLIST_ORIGIN: OPENLIST_ORIGIN,
  OPENLIST_SHARE_ROOT: OPENLIST_SHARE_ROOT,
  normalizeMirrorPrefix: normalizeMirrorPrefix,
  joinMirrorUrl: joinMirrorUrl,
  isLoopbackMirror: isLoopbackMirror,
  resolveMirrorPool: resolveMirrorPool,
  sourceDisplayName: sourceDisplayName,
  recordRaceResult: recordRaceResult,
  getSourceReport: getSourceReport,
  probeAllSources: probeAllSources,
  requestResponse: requestResponse,
  requestBuffer: requestBuffer,
  requestJsonPost: requestJsonPost,
  openlistShareDirectUrl: openlistShareDirectUrl,
  openlistResolveAndFetch: openlistResolveAndFetch,
  openlistGetDownloadUrl: openlistGetDownloadUrl,
  raceFirst: raceFirst,
};
