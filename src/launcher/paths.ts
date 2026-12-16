import {
  chmodSync,
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { isSameOrInside, LauncherOpError, type ValidatedLauncherConfig } from './config.ts';

export function assertAbsoluteNoNul(inputPath: string, label: string): void {
  if (!path.isAbsolute(inputPath) || inputPath.includes('\0')) {
    throw new LauncherOpError('path_not_allowed', `${label}は NUL を含まない絶対パスである必要があります`);
  }
}

export function isStrictlyInside(parentReal: string, candidatePath: string): boolean {
  const rel = path.relative(parentReal, candidatePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// baseReal から targetPath までの既存要素にシンボリックリンクがないことを検証し、直近の既存実パスを返す
export function verifyNoSymlinkFromBase(
  baseReal: string,
  targetPath: string,
): {
  existingReal: string;
  allExist: boolean;
  missingSegments: string[];
} {
  if (!isStrictlyInside(baseReal, targetPath)) {
    throw new LauncherOpError('path_not_allowed', '許可された領域の外側へのパスは指定できません');
  }
  const rel = path.relative(baseReal, targetPath);
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = baseReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) {
      continue;
    }
    cur = path.join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const parentDir = path.dirname(cur);
        const existingReal = realpathSync(parentDir);
        if (!isSameOrInside(baseReal, existingReal)) {
          throw new LauncherOpError('path_not_allowed', '親ディレクトリが許可された領域の外側です');
        }
        return {
          existingReal,
          allExist: false,
          missingSegments: segments.slice(i),
        };
      }
      throw new LauncherOpError('path_not_allowed', 'パスの状態を検証できません');
    }
    if (st.isSymbolicLink()) {
      throw new LauncherOpError('path_not_allowed', 'シンボリックリンクを含むパスは許可されません');
    }
    // 途中要素はディレクトリでなければならない
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', '親要素がディレクトリではありません');
    }
  }
  const existingReal = realpathSync(targetPath);
  if (!isStrictlyInside(baseReal, existingReal)) {
    throw new LauncherOpError('path_not_allowed', '実パスが許可された領域の外側です');
  }
  return {
    existingReal,
    allExist: true,
    missingSegments: [],
  };
}

// baseReal の下に一段ずつリンクなしを確認しながらディレクトリを作成する
export function ensureDirUnderBase(baseReal: string, targetDir: string, mode: number): string {
  if (!isStrictlyInside(baseReal, targetDir)) {
    throw new LauncherOpError('path_not_allowed', '許可された領域の外側にディレクトリを作れません');
  }
  const rel = path.relative(baseReal, targetDir);
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = baseReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new LauncherOpError('path_not_allowed', 'ディレクトリの確認に失敗しました');
      }
    }
    if (st === null) {
      let created = false;
      try {
        mkdirSync(cur, { mode });
        created = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new LauncherOpError('internal', 'ディレクトリの作成に失敗しました');
        }
      }
      st = lstatSync(cur);
      if (created && !st.isSymbolicLink() && st.isDirectory()) {
        // umask の影響を受けないよう指定モードを明示する（リンクでないことを確かめてから）
        chmodSync(cur, mode);
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', 'ディレクトリ以外の要素またはリンクが存在します');
    }
  }
  const real = realpathSync(cur);
  if (!isStrictlyInside(baseReal, real)) {
    throw new LauncherOpError('path_not_allowed', '作成したディレクトリの実パスが領域外です');
  }
  return real;
}

export function resolveRegisteredMirrorPath(config: ValidatedLauncherConfig, mirrorPath: string): string {
  assertAbsoluteNoNul(mirrorPath, 'mirror_path');
  const registered = config.mirrors.find((m) => m.mirrorPath === mirrorPath);
  if (registered === undefined) {
    throw new LauncherOpError('path_not_allowed', '未登録の本線の写しは指定できません');
  }
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(mirrorPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LauncherOpError('not_found', '登録済みの本線の写しが見つかりません');
    }
    throw new LauncherOpError('path_not_allowed', '本線の写しの状態を確認できません');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new LauncherOpError('path_not_allowed', '本線の写しは実ディレクトリである必要があります');
  }
  let real: string;
  try {
    real = realpathSync(mirrorPath);
  } catch {
    throw new LauncherOpError('path_not_allowed', '本線の写しの実パスを解決できません');
  }
  if (real !== registered.mirrorPath) {
    throw new LauncherOpError('path_not_allowed', '本線の写しの実パスが登録値と一致しません');
  }
  return real;
}

export interface NewClonePathPlan {
  // 正規化した作成先
  readonly target: string;
  // 既に何かある（呼出し元が precondition にするか、作業中の印を見て operation_in_progress にする）
  readonly exists: boolean;
}

