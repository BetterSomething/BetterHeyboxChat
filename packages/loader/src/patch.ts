import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  HTML_MARKER,
  HTML_SNIPPET,
  INDEX_SNIPPET,
  LOADER_VERSION,
  MARKER_BEGIN,
  MARKER_END,
  MIN_SUPPORTED_CLIENT_VERSION,
  PRELOAD_SNIPPET,
  isSupportedClientVersion,
} from './constants.js';
import { getRuntimeSourceDir } from './detect.js';
import type { ClientInstall, InstallManifest, PatchState } from './types.js';

const MANIFEST_FILE = 'install.json';
const BACKUP_DIR = '.backup';
const requireRuntime = createRequire(import.meta.url);

function normalizeEnv(content: string): string {
  return requireRuntime(path.join(getRuntimeSourceDir(), 'lib/env-config.cjs'))(content);
}

export function readPatchState(appDir: string): PatchState {
  const preloadPath = path.join(appDir, 'source/preload/index.js');
  const htmlPath = path.join(appDir, 'webapp/index.html');
  const indexPath = path.join(appDir, 'index.js');
  const runtimeDir = path.join(appDir, 'betterheyboxchat');
  const manifestPath = path.join(runtimeDir, MANIFEST_FILE);

  const preloadPatched = fs.existsSync(preloadPath)
    ? fs.readFileSync(preloadPath, 'utf8').includes(MARKER_BEGIN)
    : false;
  const htmlPatched = fs.existsSync(htmlPath)
    ? fs.readFileSync(htmlPath, 'utf8').includes(HTML_MARKER)
    : false;
  const indexExists = fs.existsSync(indexPath);
  const indexPatched = indexExists
    ? fs.readFileSync(indexPath, 'utf8').includes(MARKER_BEGIN)
    : false;
  const runtimePresent = fs.existsSync(path.join(runtimeDir, 'loader.js'));

  const state: PatchState = {
    installed: preloadPatched && htmlPatched && runtimePresent && (!indexExists || indexPatched),
    preloadPatched,
    htmlPatched,
    indexPatched,
    runtimePresent,
  };

  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as InstallManifest;
      if (manifest && typeof manifest === 'object') {
        state.loaderVersion = manifest.loaderVersion;
        state.installedAt = manifest.installedAt;
        state.clientVersion = manifest.clientVersion;
        state.installRoot = manifest.installRoot;
        state.appDir = manifest.appDir;
      }
    } catch {
      /* 忽略损坏的 install.json，按补丁标记继续 */
    }
  }

  return state;
}

export function assertClientSupported(version: string): void {
  if (!isSupportedClientVersion(version)) {
    throw new Error(
      `客户端版本 ${version} 暂不支持。最低支持版本：${MIN_SUPPORTED_CLIENT_VERSION} 及以上`,
    );
  }
}

export async function installPatches(install: ClientInstall): Promise<void> {
  assertClientSupported(install.version);

  const state = readPatchState(install.appDir);
  if (state.installed) {
    throw new Error('BetterHeyboxChat 已安装。更新请执行 reinstall。');
  }

  const runtimeDir = path.join(install.appDir, 'betterheyboxchat');
  fs.mkdirSync(path.join(runtimeDir, BACKUP_DIR), { recursive: true });

  const backedUpFiles: string[] = [];
  patchPreload(install.appDir, backedUpFiles);
  patchIndexHtml(install.appDir, backedUpFiles);
  patchIndexJs(install.appDir, backedUpFiles);
  ensureEnvProd(install.appDir, backedUpFiles);
  deployRuntime(install.appDir);

  const manifest: InstallManifest = {
    loaderVersion: LOADER_VERSION,
    installedAt: new Date().toISOString(),
    clientVersion: install.version,
    installRoot: install.installRoot,
    appDir: install.appDir,
    backedUpFiles,
  };

  fs.writeFileSync(path.join(runtimeDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2), 'utf8');
}

export async function reinstallPatches(install: ClientInstall): Promise<void> {
  assertClientSupported(install.version);
  const state = readPatchState(install.appDir);
  const anyPresent =
    state.installed
    || state.preloadPatched
    || state.htmlPatched
    || state.indexPatched
    || state.runtimePresent;
  if (anyPresent) {
    await uninstallPatches(install.appDir);
  }
  await installPatches(install);
}

