import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { startMain } from '../../src/hub/index.ts';
import { startStampUi } from '../../src/ui/index.ts';
import {
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
  testUidDeps,
} from './fakes.ts';

// 止めるときに、つながったままの接続が残っていても、決まった時間内に終わること（Issue 16 の実機の通しで、
// ハブの終了が遅れて、2本目が「ハブの停止を確かめられませんでした」で止まった件）。

const LIMIT_MS = 5000;

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('空きポートの取得に失敗しました')));
        return;
      }
      const { port } = addr;
      srv.close((err?: Error) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}が ${ms}ms 以内に終わりませんでした`)), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}

// 要求を最後まで送らない接続（ヘッダーの途中で止める）
async function hangingSocket(port: number): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port }, () => {
      s.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\n{');
      resolve(s);
    });
    s.on('error', () => undefined);
    s.once('error', reject);
  });
}

describe('止めるときに、つながったままの接続を切ってから終わる', () => {
  it('ハブの終了（startMain の close）：wait_for_event の長い待ち、つながったままの SSE、要求の途中で止まった接続が、MCP と画面の両方にあっても、時間内に終わり、台帳が閉じる', async () => {
    const tmpHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-sdconn-')));
    const mcpPort = await allocateFreePort();
    const uiPort = await allocateFreePort();
    const git = new FakeHubGitPort();
    mkdirSync(tmpHome, { recursive: true, mode: 0o700 });
    chmodSync(tmpHome, 0o700);
    const configPath = path.join(tmpHome, 'hub-config.json');
    writeFileSync(configPath, JSON.stringify(makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort })), { mode: 0o600 });
    chmodSync(configPath, 0o600);
    const handle = await startMain({
      uidDeps: testUidDeps,
      env: { ...process.env, NORANEKO_HOME_DIR: tmpHome },
      launcher: new FakeLauncherPort(git),
      git,
      workerRuntime: createTestWorkerRuntime(tmpHome),
      startPeriodicMergeCheck: false,
    });
    const hung: Socket[] = [];
    let client: Client | null = null;
    try {
      const orchToken = readFileSync(path.join(tmpHome, 'orchestrator-token'), 'utf8').trim();
      const transport = new StreamableHTTPClientTransport(new URL(handle.mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${orchToken}` } },
      });
      client = new Client({ name: 'sdconn', version: '0.1.0' });
      await client.connect(transport);
      // 長い待ち（応答は終了で切られるので、結果は見ない）
      client
        .request({ method: 'tools/call', params: { name: 'wait_for_event', arguments: {} } }, CallToolResultSchema, {
          timeout: 120000,
        })
        .catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      hung.push(await hangingSocket(mcpPort), await hangingSocket(uiPort));
      await within(handle.close(), LIMIT_MS, 'ハブの close');
      // 台帳が閉じられ、-wal が残らない（最後の接続の close でチェックポイントされる）
      assert.equal(existsSync(path.join(tmpHome, 'ledger.db-wal')), false);
    } finally {
      for (const s of hung) s.destroy();
      await client?.close().catch(() => undefined);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('判子の画面：要求の途中で止まった接続があっても、close が時間内に終わる', async () => {
    const ui = await startStampUi({
      port: 0,
      passphrase: 'pass-sdconn',
      stampService: {} as never,
    });
    const hung = await hangingSocket(ui.port);
    try {
      await within(ui.close(), LIMIT_MS, 'startStampUi の close');
    } finally {
      hung.destroy();
    }
  });
});
