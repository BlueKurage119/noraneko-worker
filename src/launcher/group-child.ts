import { spawn } from 'node:child_process';

export interface GroupChildLaunchMessage {
  readonly type: 'launch';
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
}

export type GroupChildEvent =
  | { readonly type: 'cli_started' }
  | { readonly type: 'cli_spawn_error'; readonly message: string }
  | { readonly type: 'cli_exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null };

function sendEvent(ev: GroupChildEvent): void {
  if (typeof process.send === 'function') {
    process.send(ev);
  }
}

// 負の PGID への SIGTERM でリーダーが消えないようにし、識別用に残す（設計書 3.5）
process.on('SIGTERM', () => {
  // SIGUSR2 による退場指示まで待機する
});

process.on('SIGUSR2', () => {
  process.exit(0);
});

let launched = false;

process.on('message', (raw: unknown) => {
  if (launched || typeof raw !== 'object' || raw === null) {
    return;
  }
  const msg = raw as Partial<GroupChildLaunchMessage>;
  if (
    msg.type !== 'launch' ||
    typeof msg.executable !== 'string' ||
    !Array.isArray(msg.args) ||
    typeof msg.cwd !== 'string' ||
    typeof msg.env !== 'object' ||
    msg.env === null
  ) {
    return;
  }
  launched = true;

  const child = spawn(msg.executable, msg.args as string[], {
    cwd: msg.cwd,
    env: msg.env as Record<string, string>,
    stdio: ['ignore', 1, 2],
    detached: false,
    windowsHide: true,
  });

  let spawned = false;
  child.on('spawn', () => {
    spawned = true;
    sendEvent({ type: 'cli_started' });
  });

  child.on('error', (err) => {
    if (!spawned) {
      sendEvent({ type: 'cli_spawn_error', message: err.message });
    }
  });

  child.on('exit', (code, signal) => {
    sendEvent({ type: 'cli_exit', code, signal });
  });
});
