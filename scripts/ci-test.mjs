#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  formatReleaseNotes,
  formatUpdateNotes,
  installerArtifactName,
  isSemver,
  pickReleaseTag,
  previousReleaseTag,
  renderUpdateJson,
  resolveBuild,
  stripV,
} from './lib/versioning.mjs';

const require = createRequire(import.meta.url);
const selfUpdate = require('../runtime/lib/self-update.js');
const pluginRegistry = require('../runtime/lib/plugin-registry.js');
const pluginStore = require('../runtime/lib/plugin-store.js');
const pluginPackage = require('../runtime/lib/plugin-package.js');
const patchGuard = require('../runtime/lib/patch-guard.js');
const perfPolicy = require('../runtime/lib/perf-policy.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const patchJs = path.join(root, 'packages/loader/dist/patch.js');
const cliJs = path.join(root, 'packages/loader/dist/cli.js');

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function testVersioning() {
  assert(isSemver('0.2.0'), '0.2.0 应是 semver');
  assert(!isSemver('dev'), 'dev 不是 semver');
  assert(stripV('v1.2.3') === '1.2.3', 'stripV 应去掉 v');
  assert(installerArtifactName('0.2.0') === 'bhchat-installer-0.2.0.exe', 'artifact 名');

  const release = resolveBuild({ bhcVersion: '0.2.0', exactTag: '', shortSha: 'abc1234' });
  assert(release.version === '0.2.0' && release.channel === 'release', 'BHC_VERSION 应走正式版');

  const tagged = resolveBuild({ bhcVersion: '', exactTag: 'v0.3.0', shortSha: 'abc1234' });
  assert(tagged.version === '0.3.0' && tagged.channel === 'release', 'tag 应走正式版');

  const dev = resolveBuild({ bhcVersion: '', exactTag: '', shortSha: 'c73b142' });
  assert(dev.version === 'c73b142' && dev.channel === 'dev', '短 SHA 应走开发版');

  assert(pickReleaseTag(['v0.1.0', 'v0.2.0', 'dev']) === 'v0.2.0', '应取最大 semver tag');
  assert(
    previousReleaseTag(['v0.1.0', 'v0.2.0', 'v0.3.0', 'dev'], 'v0.2.0') === 'v0.1.0',
    'previousReleaseTag 应取严格小于当前版本的最大 tag',
  );
  assert(
    previousReleaseTag(['v0.1.0', 'v0.2.0', 'dev'], 'dev') === 'v0.2.0',
    'dev 通道应取最大正式版 tag',
  );

  const notes = formatUpdateNotes([
    'docs: skip',
    'feat(runtime): 兼容 1.57.0',
    'fix(installer): 自动提权',
    'perf: 降内存',
    'feat: 第二项',
    'feat: 第三项',
    'feat: 第四项',
    'chore: ignore',
    'feat: 第五项多余',
  ]);
  assert(notes.includes('兼容 1.57.0'), '摘要应去掉 feat 前缀');
  assert(notes.includes('第五项多余'), 'feat 优先占满 5 条');
  assert(notes.includes('另有 2 条，见完整说明'), 'fix/perf 超出应计入其余');
  assert(!notes.includes('feat('), '摘要不应保留 conventional 前缀');

  const releaseNotes = formatReleaseNotes({
    version: '1.2.0',
    channel: 'release',
    previousTag: 'v1.1.0',
    currentRef: 'v1.2.0',
    subjects: ['feat: 自动生成的功能'],
    customNotes: '## 本版本特别说明\n\n请先备份配置。',
  });
  assert(releaseNotes.includes('## 本版本特别说明'), '发版说明应包含自定义 Markdown');
  assert(
    releaseNotes.indexOf('请先备份配置。') < releaseNotes.indexOf('## 新功能'),
    '自定义内容应位于自动变更之前',
  );
  assert(
    releaseNotes.includes(
      '[v1.1.0...v1.2.0](https://github.com/BetterSomething/BetterHeyboxChat/compare/v1.1.0...v1.2.0)',
    ),
    '完整变更应生成 GitHub Compare 链接',
  );

  const manifest = JSON.parse(renderUpdateJson({
    build: { version: '1.1.0', channel: 'release', commit: 'abc1234' },
    sha256: 'SHA256:ABCD',
    notes: 'hello',
    publishedAt: '2026-09-10T00:00:00Z',
  }));
  assert(manifest.tag === 'v1.1.0' && manifest.artifact === 'bhchat-installer-1.1.0.exe', '正式版清单');
  assert(manifest.sha256 === 'abcd', 'sha256 应小写并去掉前缀');
}

function testSelfUpdateCompare() {
  assert(
    selfUpdate.hasUpdate({ channel: 'release', version: '1.0.0' }, { version: '1.1.0' }),
    '正式版应识别更新',
  );
  assert(
    !selfUpdate.hasUpdate({ channel: 'release', version: '1.1.0' }, { version: '1.0.0' }),
    '正式版不应降级',
  );
  assert(
    selfUpdate.hasUpdate({ channel: 'release', version: 'a4c21a4' }, { version: '1.0.0' }),
    '本机非正式 semver 应当成需要更新',
  );
  assert(
    !selfUpdate.hasUpdate(
      { channel: 'dev', version: 'a4c21a4' },
      { version: 'a4c21a41d3affce' },
    ),
    '开发版短 SHA 前缀相同则已最新',
  );
  assert(
    selfUpdate.hasUpdate({ channel: 'dev', version: 'a4c21a4' }, { version: '085340d' }),
    '开发版 SHA 不同则有更新',
  );
  assert(
    selfUpdate.isIgnored({ channel: 'dev', version: '085340d' }, { channel: 'dev', version: '085340d' }),
    '忽略应匹配通道+版本',
  );
  const parsed = selfUpdate.parseManifest({
    version: '1.1.0',
    channel: 'release',
    artifact: 'bhchat-installer-1.1.0.exe',
    sha256: 'SHA256:ABCD',
  });
  assert(parsed.ok && parsed.manifest.sha256 === 'abcd', '清单应洗白 sha256');
  assert(
    selfUpdate.resolveInstallRoot('D:/x/1.57.0/resources/versions/1.57.0/app').replace(/\\/g, '/')
      === 'D:/x',
    '安装根应从 app 上推到黑盒安装根',
  );
  const parts = selfUpdate.splitRanges(8 * 1024 * 1024, 4);
  assert(parts.length === 4, '8MB 应拆成 4 段');
  assert(parts[0].start === 0 && parts[3].end === 8 * 1024 * 1024 - 1, '分段应覆盖全文件');
  assert(
    parts.every((part, i) => i === 0 || part.start === parts[i - 1].end + 1),
    '分段应首尾相接',
  );
  assert(selfUpdate.splitRanges(100, 4).length === 1, '过小文件不应拆段');
}

async function testMapLimit() {
  const seen = [];
  const result = await pluginRegistry.mapLimit([1, 2, 3, 4, 5], 2, function (n) {
    seen.push(n);
    return Promise.resolve(n * 10);
  });
  assert(result.join(',') === '10,20,30,40,50', 'mapLimit 应保序');
  assert(seen.length === 5, 'mapLimit 应跑完全部');
}

function testCliHelp() {
  if (!fs.existsSync(cliJs)) {
    throw new Error('缺少 packages/loader/dist/cli.js，请先 pnpm build');
  }
  const result = spawnSync(process.execPath, [cliJs, '--help'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert(result.status === 0, `--help 退出码应为 0，实际 ${result.status}`);
  const text = `${result.stdout}\n${result.stderr}`;
  assert(/\breinstall\b/.test(text), 'CLI 帮助应列出 reinstall');
}

async function testReinstall() {
  if (!fs.existsSync(patchJs)) {
    throw new Error('缺少 packages/loader/dist/patch.js，请先 pnpm build');
  }
  const { installPatches, reinstallPatches, uninstallPatches, readPatchState } = await import(
    pathToFileURL(patchJs).href
  );

  const tmp = path.join(root, '.tmp-ci-reinstall');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const appDir = path.join(tmp, '1.56.0', 'resources', 'versions', '1.56.0', 'app');
    fs.mkdirSync(path.join(appDir, 'source', 'preload'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'webapp'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'source/preload/index.js'), 'console.log("preload-v1");\n');
    fs.writeFileSync(path.join(appDir, 'webapp/index.html'), '<html><head></head><body></body></html>\n');
    fs.writeFileSync(path.join(appDir, 'index.js'), 'console.log("main-v1");\n');
    fs.writeFileSync(path.join(appDir, 'env.js'), '{ "ELECTRON_ENV" : "local", "other": "本地" }\n');

    const install = {
      installRoot: tmp,
      version: '1.56.0',
      versionDir: path.join(tmp, '1.56.0'),
      appDir,
      packageName: 'heybox-chat-electron',
    };

    await installPatches(install);
    assert(JSON.parse(fs.readFileSync(path.join(appDir, 'env.js'), 'utf8')).ELECTRON_ENV === 'prod',
      'TS Loader 应保留有效 JSON 并修正带双引号的环境字段');
    const afterInstall = readPatchState(appDir);
    assert(afterInstall.installed && afterInstall.indexPatched, '首次安装后应包含主进程补丁并标记为已安装');
    const loaderAfterInstall = fs.readFileSync(path.join(appDir, 'betterheyboxchat/loader.js'), 'utf8');

    // 模拟损坏的 install.json 与热修后的 preload/index.js
    fs.writeFileSync(path.join(appDir, 'betterheyboxchat/install.json'), '{broken-json', 'utf8');
    assert(readPatchState(appDir).installed, 'install.json 损坏不应导致 readPatchState 崩溃');

    fs.writeFileSync(path.join(appDir, 'betterheyboxchat/loader.js'), '// stale\n');
    fs.writeFileSync(
      path.join(appDir, 'source/preload/index.js'),
      'console.log("preload-hotfix-v2");\n\n// BetterHeyboxChat:begin\nrequire("../../betterheyboxchat/preload-bridge.js");\n// BetterHeyboxChat:end\n',
    );
    fs.writeFileSync(
      path.join(appDir, 'index.js'),
      '// BetterHeyboxChat:begin\nrequire("./betterheyboxchat/main-bridge.js");\n// BetterHeyboxChat:end\n\nconsole.log("main-hotfix-v2");\n',
    );
    await reinstallPatches(install);
    assert(readPatchState(appDir).installed, '重装后应仍为已安装');
    const loaderAfterReinstall = fs.readFileSync(path.join(appDir, 'betterheyboxchat/loader.js'), 'utf8');
    assert(loaderAfterReinstall === loaderAfterInstall, '重装应覆盖运行时文件');
    assert(!loaderAfterReinstall.includes('stale'), '重装不应留下旧 runtime');
    const preloadAfterReinstall = fs.readFileSync(path.join(appDir, 'source/preload/index.js'), 'utf8');
    const mainAfterReinstall = fs.readFileSync(path.join(appDir, 'index.js'), 'utf8');
    assert(preloadAfterReinstall.includes('preload-hotfix-v2'), '重装应保留热修后的 preload 代码');
    assert(mainAfterReinstall.includes('main-hotfix-v2'), '重装应保留热修后的 index.js 代码');

    await uninstallPatches(appDir);
    assert(!readPatchState(appDir).installed, '卸载后应为未安装');
    assert(!fs.existsSync(path.join(appDir, 'betterheyboxchat')), '卸载应删除 runtime 目录');

    fs.mkdirSync(path.join(appDir, 'webapp', 'js'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'webapp', 'js', 'new.js'), 'new');
    fs.writeFileSync(
      path.join(appDir, 'webapp', 'index.html'),
      '<html><head><script defer="defer" src="js/new.js"></script></head><body></body></html>\n',
    );
    await installPatches(install);
    // 新旧资源并存时重装也应保留新 HTML
    fs.writeFileSync(path.join(appDir, 'webapp', 'js', 'newer.js'), 'newer');
    fs.writeFileSync(
      path.join(appDir, 'webapp', 'index.html'),
      '<html><head><!-- BetterHeyboxChat:begin --><script src="../betterheyboxchat/webpack-hook.js"></script><script src="../betterheyboxchat/loader.js"></script><script defer="defer" src="js/newer.js"></script></head><body></body></html>\n',
    );
    await reinstallPatches(install);
    const htmlAfterCoexistReinstall = fs.readFileSync(path.join(appDir, 'webapp', 'index.html'), 'utf8');
    assert(htmlAfterCoexistReinstall.includes('js/newer.js'), '新旧资源并存时重装应保留热更新后的入口');
    assert(!htmlAfterCoexistReinstall.includes('js/new.js'), '新旧资源并存时重装不应回滚到旧入口');
    assert(htmlAfterCoexistReinstall.includes('BetterHeyboxChat'), '重装后应重新注入');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function testClientCompat() {
  if (!fs.existsSync(patchJs)) {
    throw new Error('缺少 packages/loader/dist/patch.js，请先 pnpm build');
  }
  const { assertClientSupported } = await import(pathToFileURL(patchJs).href);
  // 只有下限，没有上限：官方发新版后无需改代码即可探测安装。
  for (const version of ['1.56.0', '1.57.1', '1.58.2', '1.60.0', '1.61.0', '1.61.1', '1.99.0', '2.0.0']) {
    assertClientSupported(version);
  }
  for (const version of ['1.55.9', '1.55.99', '0.9.9', '', 'dev', '1.56.0-beta']) {
    let rejected = false;
    try {
      assertClientSupported(version);
    } catch (err) {
      rejected = String(err && err.message).includes('最低支持版本：1.56.0 及以上');
    }
    assert(rejected, `应拒绝 ${version}，并提示最低支持版本 1.56.0`);
  }
}

function testHotfixHtmlBackup() {
  const tmp = path.join(root, '.tmp-ci-hotfix-html');
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    const appDir = path.join(tmp, 'app');
    const webapp = path.join(appDir, 'webapp');
    fs.mkdirSync(path.join(webapp, 'js'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'betterheyboxchat', '.backup', 'webapp'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'source', 'preload'), { recursive: true });
    fs.writeFileSync(path.join(webapp, 'js', 'new.js'), 'new');
    fs.writeFileSync(path.join(appDir, 'source', 'preload', 'index.js'), 'console.log("preload-new");\n');
    fs.writeFileSync(path.join(appDir, 'index.js'), 'console.log("main-new");\n');
    const official = '<html><head><script defer="defer" src="js/new.js"></script></head><body></body></html>';
    fs.writeFileSync(path.join(webapp, 'index.html'), official);
    fs.writeFileSync(
      path.join(appDir, 'betterheyboxchat', '.backup', 'webapp', 'index.html'),
      '<html><head><script defer="defer" src="js/old.js"></script></head><body></body></html>',
    );

    const result = patchGuard.ensurePatches(appDir);
    const backup = fs.readFileSync(path.join(appDir, 'betterheyboxchat', '.backup', 'webapp', 'index.html'), 'utf8');
    const preloadBackup = fs.readFileSync(
      path.join(appDir, 'betterheyboxchat', '.backup', 'source', 'preload', 'index.js'),
      'utf8',
    );
    const live = fs.readFileSync(path.join(webapp, 'index.html'), 'utf8');
    assert(result.htmlBackupRefreshed === true, '过期 index.html 备份应被换成当前页面');
    assert(result.jsBackupRefreshed === true, 'JS 备份应同步保鲜');
    assert(preloadBackup.includes('preload-new') && !preloadBackup.includes('BetterHeyboxChat'), 'preload 备份应为干净新版');
    assert(backup.includes('js/new.js'), '备份应指向热更新后的入口');
    assert(!backup.includes('js/old.js'), '备份不应保留已删除的入口');
    assert(!backup.includes('BetterHeyboxChat'), '备份应是去掉注入后的官方页面');
    assert(live.includes('BetterHeyboxChat'), '当前页面应补回注入');
    assert(live.includes('js/new.js'), '当前页面应保留热更新后的入口');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function testSecurityAndGuards() {
  const tmp = path.join(root, '.tmp-ci-guards');
  fs.rmSync(tmp, { recursive: true, force: true });
  const prevProfile = process.env.BETTERHEYBOXCHAT_PROFILE;
  process.env.BETTERHEYBOXCHAT_PROFILE = path.join(tmp, 'profile');
  try {
    // 1. 插件目录路径穿越拦截
    const badInstall = pluginStore.installPreview({
      ok: true,
      manifest: { id: '..\\escape', name: 'bad', version: '1.0.0', entry: 'index.js' },
      files: { 'index.js': Buffer.from('1') },
    });
    assert(!badInstall.ok, 'installPreview 应拒绝非法插件 id');
    assert(pluginStore.readUserFile('..\\escape', 'index.js') === null, 'readUserFile 应拒绝路径穿越 id');
    assert(pluginStore.readUserFile('valid-id', '../outside.js') === null, 'readUserFile 应拒绝路径穿越 rel');

    // 2. 带 v 前缀的客户端版本比较
    assert(pluginPackage.compareClientVersion('v1.61.0', '1.56.0'), 'compareClientVersion 应兼容前导 v');
    assert(!pluginPackage.compareClientVersion('v1.55.0', '1.56.0'), 'compareClientVersion 应拒绝低于下限的版本');

    // 3. 屏蔽更新双开关独立判断与卸载自动失效
    assert(
      patchGuard.shouldBlockUpdateApi({ client: false, hotfix: true }, 'https://api.xiaoheihe.cn/chatroom/v2/settings/version/update/check') === false,
      '仅开启屏蔽热更新时不应阻断完整更新 check 接口',
    );
    assert(
      patchGuard.shouldBlockUpdateApi({ client: false, hotfix: true }, 'https://api.xiaoheihe.cn/chatroom/v2/settings/version/content') === true,
      '开启屏蔽热更新时应阻断热更新 content 接口',
    );
    const runtimeDir = path.join(tmp, 'runtime');
    patchGuard.writeBlockFlags(runtimeDir, { client: true, hotfix: true });
    const flagsWithoutPlugin = patchGuard.readBlockFlags(runtimeDir);
    assert(
      flagsWithoutPlugin.client === false && flagsWithoutPlugin.hotfix === false,
      '未安装 block-update 插件时 readBlockFlags 应返回全 false',
    );

    // 4. 自更新强制 64 位 SHA-256 与未校验安装包拒启动
    let rejectedShortSha = false;
    try {
      await selfUpdate.downloadInstaller({
        manifest: {
          version: '1.1.0',
          channel: 'release',
          tag: 'v1.1.0',
          artifact: 'bhchat-installer-1.1.0.exe',
          sha256: '',
        },
      });
    } catch {
      rejectedShortSha = true;
    }
    assert(rejectedShortSha, 'downloadInstaller 应拒绝缺失 64 位 sha256 的清单');
    const launchRes = selfUpdate.launchInstaller(path.join(tmp, 'unverified.exe'), tmp);
    assert(launchRes && launchRes.ok === false, 'launchInstaller 应拒绝启动未经校验的安装包');

    // 5. 插件货架镜像优先 raw 且遵守 localDebug=false
    const bases = pluginRegistry.resolveCandidateBases('https://gh.qmqaq.top/');
    assert(bases.length >= 2 && bases[0].includes('raw.githubusercontent.com'), '镜像应优先回源 raw 地址');
    const localIgnored = await pluginRegistry.fetchRegistry({
      localDebug: false,
      localRoot: path.join(tmp, 'nonexistent-local-root'),
      fetch: () => Promise.resolve(Buffer.from(JSON.stringify({ version: 1, plugins: [] }))),
    });
    assert(localIgnored.ok, 'localDebug 为 false 时应忽略残留的 localRoot');

    // 6. 主进程更新 IPC 拦截（含 1.63.0 exe-update:* 与 hotfix 返回 'blocked' 防回退）
    function makeMockIpc() {
      const onMap = new Map();
      const handleMap = new Map();
      let currentFlags = { client: false, hotfix: false };
      const ipc = {
        on(ch, fn) { onMap.set(ch, fn); },
        once(ch, fn) { onMap.set(ch, fn); },
        handle(ch, fn) { handleMap.set(ch, fn); },
      };
      patchGuard.wrapIpcMain(ipc, () => currentFlags);
      return {
        setFlags(f) { currentFlags = f; },
        registerOn(ch, fn) { ipc.on(ch, fn); },
        registerHandle(ch, fn) { ipc.handle(ch, fn); },
        emitOn(ch, event, ...args) { return onMap.get(ch)(event, ...args); },
        invoke(ch, event, ...args) { return handleMap.get(ch)(event, ...args); },
      };
    }

    const mockIpc = makeMockIpc();
    let origCalled = {};
    const resetOrig = () => { origCalled = {}; };
    mockIpc.registerHandle('exe-update:status', () => { origCalled.status = true; return { status: 'ready' }; });
    mockIpc.registerHandle('exe-update:download', () => { origCalled.download = true; return { status: 'ready' }; });
    mockIpc.registerHandle('exe-update:install-now', () => { origCalled.install = true; return { status: 'ok' }; });
    mockIpc.registerOn('updateAsarResource', () => { origCalled.asar = true; });
    mockIpc.registerOn('setAsarVersion', () => { origCalled.setAsar = true; });

    // 6a) 仅屏蔽完整更新
    mockIpc.setFlags({ client: true, hotfix: false });
    resetOrig();
    const stRes = mockIpc.invoke('exe-update:status', {});
    const dlRes = mockIpc.invoke('exe-update:download', {});
    const insRes = mockIpc.invoke('exe-update:install-now', {});
    assert(stRes.status === 'idle' && stRes.blocked === true && !origCalled.status, 'client=true 应拦截 exe-update:status');
    assert(dlRes.status === 'blocked' && dlRes.ok === false && dlRes.blocked === true && !origCalled.download, 'client=true 应拦截 exe-update:download');
    assert(insRes.status === 'blocked' && insRes.ok === false && insRes.blocked === true && !origCalled.install, 'client=true 应拦截 exe-update:install-now');
    mockIpc.emitOn('updateAsarResource', { sender: { send() {} } });
    assert(origCalled.asar === true, 'hotfix=false 时不应拦截 updateAsarResource');

    // 6b) 仅屏蔽热更新：必须发 'blocked' 而非 'error'，避免回退触发 updateExe
    mockIpc.setFlags({ client: false, hotfix: true });
    resetOrig();
    const callbacks = [];
    mockIpc.emitOn('updateAsarResource', { sender: { send(ch, action, payload) { callbacks.push({ ch, action, payload }); } } });
    mockIpc.emitOn('setAsarVersion', {});
    assert(!origCalled.asar && !origCalled.setAsar, 'hotfix=true 应拦截 updateAsarResource 和 setAsarVersion');
    assert(
      callbacks.length === 1 && callbacks[0].ch === 'updateAsarResource:callback' && callbacks[0].action === 'blocked',
      '屏蔽热更新必须返回 blocked 而非 error',
    );
    assert(mockIpc.invoke('exe-update:download', {}).status === 'ready' && origCalled.download === true, 'client=false 时不应拦截 exe-update:download');

    // 6c) 全放行
    mockIpc.setFlags({ client: false, hotfix: false });
    resetOrig();
    mockIpc.emitOn('updateAsarResource', { sender: { send() {} } });
    mockIpc.emitOn('setAsarVersion', {});
    assert(origCalled.asar === true && origCalled.setAsar === true && mockIpc.invoke('exe-update:install-now', {}).status === 'ok', '全 false 时全部更新 IPC 应放行');
  } finally {
    if (prevProfile === undefined) delete process.env.BETTERHEYBOXCHAT_PROFILE;
    else process.env.BETTERHEYBOXCHAT_PROFILE = prevProfile;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function testMarketplaceLayout() {
  const source = fs.readFileSync(path.join(root, 'runtime/plugins/marketplace/index.js'), 'utf8');
  assert(!source.includes("this.activeTab === 'installed'"), '插件市场不应再包含重复的已安装子页签');
  assert(!source.includes("dialog.mode === 'restart'"), '插件市场不应保留重复的重启确认弹窗');
  assert(source.includes("filterMode: 'all'"), '插件市场应提供筛选状态');
  assert(source.includes('sourceDrawerOpen: false'), '源与本地调试抽屉应默认收起');
  assert(source.includes("report.scope !== 'probe'"), '非 probe 来源应触发自动全量测速');
  assert(source.includes('report.hasAllSources === false'), '未包含全部源时应触发自动全量测速');
  assert(source.includes('batchMode: false'), '多选批量模式应默认关闭');
  assert(source.includes("'data-tour': 'market-list'"), '货架列表应包含聚光灯锚点');
  assert(source.includes("'data-tour': 'batch-install-btn'"), '批量安装按钮应包含聚光灯锚点');
  assert(source.includes('marketplace-catalog'), '插件市场应同步货架数据给主设置页');
  assert(source.includes('onboard-run-install'), '插件市场应与新手引导联动执行安装');
  const emojiMatches = source.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{2712}\u{2714}-\u{27BF}]/gu);
  assert(!emojiMatches, '插件市场文案不应包含 emoji');
}

async function testRuntimePendingDetails() {
  const runtimeCode = fs.readFileSync(path.join(root, 'runtime/runtime.js'), 'utf8');
  let diskPlugins = [
    { id: 'perf-tune', name: '性能优化', version: '2.0.2', source: 'user', entry: 'index.js' },
  ];
  const store = new Map();
  const noop = () => {};
  const ctx = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Date,
    Promise,
    Object,
    Array,
    JSON,
    bhchatPreload: {
      plugins: {
        listUserPlugins: () => diskPlugins.slice(),
      },
    },
    BHChatStorage: {
      get: (k) => Promise.resolve(store.has(k) ? store.get(k) : null),
      set: (k, v) => { store.set(k, v); return Promise.resolve(); },
      del: (k) => { store.delete(k); return Promise.resolve(); },
    },
    document: { head: { appendChild: noop }, createElement: () => ({ setAttribute: noop }) },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(runtimeCode, ctx, { filename: 'runtime.js' });

  ctx.BHChat._registerPlugin({ id: 'marketplace', name: '插件市场', version: '1.0.0', source: 'bundled' }, true);
  ctx.BHChat._registerPlugin({ id: 'perf-tune', name: '性能优化', version: '2.0.2', source: 'user' }, true);
  assert(ctx.BHChat.hasPendingRestart() === false, '初始全部匹配时不应有待重启变更');
  assert(ctx.BHChat.getPendingRestartDetails().length === 0, '初始待重启明细应为空');

  await ctx.BHChat.setPluginEnabled('perf-tune', false);
  let details = ctx.BHChat.getPendingRestartDetails();
  assert(details.length === 1 && details[0].reason === 'disable', '禁用已加载插件应产生 disable 明细');
  await ctx.BHChat.setPluginEnabled('perf-tune', true);

  diskPlugins = [
    { id: 'perf-tune', name: '性能优化', version: '2.1.0', source: 'user', entry: 'index.js' },
    { id: 'heybox-bbs', name: '社区功能补全', version: '1.1.2', source: 'user', entry: 'index.js' },
  ];
  ctx.BHChat.refreshUserPlugins();
  details = ctx.BHChat.getPendingRestartDetails();
  const reasons = Object.fromEntries(details.map((d) => [d.id, d.reason]));
  assert(reasons['perf-tune'] === 'upgrade', '已加载插件版本变化应标记为 upgrade');
  assert(reasons['heybox-bbs'] === 'install', '新增未加载用户插件应标记为 install');
  assert(!reasons.marketplace, 'marketplace 不应出现在待重启明细中');

  ctx.BHChat._unregisterPlugin('perf-tune');
  details = ctx.BHChat.getPendingRestartDetails();
  assert(details.find((d) => d.id === 'perf-tune')?.reason === 'uninstall', '卸载已加载插件应标记为 uninstall');
}

function testSettingsShellUi() {
  const hookCode = fs.readFileSync(path.join(root, 'runtime/webpack-hook.js'), 'utf8');
  const emojiMatches = hookCode.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu);
  assert(!emojiMatches, 'webpack-hook 文案不应包含 emoji');
  assert(hookCode.includes("'data-tour': 'tab-market'"), '主设置页应包含插件市场页签锚点');
  assert(hookCode.includes("'data-tour': 'restart-banner'"), '主设置页应包含全局待重启横幅锚点');
  assert(hookCode.includes("'data-tour': 'first-plugin-card'"), '已安装列表首项应包含聚光灯锚点');
  assert(hookCode.includes('cell bhc-subpanel-host'), '插件子设置页必须保留 .cell 宿主容器以兼容现有插件样式');

  const listeners = {};
  const noop = () => {};
  let capturedUserConfig = null;
  const ctx = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    MutationObserver: function () { return { observe: noop, disconnect: noop }; },
    document: {
      readyState: 'loading',
      addEventListener: noop,
      removeEventListener: noop,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [] }),
      head: { appendChild: noop },
      body: { appendChild: noop, contains: () => false },
      documentElement: null,
    },
    BHChat: {
      version: '0.4.2',
      clientVersion: '1.63.0',
      on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
      off: noop,
      emit: (ev, arg) => { (listeners[ev] || []).forEach((fn) => fn(arg)); },
      listPlugins: () => [
        { id: 'marketplace', name: '插件市场', version: '1.0.0', source: 'bundled', enabled: true, loaded: true },
        { id: 'perf-tune', name: '性能优化', version: '2.0.2', source: 'user', enabled: true, loaded: true },
      ],
      listPanels: () => [
        { id: 'marketplace', title: '插件市场', component: { render: () => null } },
        { id: 'perf-tune', title: '性能优化', component: { render: () => null } },
      ],
      hasPendingRestart: () => true,
      getPendingRestartDetails: () => [{ id: 'perf-tune', name: '性能优化', reason: 'disable', version: '2.0.2' }],
      devtools: { isEnabled: () => Promise.resolve(true), getStatus: () => Promise.resolve('') },
      indicator: { isVisible: () => true },
      update: { getSettings: () => Promise.resolve({ mode: 'notify', channel: 'dev' }), lastResult: () => null },
      plugins: { dataRoot: () => 'G:/data' },
    },
    webpackChunkheybox_chat: [],
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(hookCode, ctx, { filename: 'webpack-hook.js' });

  const chunk = [[500], {
    53971: function (module, exports) {
      // config-content-wrapper switchToBlock prevent-hide-user-card cpt-layout-config-content
      const comp = { name: 'UserConfig', components: {} };
      capturedUserConfig = comp;
      exports.default = comp;
    },
  }];
  ctx.webpackChunkheybox_chat.push(chunk);
  const m = { exports: {} };
  chunk[1][53971](m, m.exports, () => ({}));

  const settingDef = capturedUserConfig.components.BetterHeyboxChatSetting;
  assert(settingDef && typeof settingDef.render === 'function', '应注册新版 BetterHeyboxChatSetting 组件');
  const vmInst = Object.assign(
    settingDef.data(),
    settingDef.methods,
    {
      $nextTick: (fn) => fn(),
    },
  );
  Object.keys(settingDef.computed).forEach((k) => {
    Object.defineProperty(vmInst, k, { get: settingDef.computed[k] });
  });
  settingDef.mounted.call(vmInst);

  assert(vmInst.mainTab === 'installed', '默认应停留在已安装插件页签');
  assert(vmInst.devExpanded === false, '开发者诊断默认应折叠');
  assert(vmInst.visiblePlugins.length === 1 && vmInst.visiblePlugins[0].id === 'perf-tune', '已安装列表应隐藏 marketplace');
  vmInst.onOpenPanelEvent('marketplace');
  assert(vmInst.mainTab === 'market' && vmInst.activePanelId === '', 'openPanel(marketplace) 应切换到市场页签');
  vmInst.onOpenPanelEvent('perf-tune');
  assert(vmInst.mainTab === 'installed' && vmInst.activePanelId === 'perf-tune', 'openPanel(pluginId) 应打开对应子设置面板');
  vmInst.onOpenPanelEvent('');
  assert(vmInst.mainTab === 'installed' && vmInst.activePanelId === '', 'openPanel 空值应回到已安装插件列表');
}

function testSpotlightOnboard() {
  const onboardCode = fs.readFileSync(path.join(root, 'runtime/lib/onboard.js'), 'utf8');
  const emojiMatches = onboardCode.match(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{2712}\u{2714}-\u{27BF}]/gu);
  assert(!emojiMatches, 'onboard.js 文案不应包含 emoji');
  assert(onboardCode.includes('bhc-tour-mask-piece'), 'onboard.js 应使用四片遮罩挖空');
  assert(onboardCode.includes('bhc-tour-ring'), 'onboard.js 应包含聚光灯高亮框');
  assert(
    /cubic-bezier\(\s*0?\.22\s*,\s*1\s*,\s*0?\.36\s*,\s*1\s*\)/.test(onboardCode),
    'onboard.js 应使用平滑过渡曲线',
  );
  assert(onboardCode.includes('onboard-run-install'), 'onboard.js 应支持市场批量安装联动事件');

  // 在 VM 中驱动核心引导状态机（welcome -> sidebar -> goto-market -> pick-plugins -> click-install -> installed-card -> restart-banner）
  const emitted = [];
  const listeners = {};
  const noop = () => {};
  function makeNode(tag) {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      id: '',
      className: '',
      style: {},
      children: [],
      attrs: {},
      classList: {
        add: (...cls) => {
          const parts = new Set(String(node.className || '').split(/\s+/).filter(Boolean));
          cls.forEach((c) => parts.add(c));
          node.className = Array.from(parts).join(' ');
        },
        remove: (...cls) => {
          const drop = new Set(cls);
          node.className = String(node.className || '')
            .split(/\s+/)
            .filter((c) => c && !drop.has(c))
            .join(' ');
        },
      },
      setAttribute: (k, v) => { node.attrs[k] = String(v); },
      getAttribute: (k) => node.attrs[k] || null,
      appendChild: (c) => { node.children.push(c); c.parentNode = node; return c; },
      removeChild: (c) => { node.children = node.children.filter((x) => x !== c); return c; },
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 40, left: 40, right: 240, bottom: 80, width: 200, height: 40 }),
      scrollIntoView: noop,
      offsetWidth: 344,
    };
    return node;
  }
  const hostNode = makeNode('div');
  hostNode.id = 'bhchat-onboard-host';
  const doc = {
    head: makeNode('head'),
    body: makeNode('body'),
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: t }),
    getElementById: (id) => (id === 'bhchat-onboard-host' ? hostNode : null),
    querySelector: (sel) => (sel === '.betterheyboxchat-setting-block' ? makeNode('div') : makeNode('div')),
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop,
  };
  let pendingRestart = false;
  const ctx = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: noop,
    MutationObserver: function () { return { observe: noop, disconnect: noop }; },
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    BHChat: {
      clientVersion: '1.63.0',
      storage: { get: () => Promise.resolve(null), set: () => Promise.resolve(), ns: () => ({ get: () => Promise.resolve(null) }) },
      listPlugins: () => [{ id: 'heybox-bbs', source: 'user', loaded: false, enabled: true }],
      hasPendingRestart: () => pendingRestart,
      openSettings: () => true,
      openPanel: noop,
      on: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
      off: noop,
      emit: (ev, arg) => { emitted.push([ev, arg]); (listeners[ev] || []).forEach((fn) => fn(arg)); },
      onReady: noop,
      plugins: { installRemote: () => Promise.resolve({ ok: true, id: 'heybox-bbs' }) },
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(onboardCode, ctx, { filename: 'onboard.js' });

  ctx.BHChat.onboard.start({ replay: true });
  assert(ctx.BHChat.onboard.isActive() && ctx.BHChat.onboard.getStep() === 'welcome', 'start 后应停留在 welcome');
  ctx.BHChat.onboard.skip();
  assert(!ctx.BHChat.onboard.isActive(), 'skip 后应关闭引导');
  assert(emitted.some(([ev]) => ev === 'onboard-active') && emitted.some(([ev]) => ev === 'onboard-inactive'), '应触发 onboard-active/inactive');
}

