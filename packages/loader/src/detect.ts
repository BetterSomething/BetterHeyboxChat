import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, TextDecoder } from 'node:util';
import {
  HEYBOX_DISPLAY_NAME_HINTS,
  PROGRAM_FILES_FOLDERS,
  REGISTRY_APP_PATH_KEYS,
  REGISTRY_UNINSTALL_KEYS,
} from './constants.js';
import type { ClientInstall } from './types.js';

const execFileAsync = promisify(execFile);

const SEMVER_DIR = /^\d+\.\d+\.\d+$/;
const REG_STRING_SPLIT = /\s+REG_(?:EXPAND_)?SZ\s+/i;

export function stripIconIndex(value: string): string {
  const trimmed = value.trim().replace(/^"|"$/g, '').trim();
  const comma = trimmed.lastIndexOf(',');
  if (comma >= 0 && /^[-\d]+$/.test(trimmed.slice(comma + 1))) {
    return trimmed.slice(0, comma).trim().replace(/^"|"$/g, '');
  }
  return trimmed;
}

export function expandEnvVars(value: string): string {
  return value.replace(/%([^%]+)%/g, (full, name: string) => {
    const direct = process.env[name];
    if (direct !== undefined) return direct;
    const upper = name.toUpperCase();
    for (const [key, val] of Object.entries(process.env)) {
      if (key.toUpperCase() === upper && val !== undefined) {
        return val;
      }
    }
    return full;
  });
}

function decodeRegOutput(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('gbk').decode(buf);
  }
}

async function execRegQuery(key: string): Promise<string> {
  const { stdout } = await execFileAsync('reg', ['query', key], {
    encoding: 'buffer',
    windowsHide: true,
    timeout: 5000,
  });
  return decodeRegOutput(stdout);
}

function extractRegStringValue(line: string): string | undefined {
  const match = REG_STRING_SPLIT.exec(line);
  if (!match) {
    if (/\s+REG_(?:EXPAND_)?SZ$/i.test(line)) return '';
    return undefined;
  }
  return line.slice(match.index + match[0].length).trim();
}

function heyboxUnder(base: string): string {
  return path.join(base, 'Qingfeng', 'HeyboxChat');
}

function pushUniquePath(out: string[], candidate: string) {
  const key = candidate.toLowerCase();
  if (!out.some((existing) => existing.toLowerCase() === key)) {
    out.push(candidate);
  }
}

function mountedDriveLetters(): string[] {
  const out: string[] = [];
  for (let code = 67; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    try {
      if (fs.existsSync(`${letter}:\\`) && fs.statSync(`${letter}:\\`).isDirectory()) {
        out.push(letter);
      }
    } catch {
      continue;
    }
  }
  return out;
}

/** 扫本机已挂载盘符上的 Program Files，再加上环境变量里的 Program Files。 */
export function programFilesHeyboxCandidates(): string[] {
  const out: string[] = [];
  for (const envName of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
    const base = process.env[envName];
    if (base) pushUniquePath(out, heyboxUnder(base));
  }
  for (const letter of mountedDriveLetters()) {
    const drive = `${letter}:\\`;
    for (const folder of PROGRAM_FILES_FOLDERS) {
      pushUniquePath(out, heyboxUnder(path.join(drive, folder)));
    }
  }
  return out;
}

export function defaultInstallFallbacks(): string[] {
  const localBase =
    process.env.LOCALAPPDATA ||
    (process.env.USERPROFILE
      ? path.join(process.env.USERPROFILE, 'AppData', 'Local')
      : '');
  const out: string[] = [];
  if (localBase) {
    pushUniquePath(out, heyboxUnder(localBase));
  }
  for (const candidate of programFilesHeyboxCandidates()) {
    pushUniquePath(out, candidate);
  }
  return out;
}

export function collectCandidateRoots(opts: {
  manualRoot?: string;
  registryRoots?: string[];
  fallbacks?: string[];
}): string[] {
  const roots = opts.manualRoot
    ? [opts.manualRoot]
    : [...(opts.registryRoots ?? []), ...(opts.fallbacks ?? [])];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of roots) {
    const key = root.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(root);
    }
  }
  return out;
}