// 作成先を検査し、親のフォルダーまで作る。既にあるかどうかは返すだけで、拒否は呼出し元が決める（Issue 51 の 2.1.9）
export function prepareNewClonePath(config: ValidatedLauncherConfig, clonePath: string): NewClonePathPlan {
  assertAbsoluteNoNul(clonePath, 'clone_path');
  // clonesRoot 自体が未作成の場合は workRootReal の下に作成する
  const clonesReal = ensureDirUnderBase(config.workRootReal, config.clonesRoot, 0o755);
  const normalizedTarget = path.resolve(clonePath);
  const check = verifyNoSymlinkFromBase(clonesReal, normalizedTarget);
  if (check.allExist) {
    return { target: normalizedTarget, exists: true };
  }
  // クローン直下の作成先は clones/<name> 等。親まで一段ずつ作る
  const parentDir = path.dirname(normalizedTarget);
  if (parentDir !== clonesReal) {
    ensureDirUnderBase(clonesReal, parentDir, 0o755);
  }
  return { target: normalizedTarget, exists: false };
}

export function resolveNewClonePath(config: ValidatedLauncherConfig, clonePath: string): string {
  const plan = prepareNewClonePath(config, clonePath);
  if (plan.exists) {
    throw new LauncherOpError('precondition', '指定されたクローン先は既に存在します');
  }
  return plan.target;
}

// 段の名前の規則（Issue 51 の 2.1.1 の2）。. や .. や空、区切りを含めず、先頭は英数字
export const CLONE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface MaintainableClonePath {
  readonly cloneReal: string;
  // 段1 のフォルダー（clones/<段1>）
  readonly tier1Dir: string;
  readonly tier1Name: string;
  readonly tier2Name: string;
}

// 作り直し・破棄を許す場所を検査する（Issue 51 の 2.1.1）。
// clones/<段1>/<段2> のちょうど2段で、段の名前が規則に合い、clones/ から対象までが実ディレクトリ（リンクでない）であること。
// 満たさなければ path_not_allowed、無ければ not_found。クローンの形や Git の設定は状態の条件として呼出し元が扱う
export function resolveMaintainableClonePath(
  config: ValidatedLauncherConfig,
  clonePath: string,
): MaintainableClonePath {
  assertAbsoluteNoNul(clonePath, 'clone_path');
  // 正規化した形のままの指定だけを受ける（.. を字句で畳むと、リンクを含む経路で OS の解決と食い違うため）
  if (path.normalize(clonePath) !== clonePath || clonePath.endsWith('/')) {
    throw new LauncherOpError('path_not_allowed', 'clone_path は正規化した形で指定してください');
  }
  const rel = path.relative(config.clonesRoot, clonePath);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new LauncherOpError('path_not_allowed', 'clone_path は clones/ の内側である必要があります');
  }
  const segments = rel.split(path.sep);
  if (segments.length !== 2) {
    throw new LauncherOpError('path_not_allowed', 'clone_path は clones/<段1>/<段2> の2段である必要があります');
  }
  const [tier1Name, tier2Name] = segments as [string, string];
  if (!CLONE_SEGMENT_PATTERN.test(tier1Name) || !CLONE_SEGMENT_PATTERN.test(tier2Name)) {
    throw new LauncherOpError('path_not_allowed', 'clone_path の段の名前が規則に合いません');
  }

  const lstatEach = (target: string, label: string): ReturnType<typeof lstatSync> => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LauncherOpError('not_found', `${label}が存在しません`);
      }
      throw new LauncherOpError('path_not_allowed', `${label}の確認に失敗しました`);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', `${label}が実ディレクトリではありません`);
    }
    return st;
  };

  lstatEach(config.clonesRoot, 'クローン領域');
  const tier1Dir = path.join(config.clonesRoot, tier1Name);
  lstatEach(tier1Dir, 'クローンの段1');
  lstatEach(clonePath, 'クローン');

  let clonesReal: string;
  let cloneReal: string;
  try {
    clonesReal = realpathSync(config.clonesRoot);
    cloneReal = realpathSync(clonePath);
  } catch {
    throw new LauncherOpError('path_not_allowed', 'クローンの実パスを解決できません');
  }
  if (cloneReal !== path.join(clonesReal, tier1Name, tier2Name)) {
    throw new LauncherOpError('path_not_allowed', 'クローンの実パスが clones/ の2段と一致しません');
  }
  return { cloneReal, tier1Dir, tier1Name, tier2Name };
}

