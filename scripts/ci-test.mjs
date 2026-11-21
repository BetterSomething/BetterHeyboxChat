#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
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
  } finally {
    if (prevProfile === undefined) delete process.env.BETTERHEYBOXCHAT_PROFILE;
    else process.env.BETTERHEYBOXCHAT_PROFILE = prevProfile;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function testMarketplaceLayout() {
  const source = fs.readFileSync(path.join(root, 'runtime/plugins/marketplace/index.js'), 'utf8');
  assert(source.includes("activeTab: 'catalog'"), '插件市场应默认显示在线插件标签');
  assert(source.includes("tab === 'installed'"), '插件市场应支持已安装标签');
  assert(source.includes('调试用，请勿乱填'), '本地调试区应显示风险提示');
  assert(source.includes("this.activeTab === 'installed'"), '已安装内容应按标签单独渲染');
  assert(source.includes('本地安装'), '已安装页应保留本地安装区');
  assert(source.includes('localDebugExpanded'), '本地调试区应有独立折叠状态');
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
