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

export async function run() {
  const tmp = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.tmp-recovery-'));
  const profile = process.env.BETTERHEYBOXCHAT_PROFILE;
  try {
    process.env.BETTERHEYBOXCHAT_PROFILE = tmp;
    checkGuard(tmp);
    checkSwap(tmp);
    await checkLaunch(tmp);
  } finally {
    if (profile === undefined) delete process.env.BETTERHEYBOXCHAT_PROFILE;
    else process.env.BETTERHEYBOXCHAT_PROFILE = profile;
    fs.rmSync(tmp, {recursive:true, force:true});
  }
}
