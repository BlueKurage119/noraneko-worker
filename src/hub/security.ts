import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { type HubConfig, HubConfig as HubConfigSchema } from '../contracts/common.ts';

export interface UidLookupDeps {
  getuid?: () => number | undefined;
  geteuid?: () => number | undefined;
  resolveUserUid?: (username: string) => number | null;
}

export function defaultResolveUserUid(username: string): number | null {
  if (!/^[A-Za-z0-9._-]+$/.test(username)) {
    return null;
  }
  try {
    const out = execFileSync('/usr/bin/id', ['-u', username], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!/^\d+$/.test(out)) {
      return null;
    }
    const uid = Number.parseInt(out, 10);
    return Number.isSafeInteger(uid) && uid >= 0 ? uid : null;
  } catch {
    return null;
  }
}

// 実 UID と実効 UID の一致、UID 0 の拒否、UID 取得可否を検査する（2.6）
export function verifyExecutionUids(deps?: UidLookupDeps): number {
  const uid = deps?.getuid !== undefined ? deps.getuid() : process.getuid?.();
  const euid = deps?.geteuid !== undefined ? deps.geteuid() : process.geteuid?.();
  if (uid === undefined || euid === undefined || !Number.isSafeInteger(uid) || !Number.isSafeInteger(euid)) {
    throw new Error('実行者の UID または実効 UID を取得できません');
  }
  if (uid !== euid) {
    throw new Error(`実 UID（${uid}）と実効 UID（${euid}）が一致しません`);
  }
  if (uid === 0) {
    throw new Error('UID 0（root）での実行は許可されていません');
  }
  return uid;
}

// 構成された受注者ユーザー UID と実行者 UID が一致しないことを検査する（2.6）
export function verifyWorkerUidMismatch(currentUid: number, workerUser: string, deps?: UidLookupDeps): void {
  const resolver = deps?.resolveUserUid ?? defaultResolveUserUid;
  const workerUid = resolver(workerUser);
  if (workerUid === null) {
    throw new Error(`受注者ユーザー（${workerUser}）の UID を取得・照合できません`);
  }
  if (workerUid === currentUid) {
    throw new Error(`受注者ユーザー（${workerUser}, UID=${workerUid}）として実行することはできません`);
  }
}

