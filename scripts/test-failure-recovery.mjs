import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import guard from '../runtime/lib/patch-guard.js';
import store from '../runtime/lib/plugin-store.js';
import updater from '../runtime/lib/self-update.js';
import pluginRegistry from '../runtime/lib/plugin-registry.js';
import mirrorRace from '../runtime/lib/mirror-race.js';

function checkGuard(tmp) {
  const rels = ['index.js', 'source/preload/index.js'];
  const bytes = Buffer.from('// BetterHeyboxChat:begin\nconst official = 1;\r\n');
  for (const rel of rels) {
    const live = path.join(tmp, rel);
    const backup = path.join(tmp, 'betterheyboxchat/.backup', rel);
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(live, bytes);
    fs.writeFileSync(backup, 'known good');
  }
  const envPath = path.join(tmp, 'env.js');
  fs.writeFileSync(envPath, '{"ELECTRON_ENV" : "local", "OTHER_ELECTRON_ENV":"local"}');
  for (let n = 0; n < 2; n++) {
    const state = guard.ensurePatches(tmp);
    assert.deepEqual(state.ambiguous.slice().sort(), rels);
    for (const rel of rels) {
      assert.deepEqual(fs.readFileSync(path.join(tmp, rel)), bytes);
      assert.equal(fs.readFileSync(path.join(tmp, 'betterheyboxchat/.backup', rel), 'utf8'), 'known good');
    }
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(envPath, 'utf8')), {
    ELECTRON_ENV: 'prod', OTHER_ELECTRON_ENV: 'local',
  });
  fs.writeFileSync(envPath, "module.exports = { /* official */ ELECTRON_ENV : 'local' };");
  guard.ensurePatches(tmp);
  assert.equal(fs.readFileSync(envPath, 'utf8'), "module.exports = { /* official */ ELECTRON_ENV : 'prod' };");
}

function checkSwap(tmp) {
  const preview = version => {
    const manifest = { id:'example', name:'example', version, entry:'index.js' };
    return { ok:true, manifest, files:{'manifest.json':JSON.stringify(manifest), 'index.js':version} };
  };
  const dest = path.join(tmp, 'plugins', 'example');
  assert.ok(store.installPreview(preview('1.0')).ok);
  const rename = fs.renameSync;
  let fault = false;
  try {
    fs.renameSync = (src, dst) => {
      if (!fault && dst === dest) {
        fault = true;
        throw Object.assign(new Error('simulated lock'), {code:'EBUSY'});
      }
      return rename(src, dst);
    };
    assert.equal(store.installPreview(preview('2.0')).ok, false);
  } finally { fs.renameSync = rename; }
  assert.ok(fault);
  assert.equal(fs.readFileSync(path.join(dest, 'index.js'), 'utf8'), '1.0');
  assert.ok(store.installPreview(preview('2.0')).ok);
  assert.equal(fs.readFileSync(path.join(dest, 'index.js'), 'utf8'), '2.0');
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['example']);
}