function testUpdateDialogPatch() {
  const hookCode = fs.readFileSync(path.join(root, 'runtime/webpack-hook.js'), 'utf8');
  const noop = () => {};
  const ctx = {
    console: { log: noop, warn: noop, error: noop },
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    MutationObserver: function () { return { observe: noop, disconnect: noop }; },
    document: {
      readyState: 'loading',
      addEventListener: noop,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop, addEventListener: noop, querySelector: () => null, querySelectorAll: () => [] }),
      head: { appendChild: noop },
      body: { appendChild: noop, contains: () => false },
      documentElement: null,
    },
    webpackChunkheybox_chat: [],
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(hookCode, ctx, { filename: 'webpack-hook.js' });

  // 1) 1.63.0 UpdateDialog (initDialog)
  const chunk163 = [[1690], {
    21690: function (module, exports) {
      // marker: cpt-update-dialog
      exports.default = {
        name: 'UpdateDialog',
        data() { return { updateConfig: {}, dialogData: {}, onlyShowLogs: false, relaunchReady: false, installing: false }; },
        methods: {
          initDialog({ dialogData, onlyShowLogs = false, relaunchReady = false }) {
            this.dialogData = dialogData || {};
            this.onlyShowLogs = onlyShowLogs;
            this.relaunchReady = !onlyShowLogs && relaunchReady;
            if (!onlyShowLogs) {
              this.relaunchReady = true;
              this.updateConfig = { confirm: { text: '立即重启更新' }, cancel: { text: '下次启动时更新' } };
            }
          },
        },
      };
    },
  }];
  ctx.webpackChunkheybox_chat.push(chunk163);
  const mod163 = { exports: {} };
  chunk163[1][21690](mod163, mod163.exports, () => ({}));
  const comp163 = mod163.exports.default;

  const updateVm = { updateConfig: {}, dialogData: {}, onlyShowLogs: false, relaunchReady: false, installing: false };
  const dlg1 = { latest_version: '1.64.0', version_content: '<p>new</p>' };
  comp163.methods.initDialog.call(updateVm, { dialogData: dlg1, onlyShowLogs: false, relaunchReady: true });
  assert((dlg1.version_content.match(/bhchat-update-notice/g) || []).length === 1, '1.63.0 更新弹窗应注入 1 次提醒');
  comp163.methods.initDialog.call(updateVm, { dialogData: dlg1, onlyShowLogs: false, relaunchReady: true });
  assert((dlg1.version_content.match(/bhchat-update-notice/g) || []).length === 1, '重复调用 initDialog 不应重复注入提醒');

  const logVm = { updateConfig: {}, dialogData: {}, onlyShowLogs: false, relaunchReady: false, installing: false };
  const dlgLog = { latest_version: '1.63.0', version_content: '<p>changelog</p>' };
  comp163.methods.initDialog.call(logVm, { dialogData: dlgLog, onlyShowLogs: true, isCurrentVersion: true });
  assert(!dlgLog.version_content.includes('bhchat-update-notice'), 'onlyShowLogs=true 查看更新日志不应注入重装提醒');

  // 2) 旧版 UpdateDialog (setUpdateConfig) 向后兼容
  const chunkLegacy = [[7455], {
    99999: function (module, exports) {
      // marker: cpt-update-dialog
      exports.default = {
        name: 'UpdateDialog',
        methods: {
          setUpdateConfig(data) {
            this.dialogData = data;
            this.updateConfig = data.force_update ? { confirm: { text: '更新' } } : { confirm: { text: '更新' }, cancel: { text: '取消' } };
          },
        },
      };
    },
  }];
  ctx.webpackChunkheybox_chat.push(chunkLegacy);
  const modLegacy = { exports: {} };
  chunkLegacy[1][99999](modLegacy, modLegacy.exports, () => ({}));
  const legacyVm = { dialogData: {}, updateConfig: {}, $set(obj, k, v) { obj[k] = v; } };
  const legacyData = { version_content: '<p>old</p>', force_update: true };
  modLegacy.exports.default.methods.setUpdateConfig.call(legacyVm, legacyData);
  assert(legacyData.version_content.includes('bhchat-update-notice'), '旧版 UpdateDialog 仍应注入提醒');
  assert(legacyVm.updateConfig.cancel && legacyVm.updateConfig.cancel.text === '取消', '旧版强制更新仍应补回取消按钮');
}