export function lstatIfExists(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function assertOwnedAndMode(
  st: Stats,
  targetPath: string,
  expectedMode: number,
  expectedKind: 'dir' | 'file',
  expectedUid?: number,
): void {
  if (st.isSymbolicLink()) {
    throw new Error(`シンボリックリンクは許可されていません: ${targetPath}`);
  }
  if (expectedKind === 'dir' && !st.isDirectory()) {
    throw new Error(`ディレクトリではありません: ${targetPath}`);
  }
  if (expectedKind === 'file' && !st.isFile()) {
    throw new Error(`通常ファイルではありません: ${targetPath}`);
  }
  const currentUid = expectedUid ?? process.getuid?.();
  if (currentUid === undefined) {
    throw new Error(`実行者の UID を取得できません: ${targetPath}`);
  }
  if (st.uid !== currentUid) {
    throw new Error(`所有者が現在のユーザーと一致しません: ${targetPath}`);
  }
  const actualMode = st.mode & 0o777;
  if (actualMode !== expectedMode) {
    throw new Error(
      `権限が不正です（期待=${expectedMode.toString(8)}, 実際=${actualMode.toString(8)}）: ${targetPath}`,
    );
  }
}

// 祖先ディレクトリが実ディレクトリで、所有者が root または実行者であり、
// グループまたは他者に書込み可能な場合は sticky bit があることを確かめる（2.6）
export function assertSafeAncestors(targetPath: string, currentUid: number): void {
  const resolved = path.resolve(targetPath);
  const ancestors: string[] = [];
  let cur = path.dirname(resolved);
  while (true) {
    ancestors.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  // 根から順に、存在する祖先をすべて検査する
  ancestors.reverse();
  for (const dir of ancestors) {
    const st = lstatIfExists(dir);
    if (st === null) {
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`祖先ディレクトリにシンボリックリンクは許可されていません: ${dir}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`祖先がディレクトリではありません: ${dir}`);
    }
    if (st.uid !== 0 && st.uid !== currentUid) {
      throw new Error(`祖先ディレクトリの所有者が root または実行者ではありません: ${dir}`);
    }
    const perm = st.mode & 0o7777;
    const writableByGroupOrOther = (perm & 0o022) !== 0;
    const hasStickyBit = (perm & 0o1000) !== 0;
    if (writableByGroupOrOther && !hasStickyBit) {
      throw new Error(`共有書込み可能な祖先ディレクトリに sticky bit がありません: ${dir}`);
    }
  }
}

export function ensureSecureDir(dirPath: string, expectedUid?: number): void {
  const uid = expectedUid ?? process.getuid?.();
  if (uid === undefined) {
    throw new Error('実行者の UID を取得できません');
  }
  assertSafeAncestors(dirPath, uid);
  const st = lstatIfExists(dirPath);
  if (st === null) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    chmodSync(dirPath, 0o700);
    assertSafeAncestors(dirPath, uid);
    assertOwnedAndMode(lstatSync(dirPath), dirPath, 0o700, 'dir', uid);
    return;
  }
  assertOwnedAndMode(st, dirPath, 0o700, 'dir', uid);
}

// コマンド用：既存のハブ領域を検証する（存在しなければ作らず拒否する。2.6）
export function verifyExistingSecureDir(dirPath: string, currentUid: number): void {
  assertSafeAncestors(dirPath, currentUid);
  const st = lstatIfExists(dirPath);
  if (st === null) {
    throw new Error(`ハブ領域が存在しません: ${dirPath}`);
  }
  assertOwnedAndMode(st, dirPath, 0o700, 'dir', currentUid);
}

export function assertNotSymlinkIfExists(targetPath: string): void {
  const st = lstatIfExists(targetPath);
  if (st?.isSymbolicLink()) {
    throw new Error(`シンボリックリンクは許可されていません: ${targetPath}`);
  }
}

export function verifySecureFileIfExists(filePath: string, currentUid?: number): boolean {
  const st = lstatIfExists(filePath);
  if (st === null) {
    return false;
  }
  assertOwnedAndMode(st, filePath, 0o600, 'file', currentUid);
  return true;
}

export function readSecureFileStrict(filePath: string, expectedUid?: number): string {
  const lst = lstatSync(filePath);
  assertOwnedAndMode(lst, filePath, 0o600, 'file', expectedUid);

  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fst = fstatSync(fd);
    assertOwnedAndMode(fst, filePath, 0o600, 'file', expectedUid);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const MIRROR_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateHubConfig(rawConfig: unknown): HubConfig {
  const config = HubConfigSchema.parse(rawConfig);
  if (config.mcp_port === config.ui_port) {
    throw new Error(`mcp_port と ui_port が重複しています（${config.mcp_port}）`);
  }
  const projectNames = new Set<string>();
  const mirrorPaths = new Set<string>();
  for (const p of config.projects) {
    if (projectNames.has(p.name)) {
      throw new Error(`設定のプロジェクト名が重複しています: ${p.name}`);
    }
    projectNames.add(p.name);

    if (!path.isAbsolute(p.mirror_path) || p.mirror_path.includes('\0') || p.mirror_path.endsWith('/')) {
      throw new Error(`設定の mirror_path の形式が不正です: ${p.mirror_path}`);
    }
    if (path.normalize(p.mirror_path) !== p.mirror_path) {
      throw new Error(`設定の mirror_path が正規のパスではありません: ${p.mirror_path}`);
    }
    const base = path.basename(p.mirror_path);
    if (!base.endsWith('.git') || !MIRROR_NAME_PATTERN.test(base.slice(0, -4))) {
      throw new Error(`設定の mirror_path の名前が不正です: ${p.mirror_path}`);
    }
    if (mirrorPaths.has(p.mirror_path)) {
      throw new Error(`設定の mirror_path が重複しています: ${p.mirror_path}`);
    }
    mirrorPaths.add(p.mirror_path);
  }
  const modelKeys = new Set<string>();
  for (const m of config.model_table) {
    const key = `${m.cli}\n${m.model}`;
    if (modelKeys.has(key)) {
      throw new Error(`設定のモデル表の組が重複しています: (${m.cli}, ${m.model})`);
    }
    modelKeys.add(key);
  }
  return config;
}