export async function uninstallPatches(appDir: string): Promise<void> {
  const state = readPatchState(appDir);
  const anyPresent =
    state.installed
    || state.preloadPatched
    || state.htmlPatched
    || state.indexPatched
    || state.runtimePresent;
  if (!anyPresent) {
    throw new Error('未检测到 BetterHeyboxChat 安装。');
  }

  restoreFile(appDir, 'source/preload/index.js');
  restoreFile(appDir, 'webapp/index.html');
  restoreFile(appDir, 'index.js');
  restoreEnvJs(appDir);

  const runtimeDir = path.join(appDir, 'betterheyboxchat');
  if (fs.existsSync(runtimeDir)) {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}

function patchPreload(appDir: string, backedUpFiles: string[]): void {
  const filePath = path.join(appDir, 'source/preload/index.js');
  const original = fs.readFileSync(filePath, 'utf8');

  if (original.includes(MARKER_BEGIN)) {
    throw new Error('preload/index.js 已包含 BetterHeyboxChat 标记。');
  }

  backupFile(appDir, filePath, backedUpFiles);
  fs.writeFileSync(filePath, `${original.trimEnd()}\n\n${PRELOAD_SNIPPET}\n`, 'utf8');
}

function patchIndexJs(appDir: string, backedUpFiles: string[]): void {
  const filePath = path.join(appDir, 'index.js');
  if (!fs.existsSync(filePath)) return;

  const original = fs.readFileSync(filePath, 'utf8');
  if (original.includes(MARKER_BEGIN)) {
    throw new Error('index.js 已包含 BetterHeyboxChat 标记。');
  }

  backupFile(appDir, filePath, backedUpFiles);
  fs.writeFileSync(filePath, `${INDEX_SNIPPET}\n\n${original}`, 'utf8');
}

function ensureEnvProd(appDir: string, backedUpFiles: string[]): void {
  const filePath = path.join(appDir, 'env.js');
  if (!fs.existsSync(filePath)) return;

  const original = fs.readFileSync(filePath, 'utf8');
  const updated = normalizeEnv(original);
  if (updated === original) return;

  backupFile(appDir, filePath, backedUpFiles);
  fs.writeFileSync(filePath, updated, 'utf8');
}

function patchIndexHtml(appDir: string, backedUpFiles: string[]): void {
  const filePath = path.join(appDir, 'webapp/index.html');
  const original = fs.readFileSync(filePath, 'utf8');

  if (original.includes(HTML_MARKER)) {
    throw new Error('webapp/index.html 已包含 BetterHeyboxChat 标记。');
  }

  backupFile(appDir, filePath, backedUpFiles);

  const injected = original.includes('<head>')
    ? original.replace('<head>', `<head>${HTML_SNIPPET}`)
    : `${HTML_SNIPPET}${original}`;

  fs.writeFileSync(filePath, injected, 'utf8');
}

function deployRuntime(appDir: string): void {
  const sourceDir = getRuntimeSourceDir();
  const targetDir = path.join(appDir, 'betterheyboxchat');

  fs.mkdirSync(targetDir, { recursive: true });
  copyDirectory(sourceDir, targetDir);
}

function copyDirectory(source: string, target: string): void {
  fs.mkdirSync(target, { recursive: true });

  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);

    if (entry.isDirectory()) {
      copyDirectory(sourcePath, targetPath);
    } else {
      fs.copyFileSync(sourcePath, targetPath);
    }
  }
}

function backupFile(appDir: string, filePath: string, backedUpFiles: string[]): void {
  const relative = path.relative(appDir, filePath);
  const backupPath = path.join(appDir, 'betterheyboxchat', BACKUP_DIR, relative);

  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(filePath, backupPath);
  backedUpFiles.push(relative);
}

function restoreEnvJs(appDir: string): void {
  const targetPath = path.join(appDir, 'env.js');
  const backupPath = path.join(appDir, 'betterheyboxchat', BACKUP_DIR, 'env.js');
  let content = '';
  if (fs.existsSync(backupPath)) {
    content = fs.readFileSync(backupPath, 'utf8');
  } else if (fs.existsSync(targetPath)) {
    content = fs.readFileSync(targetPath, 'utf8');
  } else {
    return;
  }
  fs.writeFileSync(targetPath, normalizeEnv(content), 'utf8');
}

function restoreFile(appDir: string, relativePath: string): void {
  const targetPath = path.join(appDir, relativePath);
  const backupPath = path.join(appDir, 'betterheyboxchat', BACKUP_DIR, relativePath);

  if (relativePath.endsWith('index.html')) {
    restoreIndexHtml(appDir, targetPath, backupPath);
    return;
  }

  if (relativePath.endsWith('preload/index.js') || relativePath === 'index.js') {
    restoreJsFile(targetPath, backupPath);
    return;
  }

  if (fs.existsSync(backupPath)) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(backupPath, targetPath);
    return;
  }

}

