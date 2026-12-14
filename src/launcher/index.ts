import {
  LauncherOperationName,
  LauncherRequest,
  LauncherResultSchema,
  type LaunchFrame,
} from '../contracts/launcher.ts';
import { currentUserEnvInfo, LauncherOpError, type UserEnvInfo, type ValidatedLauncherConfig } from './config.ts';
import { defaultGitRunner, type GitRunner } from './git.ts';
import {
  type LauncherDeps,
  opCliStatus,
  opCloneStatus,
  opCreateClone,
  opDestroyClone,
  opKillProcessGroup,
  opLaunchCli,
  opList,
  opMakeDeliveryCommit,
  opRebuildClone,
  opRunChecks,
  opVerifyAccess,
  opVerifyInstructions,
  opWriteFile,
} from './operations.ts';
import { createDefaultProcessControl, type ProcessControl } from './process-group.ts';

export const MAX_LAUNCHER_STDIN_BYTES = 1024 * 1024;

export {
  currentUserEnvInfo,
  exitCodeForError,
  LauncherOpError,
  loadLauncherConfig,
  type UserEnvInfo,
  type ValidatedLauncherConfig,
} from './config.ts';
export { defaultGitRunner, type GitRunner } from './git.ts';
export type { LauncherDeps } from './operations.ts';
export { createDefaultProcessControl, type ProcessControl } from './process-group.ts';

export function createLauncherDeps(options: {
  readonly config: ValidatedLauncherConfig;
  readonly userInfo?: UserEnvInfo;
  readonly gitRunner?: GitRunner;
  readonly processControl?: ProcessControl;
  readonly nodeExecutable?: string;
}): LauncherDeps {
  return {
    config: options.config,
    userInfo: options.userInfo ?? currentUserEnvInfo(),
    gitRunner: options.gitRunner ?? defaultGitRunner,
    processControl: options.processControl ?? createDefaultProcessControl(),
    nodeExecutable: options.nodeExecutable ?? process.execPath,
  };
}

export function parseOperationName(rawOp: string): LauncherOperationName {
  const parsed = LauncherOperationName.safeParse(rawOp);
  if (!parsed.success) {
    throw new LauncherOpError('invalid_input', '未知の操作名が指定されました');
  }
  return parsed.data;
}

export function decodeStrictUtf8Stdin(buf: Buffer): string {
  if (buf.length > MAX_LAUNCHER_STDIN_BYTES) {
    throw new LauncherOpError('invalid_input', '入力サイズが上限（1 MiB）を超えています');
  }
  if (buf.length === 0) {
    throw new LauncherOpError('invalid_input', '標準入力が空です');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new LauncherOpError('invalid_input', '標準入力の UTF-8 復号に失敗しました');
  }
}

export function parseLauncherJsonInput(op: LauncherOperationName, text: string): unknown {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LauncherOpError('invalid_input', '標準入力の JSON 解析に失敗しました');
  }
  const schema = LauncherRequest[op];
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new LauncherOpError('invalid_input', '要求データの形式が仕様と一致しません');
  }
  return parsed.data;
}

export async function dispatchStandardOperation(
  deps: LauncherDeps,
  op: Exclude<LauncherOperationName, 'launch-cli'>,
  validatedReq: unknown,
): Promise<unknown> {
  let result: unknown;
  switch (op) {
    case 'create-clone':
      result = await opCreateClone(deps, validatedReq as Parameters<typeof opCreateClone>[1]);
      break;
    case 'write-file':
      result = await opWriteFile(deps, validatedReq as Parameters<typeof opWriteFile>[1]);
      break;
    case 'clone-status':
      result = await opCloneStatus(deps, validatedReq as Parameters<typeof opCloneStatus>[1]);
      break;
    case 'make-delivery-commit':
      result = await opMakeDeliveryCommit(deps, validatedReq as Parameters<typeof opMakeDeliveryCommit>[1]);
      break;
    case 'run-checks':
      result = await opRunChecks(deps, validatedReq as Parameters<typeof opRunChecks>[1]);
      break;
    case 'kill-process-group':
      result = await opKillProcessGroup(deps, validatedReq as Parameters<typeof opKillProcessGroup>[1]);
      break;
    case 'verify-instructions':
      result = await opVerifyInstructions(deps, validatedReq as Parameters<typeof opVerifyInstructions>[1]);
      break;
    case 'verify-access':
      result = await opVerifyAccess(deps, validatedReq as Parameters<typeof opVerifyAccess>[1]);
      break;
    case 'rebuild-clone':
      result = await opRebuildClone(deps, validatedReq as Parameters<typeof opRebuildClone>[1]);
      break;
    case 'destroy-clone':
      result = await opDestroyClone(deps, validatedReq as Parameters<typeof opDestroyClone>[1]);
      break;
    case 'list':
      result = await opList(deps, validatedReq as Parameters<typeof opList>[1]);
      break;
    case 'cli-status':
      result = await opCliStatus(deps, validatedReq as Parameters<typeof opCliStatus>[1]);
      break;
  }
  return LauncherResultSchema[op].parse(result);
}

export async function dispatchLaunchCliOperation(
  deps: LauncherDeps,
  validatedReq: Parameters<typeof opLaunchCli>[1],
  onFrame: (frame: LaunchFrame) => void,
  flow?: Parameters<typeof opLaunchCli>[3],
): Promise<boolean> {
  return opLaunchCli(deps, validatedReq, onFrame, flow);
}
