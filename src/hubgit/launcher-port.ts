import { spawn } from 'node:child_process';
import path from 'node:path';
import type { KillProcessGroupResult, LaunchCliRequest } from '../contracts/launcher.ts';
import {
  LauncherErr,
  type LauncherError,
  LauncherOk,
  type LauncherOperationName,
  LauncherRequest,
  LauncherResultSchema,
  type LaunchFrame,
  LaunchFrame as LaunchFrameSchemaRef,
} from '../contracts/launcher.ts';
import {
  LAUNCHER_TIMEOUT_MESSAGE,
  type LaunchCliPortResult,
  type LauncherPort,
  type LauncherResult,
  type LaunchStopOutcome,
  markLauncherCommunicationFailure,
} from '../contracts/ports.ts';

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_KILL_GRACE_MS = 2000;

function isExpectedExitCode(errorCode: LauncherError['code'], exitCode: number | null): boolean {
  if (errorCode === 'invalid_input') {
    return exitCode === 2;
  }
  if (errorCode === 'internal') {
    return exitCode === 3;
  }
  return exitCode === 1;
}

function internalError<R>(message: string): LauncherResult<R> {
  return {
    ok: false,
    error: markLauncherCommunicationFailure({ code: 'internal', message }),
  };
}

const PRE_START_ERROR_CODES = new Set<LauncherError['code']>([
  'invalid_input',
  'path_not_allowed',
  'not_found',
  'precondition',
  'git_failed',
]);

function classifyKillResult(res: LauncherResult<KillProcessGroupResult>): LaunchStopOutcome {
  if (!res.ok) {
    return { status: 'unknown', reason: `kill_port_${res.error.code}` };
  }
  if (res.result.status === 'mismatch') {
    return { status: 'unknown', reason: 'kill_pgid_mismatch' };
  }
  if ((res.result.status === 'killed' || res.result.status === 'already_gone') && res.result.remaining === 0) {
    return { status: 'stopped' };
  }
  if (res.result.status === 'killed' && res.result.remaining > 0) {
    return { status: 'remaining', remaining_count: res.result.remaining };
  }
  return { status: 'unknown', reason: 'kill_unexpected_result' };
}