function restoreJsFile(targetPath: string, backupPath: string): void {
  if (fs.existsSync(targetPath)) {
    const live = fs.readFileSync(targetPath, 'utf8');
    if (live.includes(MARKER_BEGIN) && live.includes(MARKER_END)) {
      const cleaned = removeMarkedBlock(live, MARKER_BEGIN, MARKER_END);
      if (fs.existsSync(backupPath) && fs.readFileSync(backupPath, 'utf8').trim() === cleaned.trim()) {
        fs.copyFileSync(backupPath, targetPath);
      } else if (cleaned.trim().length > 0) {
        fs.writeFileSync(targetPath, cleaned, 'utf8');
      } else if (fs.existsSync(backupPath)) {
        fs.copyFileSync(backupPath, targetPath);
      } else {
        fs.writeFileSync(targetPath, cleaned, 'utf8');
      }
    } else if (live.includes(MARKER_BEGIN) && fs.existsSync(backupPath)) {
      fs.copyFileSync(backupPath, targetPath);
    }
    return;
  }

  if (fs.existsSync(backupPath)) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(backupPath, targetPath);
  }
}

function restoreIndexHtml(appDir: string, targetPath: string, backupPath: string): void {
  const live = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
  if (fs.existsSync(backupPath)) {
    const backup = fs.readFileSync(backupPath, 'utf8');
    const liveOfficial = live === null ? null : htmlWithoutSnippet(live);
    if (preferHtmlBackup(appDir, backup, liveOfficial)) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(backupPath, targetPath);
      return;
    }
  }
  if (live !== null && live.includes(HTML_MARKER)) {
    fs.writeFileSync(targetPath, htmlWithoutSnippet(live), 'utf8');
  }
}

function htmlWithoutSnippet(content: string): string {
  return content.split(HTML_SNIPPET).join('');
}

function preferHtmlBackup(appDir: string, backup: string, liveOfficial: string | null): boolean {
  if (liveOfficial !== null && htmlAssetState(appDir, liveOfficial) === 'present') {
    if (backup !== liveOfficial) return false;
  }
  if (htmlAssetState(appDir, backup) !== 'missing') return true;
  return !(liveOfficial !== null && htmlAssetState(appDir, liveOfficial) === 'present');
}

function htmlAssetState(appDir: string, html: string): 'uncheckable' | 'present' | 'missing' {
  const refs = htmlLocalAssetRefs(html);
  if (refs.length === 0) return 'uncheckable';
  const webapp = path.join(appDir, 'webapp');
  for (const rel of refs) {
    const filePath = path.join(webapp, rel);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return 'missing';
  }
  return 'present';
}

function htmlLocalAssetRefs(html: string): string[] {
  const refs: string[] = [];
  const re = /(?:^|\s)(?:src|href)\s*=\s*(["'])(.*?)\1/gi;
  for (const match of html.matchAll(re)) {
    const rel = localWebappAsset(match[2]);
    if (rel) refs.push(rel);
  }
  return refs;
}

function localWebappAsset(value: string): string | null {
  const pathOnly = value.trim().split(/[?#]/)[0];
  if (
    !pathOnly
    || pathOnly.startsWith('#')
    || pathOnly.startsWith('/')
    || pathOnly.startsWith('//')
    || pathOnly.includes('://')
    || pathOnly.includes('..')
  ) {
    return null;
  }
  return pathOnly;
}

function removeMarkedBlock(content: string, begin: string, end: string): string {
  const start = content.indexOf(begin);
  if (start === -1) return content;
  const endIndex = content.indexOf(end, start);
  if (endIndex === -1) return content;
  const before = content.slice(0, start).trimEnd();
  const after = content.slice(endIndex + end.length).trimStart();
  if (!before) return after.endsWith('\n') ? after : `${after}\n`;
  if (!after) return `${before}\n`;
  return `${before}\n\n${after}`;
}

export function formatPatchState(state: PatchState): string {
  const lines = [
    `安装状态: ${state.installed ? '已安装' : '未安装'}`,
    `Preload 补丁: ${state.preloadPatched ? '是' : '否'}`,
    `HTML 补丁: ${state.htmlPatched ? '是' : '否'}`,
    `主进程补丁: ${state.indexPatched ? '是' : '否'}`,
    `运行时文件: ${state.runtimePresent ? '是' : '否'}`,
  ];

  if (state.loaderVersion) lines.push(`Loader 版本: ${state.loaderVersion}`);
  if (state.clientVersion) lines.push(`客户端版本: ${state.clientVersion}`);
  if (state.installedAt) lines.push(`安装时间: ${state.installedAt}`);
  if (state.appDir) lines.push(`App 目录: ${state.appDir}`);

  return lines.join('\n');
}