export async function detectInstall(installRoot?: string): Promise<ClientInstall | null> {
  const roots = installRoot
    ? collectCandidateRoots({ manualRoot: installRoot })
    : collectCandidateRoots({
        registryRoots: await findRegistryInstallRoots(),
        fallbacks: defaultInstallFallbacks(),
      });

  const seen = new Set<string>();
  for (const root of roots) {
    try {
      const inferred = await inferInstallRoot(root);
      if (!inferred || seen.has(inferred)) continue;
      seen.add(inferred);
      const install = await resolveInstallFromRoot(inferred);
      if (install) return install;
    } catch {
      continue;
    }
  }

  return null;
}

async function findRegistryInstallRoots(): Promise<string[]> {
  if (process.platform !== 'win32') return [];

  const roots: string[] = [];
  await collectAppPathRoots(roots);
  await collectUninstallRoots(roots);
  return roots;
}

async function collectAppPathRoots(roots: string[]): Promise<void> {
  for (const key of REGISTRY_APP_PATH_KEYS) {
    const values = await readRegValues(key);
    if (!values) continue;
    await pushInferredRoot(roots, values.defaultValue);
    await pushInferredRoot(roots, values.path);
  }
}

async function collectUninstallRoots(roots: string[]): Promise<void> {
  for (const key of REGISTRY_UNINSTALL_KEYS) {
    let subKeys: string[] = [];
    try {
      const stdout = await execRegQuery(key);
      subKeys = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('HKEY_'));
    } catch {
      continue;
    }

    for (const subKey of subKeys) {
      const info = await readUninstallKey(subKey);
      if (!info) continue;
      if (!matchesHeyboxName(info.displayName) || looksLikeAccelerator(info.displayName)) {
        continue;
      }
      await pushInferredRoot(roots, info.installLocation);
      await pushInferredRoot(roots, info.displayIcon);
    }
  }
}

async function readRegValues(
  key: string,
): Promise<{ defaultValue?: string; path?: string } | null> {
  try {
    const stdout = await execRegQuery(key);
    let defaultValue: string | undefined;
    let pathValue: string | undefined;
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^\(Default\)/i.test(trimmed) || /^\(默认\)/.test(trimmed)) {
        defaultValue = extractRegStringValue(trimmed);
      }
      if (/^Path\s/i.test(trimmed)) {
        pathValue = extractRegStringValue(trimmed);
      }
    }
    return { defaultValue, path: pathValue };
  } catch {
    return null;
  }
}

async function readUninstallKey(
  subKey: string,
): Promise<{ displayName?: string; installLocation?: string; displayIcon?: string } | null> {
  try {
    const stdout = await execRegQuery(subKey);

    let displayName: string | undefined;
    let installLocation: string | undefined;
    let displayIcon: string | undefined;

    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^DisplayName\s/i.test(trimmed)) {
        displayName = extractRegStringValue(trimmed);
      }
      if (/^InstallLocation\s/i.test(trimmed)) {
        installLocation = extractRegStringValue(trimmed);
      }
      if (/^DisplayIcon\s/i.test(trimmed)) {
        displayIcon = extractRegStringValue(trimmed);
      }
    }

    if (!displayName && !installLocation && !displayIcon) return null;
    return { displayName, installLocation, displayIcon };
  } catch {
    return null;
  }
}

function matchesHeyboxName(name?: string): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return HEYBOX_DISPLAY_NAME_HINTS.some((hint) => lower.includes(hint.toLowerCase()));
}

function looksLikeAccelerator(name?: string): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes('加速') || lower.includes('accelerator') || lower.includes('heyboxacc');
}

async function pushInferredRoot(roots: string[], raw?: string): Promise<void> {
  if (!raw) return;
  const expanded = expandEnvVars(raw);
  const inferred = await inferInstallRoot(stripIconIndex(expanded));
  if (inferred && !roots.includes(inferred)) {
    roots.push(inferred);
  }
}

