import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  type Stats,
  writeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HubConfig } from '../contracts/common.ts';
import type { HubGitPort, LauncherPort, StampService } from '../contracts/ports.ts';
import { generateTokenPair, hashToken, type RandomBytesFn } from './auth.ts';
import { createHub, type HubInstance, validateHubConfig } from './hub.ts';
import type { WorkerRuntime } from './jobs.ts';

export type StartUiFn = (params: {
  host: string;
  port: number;
  passphrase: string;
  stamps: StampService;
}) => Promise<() => Promise<void>>;

export interface StartMainOptions {
  launcher?: LauncherPort;
  git?: HubGitPort;
  workerRuntime?: WorkerRuntime;
  startUi?: StartUiFn;
  env?: NodeJS.ProcessEnv;
  rng?: RandomBytesFn;
  startPeriodicMergeCheck?: boolean;
  createHub?: typeof createHub;
}

export interface MainHandle {
  readonly hub: HubInstance;
  readonly mcpUrl: string;
  readonly mcpPort: number;
  readonly hubHomeDir: string;
  close(): Promise<void>;
}

export function resolveHubHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NORANEKO_HOME_DIR;
  if (override !== undefined && override.length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.noraneko');
}

function assertOwnedAndMode(st: Stats, targetPath: string, expectedMode: number, expectedKind: 'dir' | 'file'): void {
  if (st.isSymbolicLink()) {
    throw new Error(`シンボリックリンクは許可されていません: ${targetPath}`);
  }
  if (expectedKind === 'dir' && !st.isDirectory()) {
    throw new Error(`ディレクトリではありません: ${targetPath}`);
  }
  if (expectedKind === 'file' && !st.isFile()) {
    throw new Error(`通常ファイルではありません: ${targetPath}`);
  }
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && st.uid !== currentUid) {
    throw new Error(`所有者が現在のユーザーと一致しません: ${targetPath}`);
  }
  const actualMode = st.mode & 0o777;
  if (actualMode !== expectedMode) {
    throw new Error(
      `権限が不正です（期待=${expectedMode.toString(8)}, 実際=${actualMode.toString(8)}）: ${targetPath}`,
    );
  }
}

function lstatIfExists(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function ensureSecureDir(dirPath: string): void {
  const st = lstatIfExists(dirPath);
  if (st === null) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    chmodSync(dirPath, 0o700);
    return;
  }
  assertOwnedAndMode(st, dirPath, 0o700, 'dir');
}

export function readSecureFileStrict(filePath: string): string {
  const lst = lstatSync(filePath);
  assertOwnedAndMode(lst, filePath, 0o600, 'file');

  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fst = fstatSync(fd);
    assertOwnedAndMode(fst, filePath, 0o600, 'file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export function loadOrCreateSecretLine(filePath: string, rng: RandomBytesFn = randomBytes): string {
  const st = lstatIfExists(filePath);
  if (st !== null) {
    assertOwnedAndMode(st, filePath, 0o600, 'file');
    const raw = readSecureFileStrict(filePath);
    const trimmed = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    if (trimmed.length === 0 || trimmed.includes('\n') || trimmed.includes('\r')) {
      throw new Error(`秘密ファイルの形式が1行の有効な文字列ではありません: ${path.basename(filePath)}`);
    }
    return trimmed;
  }

  const { token } = generateTokenPair(rng);
  const fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, `${token}\n`, null, 'utf8');
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  return token;
}

function createUnavailableLauncher(): LauncherPort {
  const fail = async () => ({
    ok: false as const,
    error: { code: 'internal' as const, message: '起動係ポートがまだ接続されていません' },
  });
  return {
    createClone: fail,
    writeFile: fail,
    launchCli: fail,
    cloneStatus: fail,
    makeDeliveryCommit: fail,
    runChecks: fail,
    killProcessGroup: fail,
    verifyInstructions: fail,
  };
}

function createUnavailableGit(): HubGitPort {
  return {
    async fetchDelivery() {
      return { ok: false, reason: 'fetch_failed', message: 'Git ポートがまだ接続されていません' };
    },
    async advanceWorkBranch() {
      throw new Error('Git ポートがまだ接続されていません');
    },
    async isAncestor() {
      throw new Error('Git ポートがまだ接続されていません');
    },
    async branchHead() {
      throw new Error('Git ポートがまだ接続されていません');
    },
    async mergeEvidence() {
      throw new Error('Git ポートがまだ接続されていません');
    },
    async readFileAt() {
      throw new Error('Git ポートがまだ接続されていません');
    },
  };
}

function createDefaultWorkerRuntime(hubHomeDir: string): WorkerRuntime {
  return {
    home: path.join(hubHomeDir, 'worker-home'),
    pathEnv: process.env.PATH ?? '/usr/bin:/bin',
    clonesDir: path.join(hubHomeDir, 'clones'),
    buildArgs({ briefPath }) {
      return ['--brief', briefPath];
    },
  };
}