export function createLauncherPort(options: { executable: string; fixedArgs: readonly string[] }): LauncherPort {
  if (
    typeof options.executable !== 'string' ||
    options.executable.length === 0 ||
    !path.isAbsolute(options.executable) ||
    options.executable.includes('\0')
  ) {
    throw new TypeError('executable は NUL を含まない絶対パスで指定してください');
  }
  if (!Array.isArray(options.fixedArgs)) {
    throw new TypeError('fixedArgs は配列で指定してください');
  }
  for (const arg of options.fixedArgs) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new TypeError('fixedArgs の要素に不正な文字列が含まれています');
    }
  }

  const executable = options.executable;
  const fixedArgs = [...options.fixedArgs];
  // まだ戻っていない launch-cli の子と、その中で始めたグループ終了の要求の子（閉鎖のときに releaseOutstanding で切り離す）
  const outstandingLaunches = new Set<ReturnType<typeof spawn>>();
  let released = false;
  const releaseChild = (child: ReturnType<typeof spawn>) => {
    child.unref();
    for (const stream of [child.stdin, child.stdout]) {
      const s = stream as unknown as { unref?: () => void } | null;
      s?.unref?.();
    }
  };

  async function invokeStandard<Op extends Exclude<LauncherOperationName, 'launch-cli'>, R>(
    op: Op,
    req: unknown,
    maxResponseBytes: number,
    trackForRelease = false,
    timeoutMs?: number,
  ): Promise<LauncherResult<R>> {
    const parsedReq = LauncherRequest[op].safeParse(req);
    if (!parsedReq.success) {
      return {
        ok: false,
        error: { code: 'invalid_input', message: '要求データの形式が仕様と一致しません' },
      };
    }

    const inputJson = JSON.stringify(parsedReq.data);

    return new Promise((resolve) => {
      const child = spawn(executable, [...fixedArgs, op], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      if (trackForRelease) {
        outstandingLaunches.add(child);
        child.on('close', () => {
          outstandingLaunches.delete(child);
        });
        if (released) {
          releaseChild(child);
        }
      }

      const stdoutChunks: Buffer[] = [];
      let totalBytes = 0;
      let overflow = false;
      let settled = false;

      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (res: LauncherResult<R>) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
        resolve(res);
      };
      child.on('close', () => {
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
      });

      child.on('error', () => {
        finish(internalError('起動係の実行に失敗しました'));
      });

      // 応答の時間の上限（省略時は今までどおり上限なし）。過ぎたら子を終わらせ、時間切れとする
      if (timeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
          if (settled) {
            return;
          }
          try {
            child.kill('SIGTERM');
          } catch {
            // 無視
          }
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // 無視
            }
          }, TIMEOUT_KILL_GRACE_MS);
          killTimer.unref();
          child.stdout?.destroy();
          finish(internalError(LAUNCHER_TIMEOUT_MESSAGE));
        }, timeoutMs);
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (overflow) {
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > maxResponseBytes) {
          overflow = true;
          child.stdout?.destroy();
          child.stdin?.destroy();
          try {
            child.kill('SIGKILL');
          } catch {
            // 無視
          }
          finish(internalError('起動係の応答サイズが上限を超えました'));
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.on('close', (code) => {
        if (overflow) {
          finish(internalError('起動係の応答サイズが上限を超えました'));
          return;
        }
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdoutChunks)).trim();
        } catch {
          finish(internalError('起動係の応答を UTF-8 として復号できませんでした'));
          return;
        }
        if (text.length === 0) {
          finish(internalError('起動係の応答が空です'));
          return;
        }
        let jsonVal: unknown;
        try {
          jsonVal = JSON.parse(text);
        } catch {
          finish(internalError('起動係の応答 JSON が壊れています'));
          return;
        }

        if (code === 0) {
          const okParsed = LauncherOk(LauncherResultSchema[op]).safeParse(jsonVal);
          if (!okParsed.success) {
            finish(internalError('起動係の成功応答が仕様と一致しません'));
            return;
          }
          finish({ ok: true, result: okParsed.data.result as R });
          return;
        }

        const errParsed = LauncherErr.safeParse(jsonVal);
        if (!errParsed.success) {
          finish(internalError('起動係の失敗応答が仕様と一致しません'));
          return;
        }
        if (!isExpectedExitCode(errParsed.data.error.code, code)) {
          finish(internalError('起動係の終了コードとエラー区分が一致しません'));
          return;
        }
        finish({ ok: false, error: errParsed.data.error });
      });

      if (child.stdin) {
        child.stdin.on('error', () => {
          // 早期終了時の EPIPE 等は close 側で処理する
        });
        child.stdin.end(inputJson, 'utf8');
      }
    });
  }

  return {
    createClone: (req) => invokeStandard('create-clone', req, DEFAULT_MAX_RESPONSE_BYTES),
    writeFile: (req) => invokeStandard('write-file', req, DEFAULT_MAX_RESPONSE_BYTES),
    cloneStatus: (req) => invokeStandard('clone-status', req, DEFAULT_MAX_RESPONSE_BYTES),
    makeDeliveryCommit: (req) => invokeStandard('make-delivery-commit', req, DEFAULT_MAX_RESPONSE_BYTES),
    runChecks: (req) => {
      const cmdCount = Array.isArray(req?.commands) ? req.commands.length : 1;
      const limit = Math.max(DEFAULT_MAX_RESPONSE_BYTES, cmdCount * 1536 * 1024 + 512 * 1024);
      return invokeStandard('run-checks', req, limit);
    },
    killProcessGroup: (req) => invokeStandard('kill-process-group', req, DEFAULT_MAX_RESPONSE_BYTES),
    verifyInstructions: (req) => invokeStandard('verify-instructions', req, DEFAULT_MAX_RESPONSE_BYTES),
    verifyAccess: (req) => invokeStandard('verify-access', req, DEFAULT_MAX_RESPONSE_BYTES),
    rebuildClone: (req, options) =>
      invokeStandard('rebuild-clone', req, DEFAULT_MAX_RESPONSE_BYTES, false, options?.timeoutMs),
    destroyClone: (req, options) =>
      invokeStandard('destroy-clone', req, DEFAULT_MAX_RESPONSE_BYTES, false, options?.timeoutMs),
    list: (req, options) => invokeStandard('list', req, DEFAULT_MAX_RESPONSE_BYTES, false, options?.timeoutMs),
    cliStatus: (req, options) =>
      invokeStandard('cli-status', req, DEFAULT_MAX_RESPONSE_BYTES, false, options?.timeoutMs),

    releaseOutstanding() {
      released = true;
      for (const child of outstandingLaunches) {
        releaseChild(child);
      }
    },

    async launchCli(req: LaunchCliRequest, onFrame: (f: LaunchFrame) => void): Promise<LaunchCliPortResult> {
      const parsedReq = LauncherRequest['launch-cli'].safeParse(req);
      if (!parsedReq.success) {
        return {
          ok: false,
          error: { code: 'invalid_input', message: '要求データの形式が仕様と一致しません' },
          stop_outcome: { status: 'not_started' },
        };
      }

      const inputJson = JSON.stringify(parsedReq.data);

      return new Promise((resolve) => {
        const child = spawn(executable, [...fixedArgs, 'launch-cli'], {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        });
        outstandingLaunches.add(child);
        child.on('close', () => {
          outstandingLaunches.delete(child);
        });
        if (released) {
          releaseChild(child);
        }

        let lineBuffer = Buffer.alloc(0);
        let state: 'init' | 'started' | 'ended' | 'errored' = 'init';
        let exitFrame: Extract<LaunchFrame, { type: 'exit' }> | null = null;
        let errorFrame: Extract<LaunchFrame, { type: 'error' }> | null = null;
        let protocolError: string | null = null;
        let protocolReason = 'protocol_error';
        let settled = false;

        let startedGroup: { readonly pgid: number; readonly pg_started_at: string } | null = null;
        let aborting = false;

        const abortWithInternal = (message: string, reasonCode: string) => {
          if (protocolError === null) {
            protocolError = message;
            protocolReason = reasonCode;
          }
          if (aborting) {
            return;
          }
          aborting = true;
          const finish = (stopOutcome: LaunchStopOutcome) => {
            child.stdout?.destroy();
            child.stdin?.destroy();
            try {
              child.kill('SIGKILL');
            } catch {
              // 無視
            }
            if (!settled) {
              settled = true;
              resolve({
                ok: false,
                error: { code: 'internal', message: protocolError ?? message },
                stop_outcome: stopOutcome,
              });
            }
          };
          // CLI は別の detached グループで動くため、起動係を止める前に、受け取った PGID・開始時刻で終了を要求して完了を待つ
          const target = startedGroup;
          if (target === null) {
            finish({ status: 'unknown', reason: protocolReason });
            return;
          }
          invokeStandard<'kill-process-group', KillProcessGroupResult>(
            'kill-process-group',
            target,
            DEFAULT_MAX_RESPONSE_BYTES,
            true,
          )
            .then((killRes) => classifyKillResult(killRes))
            .catch((): LaunchStopOutcome => ({ status: 'unknown', reason: 'kill_port_exception' }))
            .then((stopOutcome) => finish(stopOutcome));
        };

        const processLine = (lineBuf: Buffer) => {
          if (protocolError !== null) {
            return;
          }
          let lineText: string;
          try {
            lineText = new TextDecoder('utf-8', { fatal: true }).decode(lineBuf).trim();
          } catch {
            abortWithInternal('起動係の NDJSON 行を UTF-8 復号できませんでした', 'invalid_utf8');
            return;
          }
          if (lineText.length === 0) {
            return;
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(lineText);
          } catch {
            abortWithInternal('起動係の NDJSON 行が壊れています', 'invalid_json');
            return;
          }

          // LaunchFrame を動的 import せず契約スキーマで検証するため、ここで同期 import 済みを使う
          const frameParsed = LaunchFrameSchemaRef.safeParse(parsedJson);
          if (!frameParsed.success) {
            abortWithInternal('起動係の NDJSON フレーム形式が不正です', 'invalid_frame');
            return;
          }
          const frame = frameParsed.data;

          if (frame.type === 'started') {
            if (state !== 'init') {
              abortWithInternal('started フレームの順序が不正です', 'invalid_frame_order');
              return;
            }
            state = 'started';
            startedGroup = { pgid: frame.pgid, pg_started_at: frame.pg_started_at };
          } else if (frame.type === 'stdout' || frame.type === 'stderr') {
            if (state !== 'started') {
              abortWithInternal('出力フレームが started の前または終了後に届きました', 'invalid_frame_order');
              return;
            }
          } else if (frame.type === 'exit') {
            if (state !== 'started') {
              abortWithInternal('exit フレームの順序が不正です', 'invalid_frame_order');
              return;
            }
            state = 'ended';
            exitFrame = frame;
          } else if (frame.type === 'error') {
            if (state !== 'init') {
              abortWithInternal('error フレームの順序が不正です', 'invalid_frame_order');
              return;
            }
            state = 'errored';
            errorFrame = frame;
          }

          try {
            onFrame(frame);
          } catch {
            abortWithInternal('フレーム処理コールバックで例外が発生しました', 'callback_exception');
          }
        };

        child.on('error', () => {
          if (settled || aborting) return;
          // 起動係の生成自体に失敗した（プロセスが作られていない）。担当は生成されていないので not_started（設計 2.3）
          if (child.pid === undefined) {
            settled = true;
            child.stdout?.destroy();
            child.stdin?.destroy();
            resolve({
              ok: false,
              error: { code: 'internal', message: '起動係の実行に失敗しました' },
              stop_outcome: { status: 'not_started' },
            });
            return;
          }
          abortWithInternal('起動係の実行に失敗しました', 'spawn_error');
        });

        child.stdout?.on('data', (chunk: Buffer) => {
          if (protocolError !== null) {
            return;
          }
          lineBuffer = Buffer.concat([lineBuffer, chunk]);
          while (true) {
            const nlIdx = lineBuffer.indexOf(0x0a);
            if (nlIdx === -1) {
              if (lineBuffer.length > MAX_LINE_BYTES) {
                abortWithInternal('起動係の NDJSON 行長が上限を超えました', 'line_too_long');
              }
              break;
            }
            if (nlIdx > MAX_LINE_BYTES) {
              abortWithInternal('起動係の NDJSON 行長が上限を超えました', 'line_too_long');
              break;
            }
            const line = lineBuffer.subarray(0, nlIdx);
            lineBuffer = lineBuffer.subarray(nlIdx + 1);
            processLine(line);
            if (protocolError !== null) {
              break;
            }
          }
        });

        child.on('close', (code) => {
          if (settled || aborting) {
            return;
          }

          if (protocolError === null && lineBuffer.length > 0) {
            processLine(lineBuffer);
          }
          if (aborting) {
            return;
          }
          if (protocolError !== null) {
            settled = true;
            resolve({
              ok: false,
              error: { code: 'internal', message: protocolError },
              stop_outcome: { status: 'unknown', reason: protocolReason },
            });
            return;
          }
          if (state === 'ended' && exitFrame !== null && code === 0) {
            settled = true;
            resolve({ ok: true, result: { exit: exitFrame } });
            return;
          }
          if (state === 'errored' && errorFrame !== null && isExpectedExitCode(errorFrame.error.code, code)) {
            settled = true;
            const stopOutcome: LaunchStopOutcome = PRE_START_ERROR_CODES.has(errorFrame.error.code)
              ? { status: 'not_started' }
              : { status: 'unknown', reason: `error_frame_${errorFrame.error.code}` };
            resolve({ ok: false, error: errorFrame.error, stop_outcome: stopOutcome });
            return;
          }
          // started 後に終端フレームなしで閉じた場合など、受信済みの PGID・開始時刻があればグループ終了を依頼してから internal を返す
          abortWithInternal('起動係が正しい終端フレームを返さずに終了しました', 'invalid_termination');
        });

        if (child.stdin) {
          child.stdin.on('error', () => {
            // close で処理する
          });
          child.stdin.end(inputJson, 'utf8');
        }
      });
    },
  };
}
