import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import {
  assertSafeAncestors,
  CliSyntaxError,
  type CommandDeps,
  type HubPidRecord,
  parseMainCliArgs,
  readHubPidFile,
  runConfirmEndedCommand,
  runMainCli,
  runStatusCommand,
  runStopCommand,
  startMain,
  type UidLookupDeps,
  verifyExecutionUids,
  verifyWorkerUidMismatch,
  writeHubPidFile,
} from '../../src/hub/index.ts';
import {
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
  testUidDeps,
} from './fakes.ts';

// Issue 50 4.1：C-17 領域・UID・PID の検査と、ハブ機上の3操作（serve・stop・status・confirm-ended）

const ORCH_TOK = 'issue50-cmd-orch';

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('空きポートの取得に失敗しました')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitUntil(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

// 領域を os.tmpdir() の実体の下に 0700 で作り、設定と秘密ファイルを置く
function makeHubDir(prefix: string, ports?: { mcp: number; ui: number }, workerUser = 'noraneko-worker'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  writeHubFiles(dir, ports, workerUser);
  return dir;
}

function writeHubFiles(dir: string, ports?: { mcp: number; ui: number }, workerUser = 'noraneko-worker'): void {
  writeFileSync(
    path.join(dir, 'hub-config.json'),
    JSON.stringify(
      makeTestConfig({
        mcp_port: ports?.mcp ?? 47391,
        ui_port: ports?.ui ?? 47392,
        worker_user: workerUser,
        wait_for_event_timeout_ms: 10000,
      }),
    ),
    { mode: 0o600 },
  );
  writeFileSync(path.join(dir, 'orchestrator-token'), `${ORCH_TOK}\n`, { mode: 0o600 });
  writeFileSync(path.join(dir, 'passphrase'), 'cmdpass0001\n', { mode: 0o600 });
}

interface Captured {
  out: string[];
  err: string[];
}

function deps(extra: Partial<CommandDeps> = {}): { deps: CommandDeps; cap: Captured } {
  const cap: Captured = { out: [], err: [] };
  return {
    cap,
    deps: {
      uidDeps: testUidDeps,
      out: (l) => cap.out.push(l),
      err: (l) => cap.err.push(l),
      ...extra,
    },
  };
}

async function startRunningHub(dir: string, mcpPort: number, uiPort: number) {
  const git = new FakeHubGitPort();
  const launcher = new FakeLauncherPort(git);
  const handle = await startMain({
    hubDir: dir,
    git,
    launcher,
    uidDeps: testUidDeps,
    workerRuntime: createTestWorkerRuntime(dir),
    startUi: async () => async () => undefined,
    startPeriodicMergeCheck: false,
  });
  assert.equal(handle.hub.runState(), 'running');
  assert.ok(mcpPort > 0 && uiPort > 0);
  return { handle, git, launcher };
}

const THREE_COMMANDS: ReadonlyArray<{
  name: string;
  run: (dir: string, d: CommandDeps) => Promise<0 | 1>;
}> = [
  { name: 'stop', run: (dir, d) => runStopCommand(dir, d) },
  { name: 'status', run: (dir, d) => runStatusCommand(dir, d) },
  {
    name: 'confirm-ended',
    run: (dir, d) => runConfirmEndedCommand(dir, { kind: 'launch', launchId: 1 }, d),
  },
];

// 3操作がどれも、拒否の応答（終了コード 1、メッセージに期待の語）を返し、台帳に触れない（付随ファイルを作らない）こと
async function assertAllRejected(dir: string, d: CommandDeps, cap: Captured, expected: RegExp): Promise<void> {
  const ledger = path.join(dir, 'ledger.db');
  const before = existsSync(ledger) && statSync(ledger).isFile() ? readFileSync(ledger) : null;
  for (const c of THREE_COMMANDS) {
    cap.err.length = 0;
    const code = await c.run(dir, d);
    assert.equal(code, 1, `${c.name}: ${cap.err.join('\n')}`);
    assert.match(cap.err.join('\n'), expected, `${c.name} の拒否理由`);
  }
  assert.equal(existsSync(`${ledger}-wal`), false, '拒否時に WAL を作らない');
  assert.equal(existsSync(`${ledger}-shm`), false, '拒否時に SHM を作らない');
  if (before !== null) {
    assert.deepEqual(readFileSync(ledger), before, '拒否時に台帳を書き換えない');
  }
}

describe('Issue 50 C-17：領域・UID・PID の検査と3操作', () => {
  it('C-17: 領域のモード・シンボリックリンク・ファイルの0600・祖先の検査で拒否し、台帳を開かない', async () => {
    // 台帳のつもりの中身（開かれたら壊れたファイルとして別のエラーになる）
    const junk = 'not-a-ledger';

    // 領域が 0755
    {
      const dir = makeHubDir('nrk-c17-mode-');
      try {
        writeFileSync(path.join(dir, 'ledger.db'), junk, { mode: 0o600 });
        chmodSync(dir, 0o755);
        const { deps: d, cap } = deps();
        await assertAllRejected(dir, d, cap, /権限が不正/);
      } finally {
        chmodSync(dir, 0o700);
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 領域がシンボリックリンク
    {
      const real = makeHubDir('nrk-c17-real-');
      const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-c17-link-')));
      chmodSync(parent, 0o700);
      const link = path.join(parent, 'hub');
      try {
        writeFileSync(path.join(real, 'ledger.db'), junk, { mode: 0o600 });
        symlinkSync(real, link);
        const { deps: d, cap } = deps();
        await assertAllRejected(link, d, cap, /シンボリックリンク/);
      } finally {
        rmSync(parent, { recursive: true, force: true });
        rmSync(real, { recursive: true, force: true });
      }
    }

    // 台帳が 0644
    {
      const dir = makeHubDir('nrk-c17-file-');
      try {
        writeFileSync(path.join(dir, 'ledger.db'), junk, { mode: 0o644 });
        chmodSync(path.join(dir, 'ledger.db'), 0o644);
        const { deps: d, cap } = deps();
        await assertAllRejected(dir, d, cap, /権限が不正/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 台帳がシンボリックリンク
    {
      const dir = makeHubDir('nrk-c17-dblink-');
      const other = path.join(dir, 'other.db');
      try {
        writeFileSync(other, junk, { mode: 0o600 });
        symlinkSync(other, path.join(dir, 'ledger.db'));
        const { deps: d, cap } = deps();
        await assertAllRejected(dir, d, cap, /シンボリックリンク/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 台帳が通常ファイルでない（ディレクトリ）
    {
      const dir = makeHubDir('nrk-c17-dbkind-');
      try {
        mkdirSync(path.join(dir, 'ledger.db'), { mode: 0o700 });
        const { deps: d, cap } = deps();
        await assertAllRejected(dir, d, cap, /通常ファイルではありません/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 付随ファイル（WAL）が 0644
    {
      const dir = makeHubDir('nrk-c17-wal-');
      try {
        writeFileSync(path.join(dir, 'ledger.db'), junk, { mode: 0o600 });
        writeFileSync(path.join(dir, 'ledger.db-wal'), junk, { mode: 0o644 });
        chmodSync(path.join(dir, 'ledger.db-wal'), 0o644);
        const { deps: d, cap } = deps();
        for (const c of THREE_COMMANDS) {
          cap.err.length = 0;
          assert.equal(await c.run(dir, d), 1, c.name);
          assert.match(cap.err.join('\n'), /権限が不正/, c.name);
        }
        assert.equal(existsSync(path.join(dir, 'ledger.db-shm')), false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 設定ファイルが 0644
    {
      const dir = makeHubDir('nrk-c17-cfg-');
      try {
        writeFileSync(path.join(dir, 'ledger.db'), junk, { mode: 0o600 });
        chmodSync(path.join(dir, 'hub-config.json'), 0o644);
        const { deps: d, cap } = deps();
        await assertAllRejected(dir, d, cap, /権限が不正/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 領域がなければ作らずに拒否する
    {
      const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-c17-none-')));
      chmodSync(parent, 0o700);
      const dir = path.join(parent, 'absent');
      try {
        const { deps: d, cap } = deps();
        for (const c of THREE_COMMANDS) {
          cap.err.length = 0;
          assert.equal(await c.run(dir, d), 1, c.name);
          assert.match(cap.err.join('\n'), /存在しません/, c.name);
        }
        assert.equal(existsSync(dir), false, 'コマンドは領域を作らない');
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    }

    // 祖先：共有書込み可能で sticky bit がない親は拒否し、sticky bit 付きなら通す
    {
      const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-c17-anc-')));
      const dir = path.join(parent, 'hub');
      try {
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        writeHubFiles(dir);
        writeFileSync(path.join(dir, 'ledger.db'), junk, { mode: 0o600 });
        chmodSync(parent, 0o777);
        const { deps: d, cap } = deps();
        await assertAllRejected(dir, d, cap, /sticky bit がありません/);

        chmodSync(parent, 0o1777);
        assert.doesNotThrow(() => assertSafeAncestors(dir, process.getuid?.() ?? 0));
        // 領域の検査は通り、台帳の中身が不正なことで初めて失敗する
        cap.err.length = 0;
        assert.equal(await runStatusCommand(dir, d), 1);
        assert.doesNotMatch(cap.err.join('\n'), /sticky bit/);
      } finally {
        chmodSync(parent, 0o700);
        rmSync(parent, { recursive: true, force: true });
      }
    }

    // 祖先：所有者が root でも実行者でもなければ拒否する（別の UID を実行者として渡して再現する）
    {
      const dir = makeHubDir('nrk-c17-owner-');
      try {
        const me = process.getuid?.() ?? 0;
        assert.throws(() => assertSafeAncestors(dir, me + 1000), /所有者が root または実行者ではありません/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('C-17: 実 UID と実効 UID の不一致・UID 0・UID 取得不能・受注者 UID との一致を拒否する', async () => {
    const dir = makeHubDir('nrk-c17-uid-');
    try {
      writeFileSync(path.join(dir, 'ledger.db'), 'x', { mode: 0o600 });
      const cases: Array<{ name: string; uid: UidLookupDeps; expected: RegExp }> = [
        { name: '実 UID と実効 UID が違う', uid: { getuid: () => 501, geteuid: () => 502 }, expected: /一致しません/ },
        { name: 'UID 0', uid: { getuid: () => 0, geteuid: () => 0 }, expected: /UID 0/ },
        {
          name: 'UID を取得できない',
          uid: { getuid: () => undefined, geteuid: () => undefined },
          expected: /取得できません/,
        },
        {
          name: '受注者と同じ UID',
          uid: { getuid: () => 501, geteuid: () => 501, resolveUserUid: () => 501 },
          expected: /として実行することはできません/,
        },
        {
          name: '受注者の UID を照合できない',
          uid: { getuid: () => 501, geteuid: () => 501, resolveUserUid: () => null },
          expected: /照合できません/,
        },
      ];
      for (const c of cases) {
        const cap: Captured = { out: [], err: [] };
        const d: CommandDeps = { uidDeps: c.uid, out: (l) => cap.out.push(l), err: (l) => cap.err.push(l) };
        await assertAllRejected(dir, d, cap, c.expected);
      }
      // 関数としても同じ
      assert.throws(() => verifyExecutionUids({ getuid: () => 1, geteuid: () => 2 }));
      assert.throws(() => verifyExecutionUids({ getuid: () => 0, geteuid: () => 0 }));
      assert.equal(verifyExecutionUids({ getuid: () => 7, geteuid: () => 7 }), 7);
      assert.throws(() => verifyWorkerUidMismatch(7, 'worker', { resolveUserUid: () => 7 }));
      assert.doesNotThrow(() => verifyWorkerUidMismatch(7, 'worker', { resolveUserUid: () => 8 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C-17: 古い・不一致の PID・開始時刻・運転識別子ではシグナルを送らず、正しい3操作と終了コードが通る', async () => {
    const mcpPort = await allocateFreePort();
    const uiPort = await allocateFreePort();
    const dir = makeHubDir('nrk-c17-run-', { mcp: mcpPort, ui: uiPort });
    const { handle, git, launcher } = await startRunningHub(dir, mcpPort, uiPort);
    let closed = false;
    try {
      const pidPath = path.join(dir, 'hub.pid');
      assert.equal(statSync(pidPath).mode & 0o777, 0o600, 'hub.pid は 0600');
      for (const f of ['ledger.db', 'ledger.db-wal', 'ledger.db-shm']) {
        const p = path.join(dir, f);
        if (existsSync(p)) {
          assert.equal(statSync(p).mode & 0o777, 0o600, `${f} は 0600`);
        }
      }
      const uid = process.getuid?.() ?? 0;
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      const good: HubPidRecord = readHubPidFile(pidPath, uid);
      assert.equal(good.pid, process.pid);

      let signals = 0;
      const sendSignal = () => {
        signals += 1;
      };

      const refuse = async (extra: Partial<CommandDeps>, expected: RegExp, label: string) => {
        const { deps: d, cap } = deps({ sendSignal, ...extra });
        const code = await runStopCommand(dir, d);
        assert.equal(code, 1, `${label}: ${cap.err.join('\n')}`);
        assert.match(cap.err.join('\n'), expected, label);
        assert.equal(signals, 0, `${label}: シグナルを送らない`);
      };

      // OS 側の照合：プロセスが見つからない・UID が違う・開始時刻が違う
      await refuse({ inspectProcess: () => null }, /見つかりません/, 'プロセス不在');
      await refuse(
        { inspectProcess: () => ({ uid: uid + 1, startedAt: good.process_started_at }) },
        /UID/,
        'UID 不一致',
      );
      await refuse(
        { inspectProcess: () => ({ uid, startedAt: 'Mon Jan  1 00:00:00 2001' }) },
        /開始時刻が一致しません/,
        '開始時刻不一致',
      );

      // hub.pid 側の食い違い：運転識別子・PID・開始時刻
      const variants: Array<{ label: string; rec: HubPidRecord; expected: RegExp }> = [
        { label: '運転識別子', rec: { ...good, hub_run_id: 'stale-run' }, expected: /一致しません/ },
        { label: 'PID', rec: { ...good, pid: good.pid + 1 }, expected: /一致しません/ },
        {
          label: '開始時刻',
          rec: { ...good, process_started_at: 'Mon Jan  1 00:00:00 2001' },
          expected: /一致しません/,
        },
      ];
      for (const v of variants) {
        writeHubPidFile(pidPath, v.rec);
        await refuse({}, v.expected, `hub.pid の${v.label}`);
      }
      writeHubPidFile(pidPath, good);

      // hub.pid が無い・壊れている・0644・シンボリックリンク
      const saved = readFileSync(pidPath);
      rmSync(pidPath);
      await refuse({}, /見つかりません/, 'hub.pid なし');
      writeFileSync(pidPath, '{broken', { mode: 0o600 });
      await refuse({}, /読取りに失敗/, 'hub.pid が壊れている');
      writeFileSync(pidPath, saved, { mode: 0o644 });
      chmodSync(pidPath, 0o644);
      await refuse({}, /権限が不正/, 'hub.pid が 0644');
      rmSync(pidPath);
      symlinkSync(path.join(dir, 'orchestrator-token'), pidPath);
      await refuse({}, /シンボリックリンク/, 'hub.pid がシンボリックリンク');
      rmSync(pidPath);
      writeFileSync(pidPath, saved, { mode: 0o600 });
      chmodSync(pidPath, 0o600);

      // status は稼働中の通常運転を示す。台帳の並行アクセスの中でも、3操作が全部通る
      const before = deps();
      assert.equal(await runStatusCommand(dir, before.deps), 0, before.cap.err.join('\n'));
      assert.match(before.cap.out.join('\n'), /稼働中（通常運転/);

      const conc = await Promise.all(
        Array.from({ length: 6 }, () => {
          const d = deps();
          return runStatusCommand(dir, d.deps);
        }),
      );
      assert.deepEqual(conc, [0, 0, 0, 0, 0, 0]);

      // 起動中の担当（終了未確認の行を作る）を用意して、確認コマンドを並行アクセスの中で通す
      const orch = await connectInMemoryMcp(handle.hub, ORCH_TOK, ORCH_TOK);
      const unconfirmed: number[] = [];
      try {
        for (const suffix of ['cmd_u1', 'cmd_u2']) {
          const post = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
            idempotency_key: `post_${suffix}`,
            project: 'demo',
            requirement: `要件 ${suffix}`,
            acceptance: ['条件'],
          });
          assert.equal(post.outcome, 'accepted', JSON.stringify(post));
          if (post.outcome !== 'accepted') throw new Error('post failed');
          const before = launcher.launched.length;
          const roster = await callMcpTool(orch.client, 'propose_roster', {
            idempotency_key: `roster_${suffix}`,
            work_no: post.hub.work_no,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          assert.equal(roster.outcome, 'accepted');
          await waitUntil(() => launcher.launched.length > before);
          const rec = launcher.launched.at(-1);
          assert.ok(rec !== undefined);
          launcher.killRemaining = 1;
          await handle.hub.jobs.killLaunch(rec.launchId, 'killed');
          unconfirmed.push(rec.launchId);
          rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
        }
      } finally {
        await orch.close();
      }
      launcher.killRemaining = 0;
      assert.ok(git !== undefined);
      assert.equal(unconfirmed.length, 2);

      const st = deps();
      assert.equal(await runStatusCommand(dir, st.deps), 0);
      const stText = st.cap.out.join('\n');
      assert.match(stText, /終了未確認（2件）/);
      for (const id of unconfirmed) {
        assert.ok(stText.includes(`--launch-id ${id} --confirmed`), '確認コマンドの行が出る');
      }
      assert.ok(stText.includes('--hub-dir'), '使用中の領域が確認コマンドに入る');

      const [c1, c2, s1, s2] = await Promise.all([
        runConfirmEndedCommand(dir, { kind: 'launch', launchId: unconfirmed[0] as number }, deps().deps),
        runConfirmEndedCommand(dir, { kind: 'launch', launchId: unconfirmed[1] as number }, deps().deps),
        runStatusCommand(dir, deps().deps),
        runStatusCommand(dir, deps().deps),
      ]);
      assert.deepEqual([c1, c2, s1, s2], [0, 0, 0, 0]);

      // 重複申告は成功のまま、既に確認済みと示す。未知の番号は 1
      const dup = deps();
      assert.equal(
        await runConfirmEndedCommand(dir, { kind: 'launch', launchId: unconfirmed[0] as number }, dup.deps),
        0,
      );
      assert.match(dup.cap.out.join('\n'), /すでに終了確認済み/);
      const unknown = deps();
      assert.equal(await runConfirmEndedCommand(dir, { kind: 'launch', launchId: 99999 }, unknown.deps), 1);
      const unknownCheck = deps();
      assert.equal(await runConfirmEndedCommand(dir, { kind: 'check_run', checkRunId: 99999 }, unknownCheck.deps), 1);

      // 確認の記録は1起動1件で、通知も1件ずつ
      const confirmedRows = handle.hub.db
        .prepare('SELECT COUNT(*) AS n FROM launch_end_unconfirmed WHERE confirmed_at IS NOT NULL')
        .get() as { n: number };
      assert.equal(confirmedRows.n, 2);
      const opRows = handle.hub.db
        .prepare("SELECT COUNT(*) AS n FROM operation_log WHERE operation = 'confirm_process_ended'")
        .get() as { n: number };
      assert.equal(opRows.n, 2);

      // 正しい stop：OS の照合を通り、ハブへ SIGTERM を送り、受付時の一覧を表示して 0 で戻る
      const stop = deps({
        sendSignal: (pid, sig) => {
          assert.equal(pid, process.pid);
          assert.equal(sig, 'SIGTERM');
          signals += 1;
          handle.requestDrain();
          void handle.closeForDrain().then(() => {
            closed = true;
          });
        },
      });
      assert.equal(await runStopCommand(dir, stop.deps), 0, stop.cap.err.join('\n'));
      assert.equal(signals, 1);
      const stopText = stop.cap.out.join('\n');
      assert.match(stopText, /急ぐときの止め方/);
      assert.match(stopText, /confirm-ended/);

      // 受付済みへの2回目は再送しない
      const again = deps({ sendSignal });
      assert.equal(await runStopCommand(dir, again.deps), 0, again.cap.err.join('\n'));
      assert.equal(signals, 1, '受付済みなら再送しない');
      await waitUntil(() => closed);

      // 閉鎖後：古い hub.pid が残っていても、閉じた運転なのでシグナルを送らない
      writeHubPidFile(pidPath, good);
      const stale = deps({ sendSignal });
      assert.equal(await runStopCommand(dir, stale.deps), 1);
      assert.match(stale.cap.err.join('\n'), /すでに閉じています/);
      assert.equal(signals, 1);

      // 停止中でも status と confirm-ended は台帳を直接読み書きできる
      const stopped = deps();
      assert.equal(await runStatusCommand(dir, stopped.deps), 0, stopped.cap.err.join('\n'));
      assert.match(stopped.cap.out.join('\n'), /停止済み/);
    } finally {
      if (!closed) {
        await handle.close().catch(() => undefined);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A-P1-3: stop は受付の後に PID を照合し直し、通らなければ kill -KILL の行を出さず理由だけを出す', async () => {
    const mcpPort = await allocateFreePort();
    const uiPort = await allocateFreePort();
    const dir = makeHubDir('nrk-a-p1-3-', { mcp: mcpPort, ui: uiPort });
    const { handle } = await startRunningHub(dir, mcpPort, uiPort);
    try {
      const uid = process.getuid?.() ?? 0;
      const good: HubPidRecord = readHubPidFile(path.join(dir, 'hub.pid'), uid);
      let sent = false;
      const { deps: d, cap } = deps({
        // 送信の前は正しい照合結果、送信の後（受付の後）は開始時刻が一致しない
        inspectProcess: () =>
          sent ? { uid, startedAt: 'Mon Jan  1 00:00:00 2001' } : { uid, startedAt: good.process_started_at },
        sendSignal: () => {
          sent = true;
          handle.requestDrain();
        },
      });
      assert.equal(await runStopCommand(dir, d), 0, cap.err.join('\n'));
      const text = cap.out.join('\n');
      assert.ok(sent);
      assert.doesNotMatch(text, /kill -KILL/, '強制終了の行を出さない');
      assert.match(text, /開始時刻が一致しません/, '理由を出す');
      assert.match(text, /計画停止の待機に入りました/);
      // 照合が通る間の再送（受付済み）は、従来どおり行を出す
      const { deps: d2, cap: cap2 } = deps({
        inspectProcess: () => ({ uid, startedAt: good.process_started_at }),
      });
      assert.equal(await runStopCommand(dir, d2), 0, cap2.err.join('\n'));
      assert.match(cap2.out.join('\n'), /kill -KILL/);
    } finally {
      await handle.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2-4: serve（startMain）は既存の hub.pid が 0644・シンボリックリンクなら、台帳を作らず・変えずに拒否する', async () => {
    for (const kind of ['0644', 'symlink'] as const) {
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const dir = makeHubDir(`nrk-p2-4-${kind}-`, { mcp: mcpPort, ui: uiPort });
      try {
        const pidPath = path.join(dir, 'hub.pid');
        if (kind === '0644') {
          writeFileSync(pidPath, '{}', { mode: 0o644 });
          chmodSync(pidPath, 0o644);
        } else {
          symlinkSync(path.join(dir, 'orchestrator-token'), pidPath);
        }
        const git = new FakeHubGitPort();
        await assert.rejects(
          startMain({
            hubDir: dir,
            git,
            launcher: new FakeLauncherPort(git),
            uidDeps: testUidDeps,
            workerRuntime: createTestWorkerRuntime(dir),
            startUi: async () => async () => undefined,
            startPeriodicMergeCheck: false,
          }),
          kind === '0644' ? /権限が不正/ : /シンボリックリンク/,
          kind,
        );
        assert.equal(existsSync(path.join(dir, 'ledger.db')), false, `${kind}: 台帳を作らない`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('C-17: MCP ポートが使用中なら台帳の書換えより前に失敗し、待受け後に台帳の照合が失敗しても運転を有効にしない', async () => {
    // 使用中のポート
    const occupied = createNetServer();
    await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
    const addr = occupied.address();
    assert.ok(addr !== null && typeof addr !== 'string');
    const busyPort = addr.port;
    const uiPort = await allocateFreePort();
    const dir = makeHubDir('nrk-c17-port-', { mcp: busyPort, ui: uiPort });
    try {
      const git = new FakeHubGitPort();
      await assert.rejects(
        startMain({
          hubDir: dir,
          git,
          launcher: new FakeLauncherPort(git),
          uidDeps: testUidDeps,
          workerRuntime: createTestWorkerRuntime(dir),
          startUi: async () => async () => undefined,
          startPeriodicMergeCheck: false,
        }),
      );
      assert.equal(existsSync(path.join(dir, 'ledger.db')), false, '台帳を作る前に失敗する');
      assert.equal(existsSync(path.join(dir, 'hub.pid')), false);
    } finally {
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }

    // 待受けの確保後に台帳の照合（createHub）が失敗する
    const mcpPort = await allocateFreePort();
    const dir2 = makeHubDir('nrk-c17-recon-', { mcp: mcpPort, ui: uiPort });
    try {
      const git = new FakeHubGitPort();
      await assert.rejects(
        startMain({
          hubDir: dir2,
          git,
          launcher: new FakeLauncherPort(git),
          uidDeps: testUidDeps,
          workerRuntime: createTestWorkerRuntime(dir2),
          startUi: async () => async () => undefined,
          startPeriodicMergeCheck: false,
          createHub: () => {
            throw new Error('台帳の照合に失敗');
          },
        }),
        /台帳の照合に失敗/,
      );
      assert.equal(existsSync(path.join(dir2, 'hub.pid')), false, '運転を有効にしない');
      // 確保したポートは返っている
      const probe = createNetServer();
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(mcpPort, '127.0.0.1', resolve);
      });
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('C-17: 引数の構文誤りは終了コード 2、領域の不備は 1、正しい照会は 0（実際のコマンド）', async () => {
    assert.throws(() => parseMainCliArgs(['bogus']), CliSyntaxError);
    assert.throws(() => parseMainCliArgs(['confirm-ended', '--launch-id', '0', '--confirmed']), CliSyntaxError);
    assert.throws(() => parseMainCliArgs(['confirm-ended', '--launch-id', '1']), CliSyntaxError);
    assert.throws(
      () => parseMainCliArgs(['confirm-ended', '--launch-id', '1', '--check-run-id', '2', '--confirmed']),
      CliSyntaxError,
    );
    assert.throws(() => parseMainCliArgs(['status', '--hub-dir']), CliSyntaxError);
    assert.deepEqual(parseMainCliArgs([]), { kind: 'serve', hubDir: null });
    assert.deepEqual(parseMainCliArgs(['serve', '--hub-dir', '/x']), { kind: 'serve', hubDir: '/x' });
    assert.deepEqual(parseMainCliArgs(['confirm-ended', '--hub-dir=/y', '--check-run-id', '4', '--confirmed']), {
      kind: 'confirm-ended',
      hubDir: '/y',
      target: { kind: 'check_run', checkRunId: 4 },
    });

    // 実際のコマンドの入口（引数の解析から終了コードまで）を、台帳の代わりに一時領域で通す
    const run = async (args: string[]): Promise<{ status: number; err: string }> => {
      const errs: string[] = [];
      const orig = console.error;
      console.error = (m?: unknown) => {
        errs.push(String(m ?? ''));
      };
      try {
        const status = await runMainCli(args, {
          commandDeps: { uidDeps: testUidDeps, err: (l) => errs.push(l), out: () => undefined },
        });
        return { status, err: errs.join('\n') };
      } finally {
        console.error = orig;
      }
    };

    assert.equal((await run(['stop', '--bogus'])).status, 2);
    assert.equal((await run(['confirm-ended', '--launch-id', '1'])).status, 2);

    const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-c17-exit-')));
    chmodSync(parent, 0o700);
    try {
      assert.equal((await run(['status', '--hub-dir', path.join(parent, 'absent')])).status, 1);
      assert.equal((await run(['stop', '--hub-dir', path.join(parent, 'absent')])).status, 1);

      // 停止済みの領域は、実際の status で 0 になる
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const dir = path.join(parent, 'hub');
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      writeHubFiles(dir, { mcp: mcpPort, ui: uiPort });
      const { handle } = await startRunningHub(dir, mcpPort, uiPort);
      await handle.close();
      const ok = await run(['status', '--hub-dir', dir]);
      assert.equal(ok.status, 0, ok.err);
      // 台帳に無い番号の確認は 1
      const ng = await run(['confirm-ended', '--hub-dir', dir, '--launch-id', '5', '--confirmed']);
      assert.equal(ng.status, 1, ng.err);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
