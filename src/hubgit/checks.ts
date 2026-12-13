import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { type Commit, WorkNo } from '../contracts/common.ts';
import {
  type CheckCommandResult,
  type RunChecksRequest,
  RunChecksRequest as RunChecksRequestSchema,
} from '../contracts/launcher.ts';
import type { LauncherPort } from '../contracts/ports.ts';

const MAX_LOG_BYTES = 1024 * 1024;
const STRICT_B64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(b64: string): Buffer {
  if (!STRICT_B64_PATTERN.test(b64)) {
    throw new Error('検査出力の base64 形式が不正です');
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > MAX_LOG_BYTES) {
    throw new Error('検査出力のサイズが上限（1 MiB）を超えています');
  }
  return buf;
}

function ensurePrivateDirChain(baseReal: string, segments: readonly string[]): string {
  let cur = baseReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('ログディレクトリの確認に失敗しました');
      }
    }
    if (st === null) {
      try {
        mkdirSync(cur, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new Error('ログディレクトリの作成に失敗しました');
        }
      }
      st = lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('ログ経路にリンクまたは非ディレクトリが存在します');
    }
  }
  const real = realpathSync(cur);
  const rel = path.relative(baseReal, real);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('ログディレクトリの実パスが領域外です');
  }
  return real;
}

function writePrivateLogFile(targetPath: string, data: Buffer): void {
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('既存のログ先が通常ファイルではありません');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err instanceof Error ? err : new Error('ログ先の確認に失敗しました');
    }
  }

  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(
    dir,
    `.tmp-${base}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
  );
  let fd: number;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    throw new Error('検査ログの一時ファイル作成に失敗しました');
  }
  try {
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
  } finally {
    closeSync(fd);
  }

  try {
    renameSync(tmpPath, targetPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 無視
    }
    throw new Error('検査ログの保存に失敗しました');
  }
}

// run-checks の呼出しの後に、検査プロセスの終了を確認できなかった失敗（呼出しの例外、internal の応答）。
// 呼出しの前の検証エラーや、生成前と確認できる起動係の拒否は、この型にしない（設計 2.7 の 5）
export class ChecksEndUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChecksEndUnconfirmedError';
  }
}

export async function runChecksAndSaveLogs(options: {
  launcher: LauncherPort;
  logRoot: string;
  work_no: WorkNo;
  os_user: string;
  request: RunChecksRequest;
}): Promise<{
  run_id: number;
  target_commit: Commit;
  os_user: string;
  checkout_path: string;
  all_required_ok: boolean;
  items: (Omit<CheckCommandResult, 'output_b64'> & { idx: number; log_path: string })[];
}> {
  if (!WorkNo.safeParse(options.work_no).success) {
    throw new Error('作業番号の形式が不正です');
  }
  if (typeof options.os_user !== 'string' || options.os_user.length === 0 || options.os_user.includes('\0')) {
    throw new Error('os_user が不正です');
  }
  if (typeof options.logRoot !== 'string' || !path.isAbsolute(options.logRoot) || options.logRoot.includes('\0')) {
    throw new Error('logRoot は絶対パスで指定してください');
  }
  let logRootReal: string;
  try {
    const st = statSync(options.logRoot);
    if (!st.isDirectory()) {
      throw new Error('logRoot がディレクトリではありません');
    }
    logRootReal = realpathSync(options.logRoot);
  } catch (err) {
    if (err instanceof Error && err.message === 'logRoot がディレクトリではありません') {
      throw err;
    }
    throw new Error('logRoot が存在しません');
  }

  const parsedReq = RunChecksRequestSchema.safeParse(options.request);
  if (!parsedReq.success) {
    throw new Error('検査要求の形式が不正です');
  }
  const req = parsedReq.data;

  let res: Awaited<ReturnType<LauncherPort['runChecks']>>;
  try {
    res = await options.launcher.runChecks(req);
  } catch {
    throw new ChecksEndUnconfirmedError('run-checks の呼出しが例外で終わりました');
  }
  if (!res.ok) {
    // internal は検査の開始後にも返るので、終了を確認できない扱いにする。ほかの拒否は開始前の失敗
    if (res.error.code === 'internal') {
      throw new ChecksEndUnconfirmedError(`検査の実行に失敗しました: ${res.error.code}`);
    }
    throw new Error(`検査の実行に失敗しました: ${res.error.code}`);
  }

  if (res.result.items.length !== req.commands.length) {
    // 成功応答の不整合：検査の結果を信頼できず、終了を確認できない扱いにする（設計 2.7 の 5）
    throw new ChecksEndUnconfirmedError('検査結果の項目数が要求と一致しません');
  }

  const decodedOutputs: Buffer[] = [];
  for (let i = 0; i < req.commands.length; i += 1) {
    const expected = req.commands[i];
    const actual = res.result.items[i];
    if (
      expected === undefined ||
      actual === undefined ||
      actual.name !== expected.name ||
      actual.required !== expected.required
    ) {
      throw new ChecksEndUnconfirmedError('検査結果の項目順序または属性が要求と一致しません');
    }
    try {
      decodedOutputs.push(decodeStrictBase64(actual.output_b64));
    } catch {
      throw new ChecksEndUnconfirmedError('検査結果の出力を復号できません');
    }
  }

  const targetDir = ensurePrivateDirChain(logRootReal, ['logs', 'checks', options.work_no]);

  const savedItems: (Omit<CheckCommandResult, 'output_b64'> & { idx: number; log_path: string })[] = [];
  for (let idx = 0; idx < res.result.items.length; idx += 1) {
    const item = res.result.items[idx];
    const buf = decodedOutputs[idx];
    if (item === undefined || buf === undefined) {
      throw new Error('検査結果の整合確認に失敗しました');
    }
    const relLogPath = path.posix.join('logs', 'checks', options.work_no, `${req.run_id}-${idx}.log`);
    const absLogPath = path.join(targetDir, `${req.run_id}-${idx}.log`);
    writePrivateLogFile(absLogPath, buf);
    const { output_b64: _ignored, ...rest } = item;
    savedItems.push({
      ...rest,
      idx,
      log_path: relLogPath,
    });
  }

  const allRequiredOk = savedItems.every((item) => !item.required || item.ok);

  return {
    run_id: req.run_id,
    target_commit: req.target_commit,
    os_user: options.os_user,
    checkout_path: res.result.checkout_path,
    all_required_ok: allRequiredOk,
    items: savedItems,
  };
}
