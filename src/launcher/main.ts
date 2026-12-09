import { fileURLToPath } from 'node:url';
import type { LaunchCliRequest, LaunchFrame } from '../contracts/launcher.ts';
import {
  createLauncherDeps,
  decodeStrictUtf8Stdin,
  dispatchLaunchCliOperation,
  dispatchStandardOperation,
  exitCodeForError,
  LauncherOpError,
  loadLauncherConfig,
  MAX_LAUNCHER_STDIN_BYTES,
  parseLauncherJsonInput,
  parseOperationName,
} from './index.ts';

function writeStdoutLine(line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      process.stdout.off('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      if (settled) {
        return;
      }
      settled = true;
      process.stdout.off('error', onError);
      resolve();
    };
    process.stdout.once('error', onError);
    const ok = process.stdout.write(`${line}\n`, 'utf8', (err) => {
      if (settled) {
        return;
      }
      if (err) {
        settled = true;
        process.stdout.off('drain', onDrain);
        process.stdout.off('error', onError);
        reject(err);
      } else if (ok) {
        settled = true;
        process.stdout.off('error', onError);
        resolve();
      }
    });
    if (!ok && !settled) {
      process.stdout.once('drain', onDrain);
    }
  });
}

async function readStdinLimited(maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finishError = (err: LauncherOpError) => {
      if (settled) {
        return;
      }
      settled = true;
      process.stdin.destroy();
      reject(err);
    };

    process.stdin.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        finishError(new LauncherOpError('invalid_input', '入力サイズが上限（1 MiB）を超えています'));
        return;
      }
      chunks.push(buf);
    });

    process.stdin.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    process.stdin.on('error', () => {
      finishError(new LauncherOpError('internal', '標準入力の読取りに失敗しました'));
    });
  });
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length !== 3 || argv[0] !== '--config' || !argv[1] || !argv[2]) {
    const errOut = {
      ok: false,
      error: { code: 'invalid_input', message: '引数は --config <設定パス> <操作名> の順で指定してください' },
    };
    await writeStdoutLine(JSON.stringify(errOut));
    return 2;
  }

  const configPath = argv[1];
  const rawOp = argv[2];

  let op: ReturnType<typeof parseOperationName>;
  try {
    op = parseOperationName(rawOp);
  } catch (err) {
    const opErr = err instanceof LauncherOpError ? err : new LauncherOpError('invalid_input', '未知の操作名です');
    await writeStdoutLine(JSON.stringify({ ok: false, error: { code: opErr.code, message: opErr.message } }));
    return exitCodeForError(opErr.code);
  }

  try {
    const config = loadLauncherConfig(configPath);
    const stdinBuf = await readStdinLimited(MAX_LAUNCHER_STDIN_BYTES);
    const text = decodeStrictUtf8Stdin(stdinBuf);
    const req = parseLauncherJsonInput(op, text);
    const deps = createLauncherDeps({ config });

    if (op === 'launch-cli') {
      let writeQueue = Promise.resolve();
      let writeFailed = false;
      let sentErrorCode: LauncherOpError['code'] | null = null;
      let activeGroup: { readonly pgid: number; readonly pg_started_at: string } | null = null;
      let killAttemptPromise: Promise<void> | null = null;

      const tryKillActiveGroup = () => {
        if (activeGroup !== null && killAttemptPromise === null) {
          const target = activeGroup;
          killAttemptPromise = dispatchStandardOperation(deps, 'kill-process-group', target)
            .then(() => undefined)
            .catch(() => undefined);
        }
      };

      const onStdoutError = () => {
        writeFailed = true;
        tryKillActiveGroup();
      };
      process.stdout.on('error', onStdoutError);

      // 未送信のフレームの量を数え、上限を超えたら子の出力の読取りを止める
      const HIGH_WATER_BYTES = 4 * 1024 * 1024;
      const LOW_WATER_BYTES = 1024 * 1024;
      let pendingBytes = 0;
      let relievedCallbacks: (() => void)[] = [];
      const flow = {
        isCongested: () => pendingBytes > HIGH_WATER_BYTES,
        onRelieved: (cb: () => void) => {
          relievedCallbacks.push(cb);
        },
      };
      const releaseIfDrained = () => {
        if (pendingBytes <= LOW_WATER_BYTES && relievedCallbacks.length > 0) {
          const cbs = relievedCallbacks;
          relievedCallbacks = [];
          for (const cb of cbs) {
            cb();
          }
        }
      };

      const enqueueFrame = (frame: LaunchFrame) => {
        if (frame.type === 'started') {
          activeGroup = { pgid: frame.pgid, pg_started_at: frame.pg_started_at };
        } else if (frame.type === 'exit' || frame.type === 'error') {
          activeGroup = null;
        }
        if (frame.type === 'error') {
          sentErrorCode = frame.error.code;
        }
        const line = JSON.stringify(frame);
        const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
        pendingBytes += lineBytes;
        writeQueue = writeQueue.then(async () => {
          try {
            if (writeFailed) {
              return;
            }
            await writeStdoutLine(line);
          } catch {
            writeFailed = true;
            tryKillActiveGroup();
          } finally {
            pendingBytes -= lineBytes;
            // 書込みに失敗した後も読取りを止めたままにしない（子の終了を待てるように）
            releaseIfDrained();
          }
        });
      };

      try {
        const completed = await dispatchLaunchCliOperation(deps, req as LaunchCliRequest, enqueueFrame, flow);
        await writeQueue;
        if (writeFailed) {
          tryKillActiveGroup();
          if (killAttemptPromise !== null) {
            await killAttemptPromise;
          }
          process.stderr.write('標準出力への書込みに失敗しました\n');
          return 3;
        }
        if (!completed) {
          return sentErrorCode !== null ? exitCodeForError(sentErrorCode) : 3;
        }
        return 0;
      } finally {
        process.stdout.off('error', onStdoutError);
      }
    }

    const result = await dispatchStandardOperation(deps, op, req);
    await writeStdoutLine(JSON.stringify({ ok: true, result }));
    return 0;
  } catch (err) {
    const opErr =
      err instanceof LauncherOpError
        ? err
        : new LauncherOpError('internal', '起動係の内部処理で予期しないエラーが発生しました');

    if (op === 'launch-cli') {
      const frame: LaunchFrame = {
        type: 'error',
        error: { code: opErr.code, message: opErr.message },
      };
      await writeStdoutLine(JSON.stringify(frame)).catch(() => undefined);
    } else {
      await writeStdoutLine(JSON.stringify({ ok: false, error: { code: opErr.code, message: opErr.message } })).catch(
        () => undefined,
      );
    }
    return exitCodeForError(opErr.code);
  }
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.stderr.write('起動係で回復不能なエラーが発生しました\n');
      process.exitCode = 3;
    });
}