async function testPerfPolicy() {
  const { strict: assertStrict } = await import('node:assert');
  const { EventEmitter } = await import('node:events');

  perfPolicy.resetRuntimeStateForTest();

  // 1) Missing native addon degrades gracefully without throwing
  const missingLookup = perfPolicy.loadNativeWorkingSetHelper({
    addonDir: path.join(root, 'nonexistent-addon-dir'),
  });
  assertStrict.equal(missingLookup.ok, false);
  assertStrict.equal(missingLookup.error, 'native-not-found');

  // 2) PID-capable native fast path invokes emptyWorkingSet(pids) and finishes < 50ms
  const nativeCalls = [];
  const nativeRes = await perfPolicy.emptyWorkingSet([1001, 1002], {
    nativeHelper: {
      emptyWorkingSet(pids) {
        nativeCalls.push(pids.slice());
        return pids.length;
      },
    },
  });
  assertStrict.equal(nativeRes.ok, true);
  assertStrict.equal(nativeRes.method, 'native');
  assertStrict.equal(nativeRes.trimmed, 2);
  assertStrict.ok(nativeRes.durationMs < 50, `Expected < 50ms, got ${nativeRes.durationMs}`);
  assertStrict.deepEqual(nativeCalls, [[1001, 1002]]);

  // 2b) Name-only setProcessWorkingSet (e.g. get_endpoint_info.node) must be bypassed so GPU/Utility aren't trimmed
  perfPolicy.resetRuntimeStateForTest();
  let nameOnlyCalled = false;
  const spawnedForNameOnly = [];
  const nameOnlyFallbackRes = await perfPolicy.emptyWorkingSet([1001, 1002], {
    nativeHelper: {
      setProcessWorkingSet() {
        nameOnlyCalled = true;
      },
    },
    spawnFn(cmd, args) {
      spawnedForNameOnly.push({ cmd, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from('2\n'));
        child.emit('close', 0);
      });
      return child;
    },
  });
  assertStrict.equal(nameOnlyCalled, false, 'Name-only setProcessWorkingSet must not be invoked');
  assertStrict.equal(nameOnlyFallbackRes.ok, true);
  assertStrict.equal(nameOnlyFallbackRes.method, 'powershell');
  assertStrict.equal(nameOnlyFallbackRes.trimmed, 2);
  assertStrict.equal(spawnedForNameOnly.length, 1);
  assertStrict.ok(spawnedForNameOnly[0].args.join(' ').includes('@(1001,1002)'));

  // 3) Rate limit prevents immediate repeat trim
  const skippedRes = await perfPolicy.emptyWorkingSet([1001, 1002], {
    nativeHelper: {
      emptyWorkingSet() {
        throw new Error('should-not-run-under-rate-limit');
      },
    },
  });
  assertStrict.equal(skippedRes.ok, false);
  assertStrict.equal(skippedRes.skipped, 'rate-limit');

  // 4) Native error falls back cleanly to PowerShell spawnFn
  perfPolicy.resetRuntimeStateForTest();
  const spawnedCmds = [];
  const mockSpawn = (cmd, args) => {
    spawnedCmds.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from('2\n'));
      child.emit('close', 0);
    });
    return child;
  };
  const fallbackRes = await perfPolicy.emptyWorkingSet([2001, 2002], {
    nativeHelper: {
      emptyWorkingSet() {
        throw new Error('simulated-native-failure');
      },
    },
    spawnFn: mockSpawn,
  });
  assertStrict.equal(fallbackRes.ok, true);
  assertStrict.equal(fallbackRes.method, 'powershell');
  assertStrict.equal(fallbackRes.trimmed, 2);
  assertStrict.equal(spawnedCmds.length, 1);

  // 5) collectAppMemory returns total, breakdown by process type, and cpuPercent
  const mockAppMetrics = [
    { pid: 10, type: 'Browser', memory: { workingSetSize: 50000 }, cpu: { percentCPUUsage: 1.24 } },
    { pid: 20, type: 'Tab', memory: { workingSetSize: 120000 }, cpu: { percentCPUUsage: 3.12 } },
    { pid: 30, type: 'GPU', memory: { workingSetSize: 80000 }, cpu: { percentCPUUsage: 0.5 } },
    { pid: 40, type: 'Utility', memory: { workingSetSize: 15000 }, cpu: { percentCPUUsage: 0.21 } },
    { pid: 50, type: 'Zygote', memory: { workingSetSize: 5000 }, cpu: { percentCPUUsage: 0.0 } },
  ];
  const mem = perfPolicy.collectAppMemory({
    app: { getAppMetrics: () => mockAppMetrics },
  });
  assertStrict.equal(mem.ok, true);
  assertStrict.equal(mem.workingSetKb, 270000);
  assertStrict.equal(mem.processes, 5);
  assertStrict.equal(mem.cpuPercent, 5.1);
  assertStrict.deepEqual(mem.breakdown, {
    browserKb: 50000,
    rendererKb: 120000,
    gpuKb: 80000,
    utilityKb: 15000,
    otherKb: 5000,
  });

  // 6) collectAppPids excludes GPU/Utility processes
  const pids = perfPolicy.collectAppPids({
    app: { getAppMetrics: () => mockAppMetrics },
  });
  assertStrict.ok(Array.isArray(pids));
  assertStrict.ok(!pids.includes(30), 'GPU PID should be excluded');
  assertStrict.ok(!pids.includes(40), 'Utility PID should be excluded');
  assertStrict.ok(pids.includes(10) && pids.includes(20), 'Browser and Renderer PIDs included');

  // 7) applyCommandLine only sets --disk-cache-size for valid enabled modes A/B/C
  const runApply = (cfg) => {
    const switches = [];
    const res = perfPolicy.applyCommandLine(
      { commandLine: { appendSwitch: (k, v) => switches.push([k, v]) } },
      cfg,
    );
    return { res, switches };
  };
  const modeA = runApply({ enabled: true, mode: 'A' });
  assertStrict.equal(modeA.res.applied, true);
  assertStrict.deepEqual(modeA.switches, [['disk-cache-size', String(perfPolicy.DISK_CACHE_A)]]);

  const modeC = runApply({ enabled: true, mode: 'C' });
  assertStrict.equal(modeC.res.applied, true);
  assertStrict.deepEqual(modeC.switches, [['disk-cache-size', String(perfPolicy.DISK_CACHE_C)]]);

  const disabled = runApply({ enabled: false, mode: 'C' });
  assertStrict.equal(disabled.res.applied, false);
  assertStrict.deepEqual(disabled.switches, []);

  // 8) Priority worker guard intercepts official ps1 scripts and passes through others
  perfPolicy.resetRuntimeStateForTest();
  let passthroughCount = 0;
  let guardEnabled = true;
  const fakeChildProc = {
    spawn(cmd, args) {
      passthroughCount += 1;
      return { cmd, args, passthrough: true };
    },
  };
  perfPolicy.installPriorityWorkerGuard({
    childProcessModule: fakeChildProc,
    getConfig: () => ({ enabled: guardEnabled, mode: 'A', replacePriorityWorkers: true }),
  });

  const dummyGpu = fakeChildProc.spawn('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', 'D:\\HeyboxChat\\app\\gpu-process-priority.ps1', '-RootPid', '1234',
  ]);
  assertStrict.equal(passthroughCount, 0, 'gpu-process-priority.ps1 should be intercepted');
  assertStrict.equal(dummyGpu.pid, 0);
  const exitPromise = new Promise((resolve) => dummyGpu.once('exit', (code) => resolve(code)));
  assertStrict.equal(await exitPromise, 0);

  const dummyCap = fakeChildProc.spawn('powershell.exe', [
    '-NoLogo', '-File', 'D:\\HeyboxChat\\app\\capture-thread-priority.ps1',
    '-ThreadName', 'desktopCaptureThread,customCap', '-Level', 'highest',
  ]);
  assertStrict.equal(passthroughCount, 0, 'capture-thread-priority.ps1 should be intercepted');
  assertStrict.equal(dummyCap.pid, 0);

  const normalSpawn = fakeChildProc.spawn('git.exe', ['status']);
  assertStrict.equal(passthroughCount, 1, 'unrelated commands should pass through');
  assertStrict.equal(normalSpawn.passthrough, true);

  guardEnabled = false;
  const unguarded = fakeChildProc.spawn('powershell.exe', ['-File', 'gpu-process-priority.ps1']);
  assertStrict.equal(passthroughCount, 2, 'disabled config should not intercept ps1');
  assertStrict.equal(unguarded.passthrough, true);

  // 9) Event-driven GPU priority + capture thread boost one-shot execution
  perfPolicy.resetRuntimeStateForTest();
  const gpuSpawnCalls = [];
  const gpuMockSpawn = (cmd, args) => {
    gpuSpawnCalls.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from('2\n'));
      child.emit('close', 0);
    });
    return child;
  };
  const gpuRes = await perfPolicy.applyGpuPriorityOnce([3001, 3002], { spawnFn: gpuMockSpawn });
  assertStrict.equal(gpuRes.ok, true);
  assertStrict.equal(gpuRes.applied, 2);
  assertStrict.equal(gpuSpawnCalls.length, 1);
  // Repeat call for same PIDs is deduped
  const gpuDedup = await perfPolicy.applyGpuPriorityOnce([3001, 3002], { spawnFn: gpuMockSpawn });
  assertStrict.equal(gpuDedup.skipped, 'already-applied');
  assertStrict.equal(gpuSpawnCalls.length, 1);

  const capSpawnCalls = [];
  const capMockSpawn = (cmd, args) => {
    capSpawnCalls.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from('1\n'));
      child.emit('close', 0);
    });
    return child;
  };
  const capRes = await perfPolicy.boostCaptureThread(
    { app: { getAppMetrics: () => [{ pid: 4001, type: 'Browser' }] } },
    { force: true, delayMs: 0, retryDelayMs: 0, spawnFn: capMockSpawn },
  );
  assertStrict.equal(capRes.ok, true);
  assertStrict.equal(capRes.boosted, 1);
  assertStrict.equal(capSpawnCalls.length, 1);
  assertStrict.ok(capSpawnCalls[0].args.join(' ').includes('desktopCaptureThread'));

  // 10) needsRestart tracks replacePriorityWorkers changes
  perfPolicy.applyCommandLine(
    { commandLine: { appendSwitch: () => {} } },
    { enabled: true, mode: 'A', replacePriorityWorkers: true },
  );
  assertStrict.equal(perfPolicy.needsRestart({ enabled: true, mode: 'A', replacePriorityWorkers: true }), false);
  assertStrict.equal(perfPolicy.needsRestart({ enabled: true, mode: 'A', replacePriorityWorkers: false }), true);
}

