import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import type { PauseStampInput } from '../../src/contracts/ui-api.ts';
import {
  authenticateBearerToken,
  createHub,
  type HubInstance,
  hashToken,
  inspectOsProcess,
  openLedgerReadOnly,
  runStatusCommand,
  runStopCommand,
  startMain,
} from '../../src/hub/index.ts';
import {
  COMMIT_BASE,
  COMMIT_BUILD_1,
  COMMIT_BUILD_1_DELIV,
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  COMMIT_MERGE_1,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  type LaunchedWorkerRecord,
  makeTestConfig,
  testUidDeps,
} from './fakes.ts';

// Issue 50 4.1：C-07・C-08 の受け入れ試験

const ORCH_TOK = 'issue50-drain-orch';
const SESS = { session_ref: 'issue50-drain-ui' };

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

// 試験ランナーの環境を子に引き継がない
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function makeTempHubDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  return dir;
}

function setupHubDirFiles(tmpDir: string, mcpPort: number, uiPort: number): { configPath: string; tokenPath: string } {
  const configPath = path.join(tmpDir, 'hub-config.json');
  writeFileSync(
    configPath,
    JSON.stringify(
      makeTestConfig({
        mcp_port: mcpPort,
        ui_port: uiPort,
        wait_for_event_timeout_ms: 10000,
      }),
    ),
    { mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  const tokenPath = path.join(tmpDir, 'orchestrator-token');
  writeFileSync(tokenPath, `${ORCH_TOK}\n`, { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  const passPath = path.join(tmpDir, 'passphrase');
  writeFileSync(passPath, 'drainpass01\n', { mode: 0o600 });
  chmodSync(passPath, 0o600);
  return { configPath, tokenPath };
}

async function openRosterToDesign(
  hub: HubInstance,
  launcher: FakeLauncherPort,
  suffix: string,
): Promise<{ workNo: WorkNo; designLaunch: LaunchedWorkerRecord }> {
  const orch = await connectInMemoryMcp(hub, ORCH_TOK, ORCH_TOK);
  try {
    const post = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
      idempotency_key: `post_${suffix}`,
      project: 'demo',
      requirement: `要件 ${suffix}`,
      acceptance: ['条件'],
    });
    assert.equal(post.outcome, 'accepted');
    if (post.outcome !== 'accepted') throw new Error('post failed');
    const workNo = post.hub.work_no;

    const launchedBefore = launcher.launched.length;
    const roster = await callMcpTool(orch.client, 'propose_roster', {
      idempotency_key: `roster_${suffix}`,
      work_no: workNo,
      slots: [
        { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
        { phase: 'build', cli: 'codex', model: 'gpt-5' },
        { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
      ],
    });
    assert.equal(roster.outcome, 'accepted');
    // 検査の保留などで drainJobs が戻らない場面があるため、起動が増えるまで待つ
    await waitUntil(() => launcher.launched.length > launchedBefore);
    const designLaunch = launcher.launched.at(-1);
    assert.ok(designLaunch !== undefined);
    return { workNo, designLaunch };
  } finally {
    await orch.close();
  }
}

describe('Issue 50 C-07〜C-08：計画停止・受付分離・期限保留・閉鎖', () => {
  it('C-07: 空の運転で SIGINT・SIGTERM・stop を通し、急ぐときの止め方3点とクリーン閉鎖を確認する', async () => {
    for (const signal of ['SIGINT', 'SIGTERM', 'stop'] as const) {
      const tmpDir = makeTempHubDir(`nrk-c07-empty-${signal}-`);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      setupHubDirFiles(tmpDir, mcpPort, uiPort);

      // 子プロセスが実ポートと Fake git/launcher を使えるように、テスト用の微小ランチャーではなく
      // 実 git 最小リポジトリ + ダミー起動係を用意して実プロセスを起動する
      const repoDir = path.join(tmpDir, 'repo');
      const workRoot = path.join(tmpDir, 'work');
      const mirrorPath = path.join(workRoot, 'mirrors', 'demo.git');
      mkdirSync(repoDir, { mode: 0o700 });
      mkdirSync(path.join(workRoot, 'mirrors'), { recursive: true, mode: 0o755 });
      const { execFileSync } = await import('node:child_process');
      const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      execFileSync(gitPath, ['init', '-b', 'main', repoDir]);
      execFileSync(gitPath, ['-C', repoDir, 'config', 'user.name', 'Sup']);
      execFileSync(gitPath, ['-C', repoDir, 'config', 'user.email', 'sup@example.invalid']);
      writeFileSync(path.join(repoDir, 'README.md'), 'hi\n');
      execFileSync(gitPath, ['-C', repoDir, 'add', 'README.md']);
      execFileSync(gitPath, ['-C', repoDir, 'commit', '-m', 'init']);

      // 既に存在する launcher-wrapper ではなく起動時権限確認を通る模擬起動係は不可（sudo -u noraneko-worker が要る）ため、
      // 空の運転の SIGINT / SIGTERM は子スクリプトで startMain(FakeGit/FakeLauncher) を動かして検証する
      const runnerScript = path.join(tmpDir, 'run-hub.mjs');
      const cfg = makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort });
      writeFileSync(path.join(tmpDir, 'hub-config.json'), JSON.stringify(cfg), { mode: 0o600 });
      chmodSync(path.join(tmpDir, 'hub-config.json'), 0o600);

      // サブプロセス内で startMain + SIGINT/SIGTERM 計画停止ハンドラを実行する
      writeFileSync(
        runnerScript,
        `import { serveUntilDrained } from ${JSON.stringify(path.resolve('src/hub/main.ts'))};
import { FakeHubGitPort, FakeLauncherPort, createTestWorkerRuntime, testUidDeps } from ${JSON.stringify(path.resolve('test/hub/fakes.ts'))};
const git = new FakeHubGitPort();
const launcher = new FakeLauncherPort(git);
process.exitCode = await serveUntilDrained({
  hubDir: ${JSON.stringify(tmpDir)},
  startOptions: {
    git,
    launcher,
    uidDeps: testUidDeps,
    workerRuntime: createTestWorkerRuntime(${JSON.stringify(tmpDir)}),
    startUi: async () => async () => {},
    startPeriodicMergeCheck: false,
  },
});
`,
        { mode: 0o600 },
      );

      let stdout = '';
      let stderr = '';
      const child = spawn(process.execPath, [runnerScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv(),
      });
      // 停止の応答を待つ間に子が終わっても取りこぼさないよう、起動直後から待つ
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.stdout.on('data', (d) => {
        stdout += String(d);
      });
      child.stderr.on('data', (d) => {
        stderr += String(d);
      });

      try {
        await waitUntil(() => existsSync(path.join(tmpDir, 'hub.pid')), 20000);

        if (signal === 'stop') {
          const stopOut: string[] = [];
          const stopErr: string[] = [];
          const code = await runStopCommand(tmpDir, {
            uidDeps: testUidDeps,
            out: (l) => stopOut.push(l),
            err: (l) => stopErr.push(l),
          });
          assert.equal(code, 0, stopErr.join('\n'));
          const joined = stopOut.join('\n');
          assert.ok(joined.includes('待機中の担当：なし'), joined);
          assert.ok(joined.includes('実行中の検査：なし'), joined);
          assert.ok(joined.includes('急ぐときの止め方'), joined);
          assert.ok(joined.includes('起動中の担当や検査のプロセスは残りうります'), joined);
          assert.ok(joined.includes('confirm-ended'), joined);
        } else {
          child.kill(signal);
        }

        const exitCode = await Promise.race([
          exited,
          new Promise<number>((resolve) => setTimeout(() => resolve(-999), 20000).unref()),
        ]);
        assert.equal(exitCode, 0, `signal=${signal} stdout=${stdout} stderr=${stderr}`);
        assert.ok(stdout.includes('待機中の担当：なし'), stdout);
        assert.ok(stdout.includes('急ぐときの止め方'), stdout);
        assert.ok(stdout.includes('起動中の担当や検査のプロセスは残りうります'), stdout);
        assert.ok(stdout.includes('confirm-ended'), stdout);
        if (signal !== 'stop') {
          assert.ok(stdout.includes(`kill -KILL ${child.pid}`), stdout);
        }
        assert.equal(existsSync(path.join(tmpDir, 'hub.pid')), false, 'hub.pid が片付けられていること');

        const db = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
        try {
          const run = db.prepare('SELECT * FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
            drain_requested_at: string | null;
            clean_exit_at: string | null;
            interrupted_at: string | null;
          };
          assert.ok(run.drain_requested_at !== null);
          assert.ok(run.clean_exit_at !== null);
          assert.equal(run.interrupted_at, null);
        } finally {
          db.close();
        }
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('C-07: 待機中は対象担当のMCP変更と読取りが成立し、監督判子・統括変更・非同期確定前再判定・マージ照合が拒否され、準備中予約は持ち越される', async () => {
    const tmpDir = makeTempHubDir('nrk-c07-split-');
    const clock = new FakeClock('2026-12-12T01:00:00.000Z');
    const git = new FakeHubGitPort();
    const baseLauncher = new FakeLauncherPort(git);
    const dbPath = path.join(tmpDir, 'ledger.db');

    let releaseSlowClone: () => void = () => undefined;
    let slowCloneTicketWorkNo: WorkNo | null = null;
    const launcher: FakeLauncherPort = Object.assign(Object.create(Object.getPrototypeOf(baseLauncher)), baseLauncher, {
      async createClone(req: Parameters<FakeLauncherPort['createClone']>[0]) {
        if (slowCloneTicketWorkNo !== null && req.work_branch.includes(slowCloneTicketWorkNo)) {
          await new Promise<void>((r) => {
            releaseSlowClone = r;
          });
        }
        return await baseLauncher.createClone(req);
      },
    });

    const hub = createHub({
      dbPath,
      config: makeTestConfig({ wait_for_event_timeout_ms: 10000 }),
      orchestratorTokenHash: hashToken(ORCH_TOK),
      hubHomeDir: tmpDir,
      launcher,
      git,
      workerRuntime: createTestWorkerRuntime(tmpDir),
      now: clock.now,
      startPeriodicMergeCheck: false,
    });
    const orch = await connectInMemoryMcp(hub, ORCH_TOK, ORCH_TOK);

    try {
      // 1) チケットA: 設計起動中（待機対象）
      const { workNo: wA, designLaunch: lAD } = await openRosterToDesign(hub, baseLauncher, 'c07_a');
      const dAConn = await connectInMemoryMcp(hub, lAD.token, ORCH_TOK);

      // 2) チケットB: 設計完了 → 承認待ち（判子拒否・非同期再判定の試験用）
      const { workNo: wB, designLaunch: lBD } = await openRosterToDesign(hub, baseLauncher, 'c07_b');
      const dBConn = await connectInMemoryMcp(hub, lBD.token, ORCH_TOK);
      await callMcpTool(dBConn.client, 'claim_contract', { idempotency_key: 'c07_b_claim' });
      baseLauncher.setCloneHead(lBD.clonePath, COMMIT_DESIGN_1);
      baseLauncher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      await callMcpTool(dBConn.client, 'submit_deliverable', {
        idempotency_key: 'c07_b_deliv',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await dBConn.close();
      lBD.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await hub.jobs.drainJobs();
      const reqB = await callMcpTool<{ request_id: number }>(orch.client, 'submit_approval_request', {
        idempotency_key: 'c07_b_areq',
        work_no: wB,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: '要点',
        open_questions: [],
        deferred_points: 'なし',
      });
      assert.equal(reqB.outcome, 'accepted');
      if (reqB.outcome !== 'accepted') throw new Error('unexpected');

      // 3) チケットC: awaiting_merge（定期マージ照合の確定前再判定用）
      const pC = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
        idempotency_key: 'c07_c_post',
        project: 'demo',
        requirement: 'マージ照合',
        acceptance: ['ok'],
      });
      assert.equal(pC.outcome, 'accepted');
      if (pC.outcome !== 'accepted') throw new Error('unexpected');
      const wC = pC.hub.work_no;
      hub.db
        .prepare("UPDATE tickets SET state = 'awaiting_merge', accepted_commit = ? WHERE work_no = ?")
        .run(COMMIT_BUILD_1_DELIV, wC);

      // 4) チケットD: クローン準備中のまま計画停止に入る（確定前準備は持ち越される）
      const pD = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
        idempotency_key: 'c07_d_post',
        project: 'demo',
        requirement: '準備中持ち越し',
        acceptance: ['ok'],
      });
      assert.equal(pD.outcome, 'accepted');
      if (pD.outcome !== 'accepted') throw new Error('unexpected');
      const wD = pD.hub.work_no;
      slowCloneTicketWorkNo = wD;
      const rD = await callMcpTool(orch.client, 'propose_roster', {
        idempotency_key: 'c07_d_roster',
        work_no: wD,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      assert.equal(rD.outcome, 'accepted');
      await waitUntil(() => launcher.calls.some((c) => c.op === 'verifyAccess'));
      await new Promise((r) => setTimeout(r, 30));

      // 5) 統括の非同期操作（post_contract, declare_mergeable）とマージ照合をゲートで止め、途中で計画停止に入る
      let releaseBranchHead: () => void = () => undefined;
      let holdNextBranchHead = true;
      const origBranchHead = git.branchHead.bind(git);
      git.branchHead = async (req) => {
        if (holdNextBranchHead) {
          holdNextBranchHead = false;
          await new Promise<void>((r) => {
            releaseBranchHead = r;
          });
        }
        return await origBranchHead(req);
      };
      let releaseMergeGate: () => void = () => undefined;
      git.mergeEvidenceGate = new Promise<void>((r) => {
        releaseMergeGate = r;
      });
      git.mergeEvidenceValue = {
        base_head: COMMIT_MERGE_1,
        merged: true,
        how: 'merge_commit',
        merge_commit: COMMIT_MERGE_1,
        work_side_head: COMMIT_BUILD_1_DELIV,
        committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
        by_supervisor: true,
        commits_after_accept: [],
      };

      const asyncPostPromise = callMcpTool(orch.client, 'post_contract', {
        idempotency_key: 'c07_async_post_recheck',
        project: 'demo',
        requirement: '確定前再判定',
        acceptance: ['ok'],
      });
      const mergeCheckPromise = hub.jobs.runMergeCheckOnce();
      await waitUntil(() => git.calls.some((c) => c.op === 'mergeEvidence'));

      // 確定済みの冪等応答を事前に1件用意
      const cachedRes = await callMcpTool(orch.client, 'get_board', { scope: 'tickets' });
      assert.equal(cachedRes.outcome, 'unchanged');

      // wait_for_event を待機中で始める（閉鎖時に解放されることを後で確認）
      const waitEvPromise = callMcpTool<{ events: unknown[]; timed_out: boolean }>(orch.client, 'wait_for_event', {
        after_event_id: 999999,
      });
      await new Promise((r) => setTimeout(r, 20));

      // 計画停止を要求する（hub.pid がないので急ぐ止め方には理由が出ることも検証）
      const drainRes = hub.requestDrain();
      assert.ok(drainRes.snapshot !== null);
      assert.ok(drainRes.summary !== null);
      assert.equal(hub.runState(), 'draining');
      assert.equal(hub.isAccepting(), false);
      assert.ok(drainRes.summary.includes(wA), drainRes.summary);
      assert.ok(drainRes.summary.includes(`起動#${lAD.launchId}`), drainRes.summary);
      assert.ok(drainRes.summary.includes('状態=稼働中'), drainRes.summary);
      assert.ok(drainRes.summary.includes('PID 照合ができないため表示しません'), drainRes.summary);
      assert.ok(drainRes.summary.includes('confirm-ended'), drainRes.summary);

      // 進行中だった非同期操作・マージ照合のゲートを解放 → 確定前再判定で拒否 / スキップされる
      releaseBranchHead();
      const asyncPostRes = await asyncPostPromise;
      assert.equal(asyncPostRes.outcome, 'rejected');
      if (asyncPostRes.outcome === 'rejected') {
        assert.equal(asyncPostRes.rejection.category, 'not_accepting');
        assert.equal(asyncPostRes.rejection.condition, 'hub_not_accepting');
      }

      releaseMergeGate();
      await mergeCheckPromise;
      const cStateAfterMerge = (
        hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(wC) as { state: string }
      ).state;
      assert.equal(cStateAfterMerge, 'awaiting_merge', '確定前再判定で done に進まない');

      // 監督の判子は hub_not_accepting で拒否される
      const stampApprove = await hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'c07_stamp_reject',
          work_no: wB,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: reqB.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        SESS,
      );
      assert.equal(stampApprove.outcome, 'rejected');
      if (stampApprove.outcome === 'rejected') {
        assert.equal(stampApprove.rejection.condition, 'hub_not_accepting');
      }

      const rowA = hub.db.prepare('SELECT state, last_transition_seq FROM tickets WHERE work_no = ?').get(wA) as {
        state: PauseStampInput['shown_target']['state'];
        last_transition_seq: number;
      };
      const pauseTargetA = { state: rowA.state, last_transition_seq: rowA.last_transition_seq };
      const stampPause = await hub.stamps.submitPause(
        {
          idempotency_key: 'c07_pause_reject',
          work_no: wA,
          shown_target: pauseTargetA,
          reason: 'stop test',
        },
        SESS,
      );
      assert.equal(stampPause.outcome, 'rejected');
      if (stampPause.outcome === 'rejected') {
        assert.equal(stampPause.rejection.condition, 'hub_not_accepting');
      }

      // 統括の変更（投稿・起票等）は hub_not_accepting で拒否される
      const orchPostMsg = await callMcpTool(orch.client, 'post_message', {
        idempotency_key: 'c07_orch_msg_reject',
        work_no: wA,
        kind: 'order',
        to: ['design'],
        summary: '待機中投稿',
      });
      assert.equal(orchPostMsg.outcome, 'rejected');
      if (orchPostMsg.outcome === 'rejected') {
        assert.equal(orchPostMsg.rejection.condition, 'hub_not_accepting');
      }

      // UI 読取りは維持される
      const uiDetail = await hub.stamps.getTicket(wA);
      assert.equal(uiDetail.outcome, 'unchanged');

      // 対象担当の登録・受注・投稿・納品・読取りは通常条件で成立する
      const regRes = await callMcpTool(dAConn.client, 'register', {
        display_name: '設計担当A',
        available: true,
      });
      assert.equal(regRes.outcome, 'accepted');

      const claimRes = await callMcpTool(dAConn.client, 'claim_contract', {
        idempotency_key: 'c07_a_claim',
      });
      assert.equal(claimRes.outcome, 'accepted');

      // 確定済み冪等応答の再送は維持される
      const claimReplay = await callMcpTool(dAConn.client, 'claim_contract', {
        idempotency_key: 'c07_a_claim',
      });
      assert.equal(claimReplay.outcome, 'accepted');

      const msgRes = await callMcpTool(dAConn.client, 'post_message', {
        idempotency_key: 'c07_a_msg',
        kind: 'question',
        to: ['orchestrator'],
        summary: '待機中の担当投稿',
      });
      assert.equal(msgRes.outcome, 'accepted', JSON.stringify(msgRes));

      const boardRes = await callMcpTool(dAConn.client, 'get_board', { scope: 'thread' });
      assert.equal(boardRes.outcome, 'unchanged');

      baseLauncher.setCloneHead(lAD.clonePath, COMMIT_DESIGN_1);
      baseLauncher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design A');
      const delivRes = await callMcpTool(dAConn.client, 'submit_deliverable', {
        idempotency_key: 'c07_a_deliv',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'DA', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(delivRes.outcome, 'accepted');

      // 準備中だった wD のクローン作成を解放しても、待機中なので起動しない（予約は waiting で残る）
      releaseSlowClone();
      lAD.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await hub.closeForDrain();

      // wait_for_event は閉鎖時に解放される
      const evResult = await waitEvPromise;
      assert.equal(evResult.outcome, 'unchanged');

      // wD の予約が waiting のまま次の運転へ持ち越されていること
      const dbCheck = openLedgerReadOnly(dbPath);
      try {
        const resD = dbCheck
          .prepare(
            'SELECT status FROM launch_reservations WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?)',
          )
          .get(wD) as { status: string };
        assert.equal(resD.status, 'waiting');
      } finally {
        dbCheck.close();
      }
    } finally {
      await orch.close().catch(() => undefined);
      await hub.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-08: stop の先終了・ログ変化・status 最新・開始済み検査待ち・期限保留と非保留・未確認残存閉鎖・次運転1回実行', async () => {
    const tmpDir = makeTempHubDir('nrk-c08-full-');
    const clock = new FakeClock('2026-12-12T02:00:00.000Z');
    const mcpPort = await allocateFreePort();
    const uiPort = await allocateFreePort();
    setupHubDirFiles(tmpDir, mcpPort, uiPort);

    const git = new FakeHubGitPort();
    const baseLauncher = new FakeLauncherPort(git);
    let releaseChecksGate: () => void = () => undefined;
    let holdNextCheck = false;
    let runChecksEntered = false;
    const launcher: FakeLauncherPort = Object.assign(Object.create(Object.getPrototypeOf(baseLauncher)), baseLauncher, {
      async runChecks(req: Parameters<FakeLauncherPort['runChecks']>[0]) {
        runChecksEntered = true;
        if (holdNextCheck) {
          holdNextCheck = false;
          await new Promise<void>((r) => {
            releaseChecksGate = r;
          });
        }
        return await baseLauncher.runChecks(req);
      },
    });

    const hubLogs: string[] = [];
    // startMain を直接呼ぶと process.pid を使って stop と OS 照合ができる
    const origConsoleError = console.error;
    console.error = (msg?: unknown) => {
      hubLogs.push(String(msg ?? ''));
    };
    const handle = await startMain({
      uidDeps: testUidDeps,
      hubDir: tmpDir,
      git,
      launcher,
      workerRuntime: createTestWorkerRuntime(tmpDir),
      startUi: async () => async () => undefined,
      startPeriodicMergeCheck: false,
      createHub: (opts) =>
        createHub({
          ...opts,
          now: clock.now,
          log: (line) => hubLogs.push(line),
        }),
    });

    const orch = await connectInMemoryMcp(handle.hub, ORCH_TOK, ORCH_TOK);
    try {
      // 1) チケット1: 検査実行中（build 納品後の runChecks をゲートで止める）
      const { workNo: w1, designLaunch: l1D } = await openRosterToDesign(handle.hub, baseLauncher, 'c08_1');
      const d1 = await connectInMemoryMcp(handle.hub, l1D.token, ORCH_TOK);
      await callMcpTool(d1.client, 'claim_contract', { idempotency_key: 'c08_1_dc' });
      baseLauncher.setCloneHead(l1D.clonePath, COMMIT_DESIGN_1);
      baseLauncher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
      await callMcpTool(d1.client, 'submit_deliverable', {
        idempotency_key: 'c08_1_dd',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await d1.close();
      l1D.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await handle.hub.jobs.drainJobs();
      const req1 = await callMcpTool<{ request_id: number }>(orch.client, 'submit_approval_request', {
        idempotency_key: 'c08_1_ar',
        work_no: w1,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: '要点',
        open_questions: [],
        deferred_points: 'なし',
      });
      assert.equal(req1.outcome, 'accepted');
      if (req1.outcome !== 'accepted') throw new Error('unexpected');
      await handle.hub.stamps.submitDesignApproval(
        {
          decision: 'approve',
          idempotency_key: 'c08_1_da',
          work_no: w1,
          shown_target: {
            design_commit: COMMIT_DESIGN_1_DELIV,
            roster_version: 1,
            approval_request_id: req1.hub.request_id,
          },
          answers: [],
          post_build_review: false,
          approval_scope: 'until_merge_declaration',
        },
        SESS,
      );
      await handle.hub.jobs.drainJobs();
      const l1B = baseLauncher.launched.at(-1);
      assert.ok(l1B !== undefined);
      const b1 = await connectInMemoryMcp(handle.hub, l1B.token, ORCH_TOK);
      await callMcpTool(b1.client, 'claim_contract', { idempotency_key: 'c08_1_bc' });
      baseLauncher.setCloneHead(l1B.clonePath, COMMIT_BUILD_1);
      baseLauncher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      holdNextCheck = true;
      const b1Deliv = await callMcpTool(b1.client, 'submit_deliverable', {
        idempotency_key: 'c08_1_bd',
        target_commit: COMMIT_BUILD_1,
        report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      assert.equal(b1Deliv.outcome, 'accepted');
      await b1.close();
      l1B.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await waitUntil(() => runChecksEntered);

      // 2) チケット2: 待機前に有効で期限前だった設計担当（期限後に認証・納品が通ること）
      const { workNo: w2, designLaunch: l2D } = await openRosterToDesign(handle.hub, baseLauncher, 'c08_2');
      const d2 = await connectInMemoryMcp(handle.hub, l2D.token, ORCH_TOK);
      await callMcpTool(d2.client, 'claim_contract', { idempotency_key: 'c08_2_dc' });

      // 3) チケット3: 受付時に既に期限切れの起動と、明示失効した起動（どちらも通らない）
      const { designLaunch: l3D_expired } = await openRosterToDesign(handle.hub, baseLauncher, 'c08_3_exp');
      handle.hub.db
        .prepare("UPDATE launches SET deadline_at = '2026-12-12T00:00:00.000Z' WHERE id = ?")
        .run(l3D_expired.launchId);
      const { designLaunch: l4D_revoked } = await openRosterToDesign(handle.hub, baseLauncher, 'c08_4_rev');
      handle.hub.db
        .prepare(
          "UPDATE launches SET revoked_at = '2026-12-12T01:00:00.000Z', revoke_reason = 'delivered' WHERE id = ?",
        )
        .run(l4D_revoked.launchId);

      // 4) 前の運転の未確認行（DB に直接模擬）と、今の運転で終了未確認になる起動（l5D）を用意
      const { designLaunch: l5D_unconf } = await openRosterToDesign(handle.hub, baseLauncher, 'c08_5_unconf');

      // stop コマンドを呼び、SIGTERM 配送後にハブが待機に入る（stop は先に終了コード 0 で戻る！）
      const stopOut: string[] = [];
      const stopErr: string[] = [];
      let drainClosingPromise: Promise<void> | null = null;
      const stopCode = await runStopCommand(tmpDir, {
        uidDeps: testUidDeps,
        out: (l) => stopOut.push(l),
        err: (l) => stopErr.push(l),
        sendSignal: () => {
          handle.requestDrain();
          drainClosingPromise = handle.closeForDrain();
        },
      });
      assert.equal(stopCode, 0, stopErr.join('\n'));
      assert.ok(drainClosingPromise !== null);
      assert.ok(stopOut.join('\n').includes(`kill -KILL ${process.pid}`), stopOut.join('\n'));
      assert.ok(stopOut.join('\n').includes('実行中の検査（1件）'), stopOut.join('\n'));

      // 2回目の stop は SIGTERM を再送せず、同じ受付時一覧を返す
      let resent = false;
      const stop2Code = await runStopCommand(tmpDir, {
        uidDeps: testUidDeps,
        out: () => undefined,
        err: () => undefined,
        sendSignal: () => {
          resent = true;
        },
      });
      assert.equal(stop2Code, 0);
      assert.equal(resent, false, '2回目の stop で SIGTERM を再送しない');

      // 受付後の2回目シグナル（requestDrain 再呼出し）でも待機を飛ばさない
      handle.requestDrain();
      assert.equal(handle.hub.runState(), 'draining');

      // 時計を期限より後に進めても、待機前に有効だった l2D は認証・納品が通る
      clock.advanceMs(120_000);
      const authValid = authenticateBearerToken(
        handle.hub.db,
        l2D.token,
        hashToken(ORCH_TOK),
        clock.now(),
        handle.hub.ctx.shouldSuspendDeadline,
      );
      assert.ok(authValid !== null && authValid.kind === 'launch');
      assert.equal(authValid.revoked, false);

      // 受付時に既に期限切れ（l3D_expired）と明示失効（l4D_revoked）は通らない
      const authExp = authenticateBearerToken(
        handle.hub.db,
        l3D_expired.token,
        hashToken(ORCH_TOK),
        clock.now(),
        handle.hub.ctx.shouldSuspendDeadline,
      );
      assert.ok(authExp !== null && authExp.kind === 'launch');
      assert.equal(authExp.revoked, true);
      assert.equal(authExp.revokeReason, 'expired');

      const authRev = authenticateBearerToken(
        handle.hub.db,
        l4D_revoked.token,
        hashToken(ORCH_TOK),
        clock.now(),
        handle.hub.ctx.shouldSuspendDeadline,
      );
      assert.ok(authRev !== null && authRev.kind === 'launch');
      assert.equal(authRev.revoked, true);
      assert.equal(authRev.revokeReason, 'delivered');

      // l2D が納品して自然終了する（待機中の納品なので後処理が待ちとして残り、次の運転で進む）
      baseLauncher.setCloneHead(l2D.clonePath, COMMIT_DESIGN_1);
      baseLauncher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D2');
      const d2Deliv = await callMcpTool(d2.client, 'submit_deliverable', {
        idempotency_key: 'c08_2_dd',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(d2Deliv.outcome, 'accepted');
      await d2.close();
      l2D.resolveExit?.({ type: 'exit', code: 0, signal: null });

      // l5D は停止失敗で今の運転で終了未確認（remaining）になるが、確認を待たずに先に進める
      launcher.killRemaining = 2;
      await handle.hub.jobs.killLaunch(l5D_unconf.launchId, 'killed');
      l5D_unconf.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
      l3D_expired.resolveExit?.({ type: 'exit', code: 0, signal: null });
      l4D_revoked.resolveExit?.({ type: 'exit', code: 0, signal: null });

      // 待機中に status で最新状態を見ると、終了した担当は待ち一覧から外れ、終了未確認が出ている
      await new Promise((r) => setTimeout(r, 80));
      const statusOut: string[] = [];
      const statusCode = await runStatusCommand(tmpDir, {
        uidDeps: testUidDeps,
        out: (l) => statusOut.push(l),
        err: () => undefined,
      });
      assert.equal(statusCode, 0);
      const statusText = statusOut.join('\n');
      assert.ok(statusText.includes('計画停止の待機中'), statusText);
      assert.ok(statusText.includes('終了未確認'), statusText);
      assert.ok(statusText.includes(`起動#${l5D_unconf.launchId}`), statusText);
      assert.ok(statusText.includes('実行中の検査（1件）'), statusText);

      // 開始済みの検査（w1）を完了させる → 結果記録＆検収予約まで書いてから閉鎖に進む
      releaseChecksGate();
      await drainClosingPromise;

      // 一覧変化のログが出ていること
      assert.ok(
        hubLogs.some((l) => l.includes('計画停止の待機状況:')),
        JSON.stringify(hubLogs),
      );

      // 台帳に clean_exit_at が入り、未着手の予約・後処理と終了未確認が残っていること
      const dbAfter = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const runRow = dbAfter.prepare('SELECT * FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
          clean_exit_at: string | null;
        };
        assert.ok(runRow.clean_exit_at !== null);

        const unconf = dbAfter.prepare('SELECT launch_id FROM launch_end_unconfirmed').all() as Array<{
          launch_id: number;
        }>;
        assert.ok(unconf.some((u) => u.launch_id === l5D_unconf.launchId));

        // w1 の検収枠予約が waiting で残っている
        const w1AcceptRes = dbAfter
          .prepare(
            "SELECT status FROM launch_reservations WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) AND phase = 'accept'",
          )
          .get(w1) as { status: string } | undefined;
        assert.equal(w1AcceptRes?.status, 'waiting');
      } finally {
        dbAfter.close();
      }

      // 次の運転（再起動）：w1 の検収起動と w2 の納品後処理が各1回だけ進む
      const mcpPort2 = await allocateFreePort();
      const uiPort2 = await allocateFreePort();
      setupHubDirFiles(tmpDir, mcpPort2, uiPort2);
      const git2 = new FakeHubGitPort();
      git2.branches.set(`noraneko/${w1}`, COMMIT_BUILD_1_DELIV);
      git2.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D2');
      const launcher2 = new FakeLauncherPort(git2);
      const handle2 = await startMain({
        uidDeps: testUidDeps,
        hubDir: tmpDir,
        git: git2,
        launcher: launcher2,
        workerRuntime: createTestWorkerRuntime(tmpDir),
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
        createHub: (opts) => createHub({ ...opts, now: clock.now }),
      });
      try {
        // 周期走査は止めてあるので、起動時の走査を1回だけ要求する
        handle2.hub.jobs.notifyPeriodicScan();
        await handle2.hub.jobs.drainJobs();
        const w1AcceptLaunches = handle2.hub.db
          .prepare(
            `SELECT l.id FROM launches l JOIN roster_slots rs ON rs.id = l.slot_id
             WHERE l.ticket_id = (SELECT id FROM tickets WHERE work_no = ?) AND rs.phase = 'accept'`,
          )
          .all(w1);
        assert.equal(w1AcceptLaunches.length, 1, '次の運転で w1 の検収起動が1回だけ進む');

        // w2 の設計ブランチが COMMIT_DESIGN_1_DELIV へ更新されている
        assert.equal(git2.branches.get(`noraneko/${w2}`), COMMIT_DESIGN_1_DELIV);
      } finally {
        for (const rec of launcher2.launched) {
          rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
        }
        await handle2.close();
      }
    } finally {
      console.error = origConsoleError;
      await orch.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