export async function startMain(options: StartMainOptions = {}): Promise<MainHandle> {
  const env = options.env ?? process.env;
  const rng = options.rng ?? randomBytes;
  const hubHomeDir = resolveHubHomeDir(env);
  const prevUmask = process.umask(0o077);

  try {
    ensureSecureDir(hubHomeDir);
    ensureSecureDir(path.join(hubHomeDir, 'logs'));
    ensureSecureDir(path.join(hubHomeDir, 'logs', 'checks'));

    const configPath = path.join(hubHomeDir, 'hub-config.json');
    if (lstatIfExists(configPath) === null) {
      throw new Error('hub-config.json が見つかりません');
    }
    const configRaw = JSON.parse(readSecureFileStrict(configPath)) as unknown;
    const parsedConfig = validateHubConfig(configRaw);

    // 設定内の相対 repo_path を設定ファイルのディレクトリ基準で解決する
    const resolvedConfig: HubConfig = {
      ...parsedConfig,
      projects: parsedConfig.projects.map((p) => ({
        ...p,
        repo_path: path.isAbsolute(p.repo_path) ? p.repo_path : path.resolve(hubHomeDir, p.repo_path),
      })),
    };

    const tokenPath = path.join(hubHomeDir, 'orchestrator-token');
    const passphrasePath = path.join(hubHomeDir, 'passphrase');
    const orchestratorToken = loadOrCreateSecretLine(tokenPath, rng);
    const passphrase = loadOrCreateSecretLine(passphrasePath, rng);
    const orchestratorTokenHash = hashToken(orchestratorToken);

    const dbPath = path.join(hubHomeDir, 'ledger.db');
    const dbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    for (const target of dbFiles) {
      const st = lstatIfExists(target);
      if (st !== null) {
        assertOwnedAndMode(st, target, 0o600, 'file');
      }
    }
    if (lstatIfExists(dbPath) === null) {
      const fd = openSync(dbPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
      chmodSync(dbPath, 0o600);
    }

    const hub = (options.createHub ?? createHub)({
      dbPath,
      config: resolvedConfig,
      orchestratorTokenHash,
      hubHomeDir,
      launcher: options.launcher ?? createUnavailableLauncher(),
      git: options.git ?? createUnavailableGit(),
      workerRuntime: options.workerRuntime ?? createDefaultWorkerRuntime(hubHomeDir),
      rng,
      startPeriodicMergeCheck: false,
    });

    let stopUi: (() => Promise<void>) | null = null;
    let closed = false;

    const closeAll = async () => {
      if (closed) return;
      closed = true;
      // 設計書 §8: 受付停止 → タイマー解除 → 画面・グループ終了・外部処理待ち・待受けと台帳の閉鎖
      hub.stopAccepting();
      hub.stopPeriodicTasks();
      let uiErr: unknown = null;
      if (stopUi !== null) {
        try {
          await stopUi();
        } catch (err) {
          uiErr = err;
        } finally {
          stopUi = null;
        }
      }
      try {
        await hub.close();
      } finally {
        process.umask(prevUmask);
      }
      if (uiErr !== null) {
        throw uiErr;
      }
    };

    try {
      // 付随ファイルの権限も 0600 に保つ
      for (const target of dbFiles) {
        const st = lstatIfExists(target);
        if (st !== null) {
          assertOwnedAndMode(st, target, 0o600, 'file');
        }
      }

      const httpServer = await hub.startHttp(resolvedConfig.mcp_port);

      if (options.startUi !== undefined) {
        stopUi = await options.startUi({
          host: '127.0.0.1',
          port: resolvedConfig.ui_port,
          passphrase,
          stamps: hub.stamps,
        });
      }

      if (options.startPeriodicMergeCheck ?? true) {
        hub.startPeriodicTasks();
      }

      return {
        hub,
        mcpUrl: httpServer.url,
        mcpPort: httpServer.port,
        hubHomeDir,
        close: closeAll,
      };
    } catch (err) {
      await closeAll().catch(() => undefined);
      throw err;
    }
  } catch (err) {
    process.umask(prevUmask);
    throw err;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(path.resolve(entry));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  let handle: MainHandle | null = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (handle !== null) {
        await handle.close();
      }
      process.exitCode = 0;
    } catch (err) {
      console.error('終了処理に失敗しました:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });

  startMain()
    .then((h) => {
      handle = h;
      if (shuttingDown) {
        void h.close().catch((err) => {
          console.error('終了処理に失敗しました:', err instanceof Error ? err.message : String(err));
          process.exitCode = 1;
        });
      }
    })
    .catch((err) => {
      console.error('ハブの起動に失敗しました:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