async function testEdgeTts() {
  const edgeTts = require('../runtime/lib/edge-tts.js');
  const token = edgeTts.genSecMsGecV2(1700000000);
  assert(/^[0-9A-F]{16}-[0-9A-F]{64}$/.test(token), 'Sec-MS-GEC v2 格式应为 16-64 位十六进制');
  assert(edgeTts.formatRate(1) === '+0%', 'rate=1 应为 +0%');
  assert(edgeTts.formatRate(1.5) === '+50%', 'rate=1.5 应为 +50%');
  assert(edgeTts.formatRate(0.5) === '-50%', 'rate=0.5 应为 -50%');
  assert(edgeTts.formatRate(3) === '+100%', 'rate=3 应限制为 +100%');
  assert(edgeTts.escapeXml('a & <b "c">') === 'a &amp; &lt;b &quot;c&quot;&gt;', 'XML 转义正确');
  const ssml = edgeTts.buildSsml('hello & <world>', 'zh-CN-YunxiNeural', 1.25);
  assert(ssml.includes('name="zh-CN-YunxiNeural"'), 'SSML 应包含指定音色');
  assert(ssml.includes('rate="+25%"'), 'SSML 应包含正确语速');
  assert(ssml.includes('hello &amp; &lt;world&gt;'), 'SSML 文本应被转义');
  const emptyRes = await edgeTts.synthesize({ text: '   ' });
  assert(emptyRes.ok === false, '空文本应返回 ok=false');
}

const steps = [
  ['versioning', testVersioning],
  ['self-update-compare', testSelfUpdateCompare],
  ['map-limit', testMapLimit],
  ['cli-help', testCliHelp],
  ['reinstall', testReinstall],
  ['hotfix-html-backup', testHotfixHtmlBackup],
  ['security-and-guards', testSecurityAndGuards],
  ['failure-recovery', () => import('./test-failure-recovery.mjs').then(m => m.run())],
  ['client-compat', testClientCompat],
  ['marketplace-layout', testMarketplaceLayout],
  ['runtime-pending-details', testRuntimePendingDetails],
  ['settings-shell-ui', testSettingsShellUi],
  ['spotlight-onboard', testSpotlightOnboard],
  ['update-dialog-patch', testUpdateDialogPatch],
  ['perf-policy', testPerfPolicy],
  ['edge-tts', testEdgeTts],
];

let failed = 0;
for (const [name, fn] of steps) {
  try {
    await fn();
    console.log(`ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`fail ${name}: ${err instanceof Error ? err.message : err}`);
  }
}

if (failed) {
  process.exitCode = 1;
} else {
  console.log('CI checks passed');
}