async function checkLaunch(tmp) {
  const body = Buffer.from('inert fixture');
  const server = http.createServer((req, res) => res.end(body));
  const tmpdir = os.tmpdir;
  const spawn = childProcess.spawn;
  let launches = 0;
  try {
    os.tmpdir = () => tmp;
    childProcess.spawn = () => { launches++; return { on() {}, unref() {} }; };
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const dest = await updater.downloadInstaller({
      mirror: `http://127.0.0.1:${server.address().port}/`,
      manifest:{ version:'1.2.3', channel:'release', tag:'v1.2.3',
        artifact:'bhchat-installer-1.2.3.exe', sha256:updater.sha256Buffer(body) },
    });
    assert.ok(updater.launchInstaller(dest, tmp).ok);
    fs.writeFileSync(dest, Buffer.alloc(body.length, 0x61));
    assert.equal(updater.launchInstaller(dest, tmp).ok, false);
    assert.equal(launches, 1);
  } finally {
    childProcess.spawn = spawn;
    os.tmpdir = tmpdir;
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

async function checkMirrorAndOpenListRacing(tmp) {
  const pool = updater.resolveMirrorPool('https://gh-proxy.com');
  assert.equal(pool[0], 'https://gh-proxy.com/');
  assert.ok(pool.length >= 4);
  assert.equal(new Set(pool).size, pool.length);

  const validBody = Buffer.from('valid-installer-payload-' + 'x'.repeat(2048));
  const validSha = updater.sha256Buffer(validBody);
  const manifest = {
    version: '2.0.0',
    channel: 'release',
    tag: 'v2.0.0',
    artifact: 'bhchat-installer-2.0.0.exe',
    sha256: validSha,
  };

  let openlistGetHits = 0;
  const openlistServer = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/fs/get') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        openlistGetHits++;
        const parsed = JSON.parse(raw || '{}');
        const target = parsed.path.endsWith('update.json') ? '/raw/update.json' : '/raw/installer.exe';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          code: 200,
          data: { raw_url: `http://127.0.0.1:${openlistServer.address().port}${target}` },
        }));
      });
      return;
    }
    if (req.url === '/raw/update.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(manifest));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });

  // Fast mirror A: passes probe quickly, but serves corrupted payload on full download
  const corruptMirror = http.createServer((req, res) => {
    if (req.headers.range === 'bytes=0-0') {
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes 0-0/${validBody.length}`);
      res.end(validBody.subarray(0, 1));
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Length', String(validBody.length));
    res.end(Buffer.alloc(validBody.length, 0x42));
  });

  // Slightly slower mirror B: serves valid payload
  const goodMirror = http.createServer((req, res) => {
    setTimeout(() => {
      if (req.headers.range === 'bytes=0-0') {
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes 0-0/${validBody.length}`);
        res.end(validBody.subarray(0, 1));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', String(validBody.length));
      res.end(validBody);
    }, 30);
  });

  // Broken mirror C: returns 502
  const deadMirror = http.createServer((req, res) => {
    res.statusCode = 502;
    res.end('bad gateway');
  });

  const tmpdir = os.tmpdir;
  try {
    os.tmpdir = () => tmp;
    await Promise.all([
      new Promise((r) => { openlistServer.listen(0, '127.0.0.1', r); }),
      new Promise((r) => { corruptMirror.listen(0, '127.0.0.1', r); }),
      new Promise((r) => { goodMirror.listen(0, '127.0.0.1', r); }),
      new Promise((r) => { deadMirror.listen(0, '127.0.0.1', r); }),
    ]);

    const opOrigin = `http://127.0.0.1:${openlistServer.address().port}`;
    const mCorrupt = `http://127.0.0.1:${corruptMirror.address().port}/`;
    const mGood = `http://127.0.0.1:${goodMirror.address().port}/`;
    const mDead = `http://127.0.0.1:${deadMirror.address().port}/`;

    // 1. fetchManifest races OpenList + mirrors and gets valid manifest
    const fetched = await updater.fetchManifest({
      channel: 'release',
      openlistOrigin: opOrigin,
      mirrors: [mDead],
      direct: false,
    });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.manifest.version, '2.0.0');
    assert.ok(openlistGetHits >= 1);

    // 2. downloadInstaller probes mirrors concurrently, fails over from corrupt to good mirror
    const dest = await updater.downloadInstaller({
      manifest,
      mirrors: [mDead, mCorrupt, mGood],
      openlist: false,
      direct: false,
      threads: 1,
    });
    assert.equal(updater.sha256Buffer(fs.readFileSync(dest)), validSha);

    // 3. plugin-registry fetchRegistry & inspectRemote race OpenList + mirrors
    const pluginManifest = {
      id: 'demo-plugin',
      name: 'Demo Plugin',
      version: '1.0.0',
      entry: 'index.js',
      minClientVersion: '1.56.0',
    };
    const registryJson = {
      version: 1,
      plugins: [pluginManifest],
    };
    const pluginOpenListServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/fs/get') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}');
          const p = String(parsed.path || '');
          let target = '';
          if (p.endsWith('/plugins/registry.json')) target = '/p/registry.json';
          else if (p.endsWith('/plugins/demo-plugin/manifest.json')) target = '/p/demo-plugin/manifest.json';
          else if (p.endsWith('/plugins/demo-plugin/index.js')) target = '/p/demo-plugin/index.js';
          if (!target) {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ code: 500, message: 'object not found', data: null }));
            return;
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            code: 200,
            data: { raw_url: `http://127.0.0.1:${pluginOpenListServer.address().port}${target}` },
          }));
        });
        return;
      }
      if (req.url === '/p/registry.json') {
        res.end(JSON.stringify(registryJson));
        return;
      }
      if (req.url === '/p/demo-plugin/manifest.json') {
        res.end(JSON.stringify(pluginManifest));
        return;
      }
      if (req.url === '/p/demo-plugin/index.js') {
        res.end('module.exports = { ok: true };');
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    const pluginMirrorServer = http.createServer((req, res) => {
      if (req.url.endsWith('/demo-plugin/manifest.json')) {
        res.end(JSON.stringify(pluginManifest));
        return;
      }
      if (req.url.endsWith('/demo-plugin/index.js')) {
        res.end('module.exports = { fromMirror: true };');
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    try {
      await Promise.all([
        new Promise((r) => { pluginOpenListServer.listen(0, '127.0.0.1', r); }),
        new Promise((r) => { pluginMirrorServer.listen(0, '127.0.0.1', r); }),
      ]);
      const pOpOrigin = `http://127.0.0.1:${pluginOpenListServer.address().port}`;
      const pGoodMirror = `http://127.0.0.1:${pluginMirrorServer.address().port}/`;

      const regRes = await pluginRegistry.fetchRegistry({
        openlistOrigin: pOpOrigin,
        mirrors: [mDead],
        direct: false,
        localDebug: false,
      });
      assert.equal(regRes.ok, true);
      assert.equal(regRes.plugins[0].id, 'demo-plugin');

      const inspectOpRes = await pluginRegistry.inspectRemote({
        id: 'demo-plugin',
        clientVersion: '1.63.0',
        openlistOrigin: pOpOrigin,
        mirrors: [mDead],
        direct: false,
        localDebug: false,
      });
      assert.equal(inspectOpRes.ok, true);
      assert.equal(inspectOpRes.source, 'remote');
      assert.ok(inspectOpRes.files['index.js'].toString('utf8').includes('ok: true'));

      // Fallback to healthy GitHub mirror when OpenList fails
      const inspectMirrorRes = await pluginRegistry.inspectRemote({
        id: 'demo-plugin',
        clientVersion: '1.63.0',
        openlist: false,
        mirrors: [mDead, pGoodMirror],
        direct: false,
        localDebug: false,
      });
      assert.equal(inspectMirrorRes.ok, true);
      assert.ok(inspectMirrorRes.files['index.js'].toString('utf8').includes('fromMirror: true'));

      // 4. probeAllSources ranks fastest valid JSON source and rejects HTML responses
      const htmlMirror = http.createServer((req, res) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><html><body>blocked</body></html>');
      });
      await new Promise((r) => { htmlMirror.listen(0, '127.0.0.1', r); });
      try {
        const mHtml = `http://127.0.0.1:${htmlMirror.address().port}/`;
        const probeReport = await mirrorRace.probeAllSources({
          openlistOrigin: pOpOrigin,
          mirrors: [mDead, mHtml],
          direct: false,
          timeout: 1500,
        });
        assert.equal(probeReport.winner, 'openlist');
        assert.equal(probeReport.winnerLabel, 'BHC 主站 (op.qmqaq.top)');
        const htmlEntry = probeReport.results.find((r) => r.name === mHtml);
        assert.equal(htmlEntry && htmlEntry.ok, false);
        assert.equal(mirrorRace.getSourceReport().winner, 'openlist');
        assert.equal(mirrorRace.getSourceReport().scope, 'probe');
        assert.equal(mirrorRace.getSourceReport({ mirror: 'https://custom-mirror.example/' }).hasAllSources, false);
        assert.equal(mirrorRace.getSourceReport({ openlistOrigin: pOpOrigin, mirrors: [mDead, mHtml], direct: false }).hasAllSources, true);

        // Non-probe partial race report should still fail hasAllSources check for full pool
        mirrorRace.recordRaceResult('marketplace-registry', 'github-direct', [
          { name: 'github-direct', label: 'GitHub 直连', ok: true, latencyMs: 120 },
          { name: 'https://ghproxy.net/', label: 'ghproxy.net', ok: true, latencyMs: 110 },
        ]);
        const partialReport = mirrorRace.getSourceReport();
        assert.equal(partialReport.scope, 'marketplace-registry');
        assert.equal(partialReport.hasAllSources, false);
        assert.ok(partialReport.expectedCount >= 7);
      } finally {
        if (htmlMirror.listening) await new Promise((r) => htmlMirror.close(r));
      }
    } finally {
      await Promise.all([
        pluginOpenListServer.listening ? new Promise((r) => pluginOpenListServer.close(r)) : Promise.resolve(),
        pluginMirrorServer.listening ? new Promise((r) => pluginMirrorServer.close(r)) : Promise.resolve(),
      ]);
    }
  } finally {
    os.tmpdir = tmpdir;
    await Promise.all([
      openlistServer.listening ? new Promise((r) => openlistServer.close(r)) : Promise.resolve(),
      corruptMirror.listening ? new Promise((r) => corruptMirror.close(r)) : Promise.resolve(),
      goodMirror.listening ? new Promise((r) => goodMirror.close(r)) : Promise.resolve(),
      deadMirror.listening ? new Promise((r) => deadMirror.close(r)) : Promise.resolve(),
    ]);
  }
}

export async function run() {
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmp-recovery-'));
  const profile = process.env.BETTERHEYBOXCHAT_PROFILE;
  try {
    process.env.BETTERHEYBOXCHAT_PROFILE = tmp;
    checkGuard(tmp);
    checkSwap(tmp);
    await checkLaunch(tmp);
    await checkMirrorAndOpenListRacing(tmp);
  } finally {
    if (profile === undefined) delete process.env.BETTERHEYBOXCHAT_PROFILE;
    else process.env.BETTERHEYBOXCHAT_PROFILE = profile;
    fs.rmSync(tmp, {recursive:true, force:true});
  }
}
