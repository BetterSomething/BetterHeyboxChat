import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

const DEFAULT_BASE_URL = 'https://op.qmqaq.top';
const MAX_ATTEMPTS = 4;

function parseArgs(argv) {
  const out = { prune: false, required: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--channel') out.channel = argv[++i];
    else if (arg === '--artifact') out.artifact = argv[++i];
    else if (arg === '--manifest') out.manifest = argv[++i];
    else if (arg === '--base-url') out.baseUrl = argv[++i];
    else if (arg === '--prune') out.prune = true;
    else if (arg === '--required') out.required = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (out.channel !== 'release' && out.channel !== 'dev') {
    throw new Error(`--channel must be "release" or "dev", got: ${out.channel || '(empty)'}`);
  }
  if (!out.artifact || !out.manifest) {
    throw new Error('--artifact and --manifest are required');
  }
  out.baseUrl = (out.baseUrl || process.env.OPENLIST_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry(label, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      console.warn(`[openlist] ${label} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${err.message}`);
      if (attempt < MAX_ATTEMPTS) {
        const waitMs = /storage target already exists/i.test(err.message) ? 22000 : 1500 * attempt;
        await sleep(waitMs);
      }
    }
  }
  throw lastErr;
}

function requestRaw(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout (${timeoutMs}ms)`));
    });
    if (body && typeof body.pipe === 'function') {
      body.on('error', (err) => req.destroy(err));
      body.pipe(req);
    } else if (body != null) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

async function apiPost(baseUrl, apiPath, payload, token) {
  const jsonStr = JSON.stringify(payload || {});
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(jsonStr)),
    Accept: 'application/json',
  };
  if (token) headers.Authorization = token;
  const res = await requestRaw(`${baseUrl}${apiPath}`, {
    method: 'POST',
    headers,
    body: jsonStr,
    timeoutMs: 30000,
  });
  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new Error(`${apiPath} returned non-JSON (HTTP ${res.status}): ${res.body.slice(0, 200)}`);
  }
  if (res.status >= 400 || (parsed && typeof parsed.code === 'number' && parsed.code !== 200)) {
    const msg = (parsed && parsed.message) || `HTTP ${res.status}`;
    const err = new Error(`${apiPath} error (${parsed?.code ?? res.status}): ${msg}`);
    err.apiCode = parsed?.code ?? res.status;
    throw err;
  }
  return parsed?.data ?? null;
}

async function ensureDir(baseUrl, dirPath, token) {
  try {
    await apiPost(baseUrl, '/api/fs/list', { path: dirPath, refresh: false }, token);
    return;
  } catch {
    // Directory may not exist yet; create it.
  }
  try {
    await apiPost(baseUrl, '/api/fs/mkdir', { path: dirPath }, token);
  } catch (err) {
    if (!/exist/i.test(err.message)) throw err;
  }
}

async function removeIfExists(baseUrl, dirPath, name, token) {
  let existed = false;
  try {
    const listed = await apiPost(baseUrl, '/api/fs/list', { path: dirPath, refresh: true }, token);
    const items = Array.isArray(listed?.content) ? listed.content : [];
    existed = items.some((item) => item.name === name);
  } catch {
    existed = true;
  }
  if (!existed) return false;
  try {
    await apiPost(baseUrl, '/api/fs/remove', { dir: dirPath, names: [name] }, token);
    await sleep(800);
    return true;
  } catch (err) {
    if (!/not found|no such|exist/i.test(err.message)) {
      console.warn(`[openlist] remove ${dirPath}/${name} warning: ${err.message}`);
    }
    return false;
  }
}

async function uploadFile(baseUrl, remoteDir, localPath, token, username, password) {
  const filename = path.basename(localPath);
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${localPath}`);
  }
  const remotePath = `${remoteDir}/${filename}`;
  await withRetry(`upload ${remotePath}`, async (attempt) => {
    await removeIfExists(baseUrl, remoteDir, filename, token);
    if (attempt >= 2 && username && password) {
      const auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
      const stream = fs.createReadStream(localPath);
      const davRes = await requestRaw(`${baseUrl}/dav${remotePath}`, {
        method: 'PUT',
        headers: {
          Authorization: auth,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size),
        },
        body: stream,
        timeoutMs: 180000,
      });
      if (davRes.status >= 200 && davRes.status < 300) {
        return;
      }
      throw new Error(`/dav${remotePath} failed (HTTP ${davRes.status}): ${davRes.body.slice(0, 200)}`);
    }
    const stream = fs.createReadStream(localPath);
    const res = await requestRaw(`${baseUrl}/api/fs/put`, {
      method: 'PUT',
      headers: {
        Authorization: token,
        'File-Path': remotePath,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
      },
      body: stream,
      timeoutMs: 180000,
    });
    let parsed;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new Error(`/api/fs/put returned non-JSON (HTTP ${res.status}): ${res.body.slice(0, 200)}`);
    }
    if (res.status >= 400 || (parsed && parsed.code !== 200)) {
      throw new Error(`/api/fs/put failed (${parsed?.code ?? res.status}): ${parsed?.message || res.body}`);
    }
  });
  console.log(`[openlist] uploaded ${remotePath} (${stat.size} bytes)`);
}

async function pruneOldInstallers(baseUrl, remoteDir, keepName, token) {
  const data = await withRetry(`list ${remoteDir}`, () =>
    apiPost(baseUrl, '/api/fs/list', { path: remoteDir, refresh: true }, token),
  );
  const items = Array.isArray(data?.content) ? data.content : [];
  const stale = items
    .filter((item) => !item.is_dir && /^bhchat-installer-.*\.exe$/i.test(item.name) && item.name !== keepName)
    .map((item) => item.name);
  if (stale.length === 0) return;
  await withRetry(`prune ${stale.length} old installer(s)`, () =>
    apiPost(baseUrl, '/api/fs/remove', { dir: remoteDir, names: stale }, token),
  );
  console.log(`[openlist] pruned stale installers: ${stale.join(', ')}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const username = (process.env.OPENLIST_USERNAME || '').trim();
  const password = (process.env.OPENLIST_PASSWORD || '').trim();
  if (!username || !password) {
    const msg = '[openlist] OPENLIST_USERNAME or OPENLIST_PASSWORD not set, skipping upload.';
    if (opts.required) throw new Error(msg);
    console.warn(msg);
    return;
  }

  const loginData = await withRetry('login', () =>
    apiPost(opts.baseUrl, '/api/auth/login', { username, password }, ''),
  );
  const token = loginData?.token;
  if (!token) throw new Error('OpenList login succeeded without token');

  const remoteDir = `/${opts.channel}`;
  await withRetry(`ensure ${remoteDir}`, () => ensureDir(opts.baseUrl, remoteDir, token));

  // Upload installer before update.json so clients never see a manifest pointing to a missing binary.
  await uploadFile(opts.baseUrl, remoteDir, opts.artifact, token, username, password);
  await uploadFile(opts.baseUrl, remoteDir, opts.manifest, token, username, password);

  if (opts.prune) {
    await pruneOldInstallers(opts.baseUrl, remoteDir, path.basename(opts.artifact), token);
  } else {
    await withRetry(`refresh ${remoteDir}`, () =>
      apiPost(opts.baseUrl, '/api/fs/list', { path: remoteDir, refresh: true }, token),
    );
  }
}

main().catch((err) => {
  console.error(`[openlist] fatal: ${err.stack || err.message}`);
  process.exit(1);
});