async function inferInstallRoot(start: string): Promise<string | null> {
  let current = expandEnvVars(start).trim();
  if (!current) return null;
  try {
    if (fs.existsSync(current) && fs.statSync(current).isFile()) {
      current = path.dirname(current);
    }
  } catch {
    // 忽略当前路径 stat 异常，继续按层级探测
  }

  for (let i = 0; i < 8; i += 1) {
    try {
      if (await resolveInstallFromRoot(current)) {
        return normalizePath(current);
      }
    } catch {
      // 单个目录无权限或异常时跳过继续向上
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

async function resolveInstallFromRoot(installRoot: string): Promise<ClientInstall | null> {
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(installRoot) || !fs.statSync(installRoot).isDirectory()) {
      return null;
    }
    entries = fs.readdirSync(installRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const versionDirs = entries
    .filter((entry) => {
      try {
        const isDir =
          entry.isDirectory()
          || (entry.isSymbolicLink() && fs.statSync(path.join(installRoot, entry.name)).isDirectory());
        return isDir && SEMVER_DIR.test(entry.name);
      } catch {
        return false;
      }
    })
    .map((entry) => entry.name)
    .sort(compareSemver)
    .reverse();

  for (const version of versionDirs) {
    try {
      const install = await resolveAppDir(installRoot, version);
      if (install) return install;
    } catch {
      continue;
    }
  }

  return null;
}

async function resolveAppDir(
  installRoot: string,
  version: string,
): Promise<ClientInstall | null> {
  const versionDir = path.join(installRoot, version);
  const versionsRoot = path.join(versionDir, 'resources', 'versions');

  // 官方热更新（整包替换）只改 resources/versions/ 下的目录，外层加载器目录不动：
  // 外层 1.60.0 + 内层 1.61.0 是常态。所以不假设内外同名，枚举 semver 目录取最高版。
  let innerDirs: string[] = [];
  try {
    innerDirs = fs
      .readdirSync(versionsRoot, { withFileTypes: true })
      .filter((entry) => {
        try {
          const isDir =
            entry.isDirectory()
            || (entry.isSymbolicLink() && fs.statSync(path.join(versionsRoot, entry.name)).isDirectory());
          return isDir && SEMVER_DIR.test(entry.name);
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort(compareSemver)
      .reverse();
  } catch {
    return null;
  }

  let appDir: string | null = null;
  let clientVersion: string | undefined;
  let electronVersion: string | undefined;
  for (const inner of innerDirs) {
    const candidate = path.join(versionsRoot, inner, 'app');
    const packageJsonPath = path.join(candidate, 'package.json');
    let pkg: {
      name?: string;
      version?: string;
      devDependencies?: Record<string, string>;
    };
    try {
      if (!fs.existsSync(packageJsonPath) || !fs.statSync(packageJsonPath).isFile()) continue;
      pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    } catch {
      continue;
    }
    if (pkg.name !== 'heybox-chat-electron') continue;
    appDir = candidate;
    clientVersion = pkg.version;
    electronVersion = pkg.devDependencies?.electron;
    break;
  }

  if (appDir === null) return null;

  return {
    installRoot: normalizePath(installRoot),
    version: clientVersion || version,
    versionDir: normalizePath(versionDir),
    appDir: normalizePath(appDir),
    packageName: 'heybox-chat-electron',
    electronVersion,
  };
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function normalizePath(value: string): string {
  return path.resolve(value);
}

export function getRuntimeSourceDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../runtime'),
    path.resolve(here, '../../../runtime'),
    path.resolve(process.cwd(), 'runtime'),
    path.resolve(process.cwd(), 'packages/loader/runtime'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'loader.js'))) {
      return candidate;
    }
  }

  throw new Error('找不到 runtime 目录，请先执行 pnpm build');
}

export function formatInstallSummary(install: ClientInstall): string {
  return [
    `安装根目录: ${install.installRoot}`,
    `客户端版本: ${install.version}`,
    `App 目录:   ${install.appDir}`,
    install.electronVersion ? `Electron:   ${install.electronVersion}` : null,
    `平台:       ${os.platform()} ${os.arch()}`,
  ]
    .filter(Boolean)
    .join('\n');
}