// クローンの .git が実ディレクトリであり、外部共有の仕組みがないことを確認する
export function verifyCloneGitStructure(cloneReal: string): string {
  const gitDir = path.join(cloneReal, '.git');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(gitDir);
  } catch {
    throw new LauncherOpError('path_not_allowed', 'クローンの .git が存在しません');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new LauncherOpError('path_not_allowed', 'クローンの .git は実ディレクトリである必要があります');
  }
  const objectsDir = path.join(gitDir, 'objects');
  let objectsSt: ReturnType<typeof lstatSync>;
  try {
    objectsSt = lstatSync(objectsDir);
  } catch {
    throw new LauncherOpError('path_not_allowed', 'クローンの .git/objects が存在しません');
  }
  if (objectsSt.isSymbolicLink() || !objectsSt.isDirectory()) {
    throw new LauncherOpError('path_not_allowed', 'クローンの .git/objects は実ディレクトリである必要があります');
  }
  for (const subDir of [path.join(objectsDir, 'info'), path.join(objectsDir, 'pack')]) {
    try {
      const subSt = lstatSync(subDir);
      if (subSt.isSymbolicLink() || !subSt.isDirectory()) {
        throw new LauncherOpError('path_not_allowed', '.git/objects 配下の要素は実ディレクトリである必要があります');
      }
    } catch (err) {
      if (err instanceof LauncherOpError) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new LauncherOpError('path_not_allowed', '.git/objects 構造の確認に失敗しました');
      }
    }
  }
  const forbiddenPaths = [
    path.join(gitDir, 'commondir'),
    path.join(gitDir, 'objects', 'info', 'alternates'),
    path.join(gitDir, 'objects', 'info', 'http-alternates'),
  ];
  for (const p of forbiddenPaths) {
    try {
      lstatSync(p);
      throw new LauncherOpError('path_not_allowed', '別の場所とオブジェクト等を共有する構成は許可されません');
    } catch (err) {
      if (err instanceof LauncherOpError) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new LauncherOpError('path_not_allowed', '.git 構造の確認に失敗しました');
      }
    }
  }
  return gitDir;
}

export function resolveExistingClonePath(config: ValidatedLauncherConfig, clonePath: string): string {
  assertAbsoluteNoNul(clonePath, 'clone_path');
  let clonesSt: ReturnType<typeof lstatSync>;
  try {
    clonesSt = lstatSync(config.clonesRoot);
  } catch {
    throw new LauncherOpError('not_found', 'クローン領域が存在しません');
  }
  if (clonesSt.isSymbolicLink() || !clonesSt.isDirectory()) {
    throw new LauncherOpError('path_not_allowed', 'クローン領域が不正です');
  }
  const clonesReal = realpathSync(config.clonesRoot);
  const normalized = path.resolve(clonePath);
  if (!isStrictlyInside(clonesReal, normalized)) {
    throw new LauncherOpError('path_not_allowed', 'clone_path は clones/ の内側である必要があります');
  }
  // 存在確認（無ければ not_found、リンクなら path_not_allowed）
  const rel = path.relative(clonesReal, normalized);
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = clonesReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === undefined) {
      continue;
    }
    cur = path.join(cur, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LauncherOpError('not_found', '指定されたクローンが存在しません');
      }
      throw new LauncherOpError('path_not_allowed', 'クローンの確認に失敗しました');
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new LauncherOpError('path_not_allowed', 'クローン経路にリンクまたは非ディレクトリがあります');
    }
  }
  const cloneReal = realpathSync(cur);
  if (!isStrictlyInside(clonesReal, cloneReal)) {
    throw new LauncherOpError('path_not_allowed', 'クローンの実パスが領域外です');
  }
  verifyCloneGitStructure(cloneReal);
  return cloneReal;
}

// 通常ファイルをリンクをたどらず読み取る
export function readFileNoFollow(filePath: string): Buffer {
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new LauncherOpError('not_found', '対象ファイルが見つかりません');
    }
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new LauncherOpError('path_not_allowed', 'シンボリックリンクは読み取れません');
    }
    throw new LauncherOpError('path_not_allowed', 'ファイルを開けません');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new LauncherOpError('path_not_allowed', '通常ファイル以外は読み取れません');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeFileExclusiveNoFollow(filePath: string, data: Buffer, mode: number): void {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      mode,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new LauncherOpError('precondition', '対象ファイルが既に存在します');
    }
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw new LauncherOpError('path_not_allowed', 'リンクを含む場所へは書き込めません');
    }
    throw new LauncherOpError('internal', 'ファイルの排他作成に失敗しました');
  }
  try {
    // umask の影響を受けないよう指定モードを明示する
    fchmodSync(fd, mode);
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

export function atomicReplaceFileNoFollow(filePath: string, data: Buffer, mode: number): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpName = `.tmp-${base}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const tmpPath = path.join(dir, tmpName);
  writeFileExclusiveNoFollow(tmpPath, data, mode);
  try {
    renameSync(tmpPath, filePath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // クリーンアップ失敗は無視
    }
    throw new LauncherOpError('internal', 'ファイルの置換に失敗しました');
  }
}
