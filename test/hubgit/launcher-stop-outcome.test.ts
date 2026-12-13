import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { LaunchCliRequest } from '../../src/contracts/launcher.ts';
import type { LaunchCliPortResult } from '../../src/contracts/ports.ts';
import { createHub, hashToken } from '../../src/hub/index.ts';
import { createLauncherPort } from '../../src/hubgit/index.ts';
import {
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from '../hub/fakes.ts';

// Issue 50 C-10：実際の NDJSON の口を通した停止結果と起動失敗・異常終了の分類

function makeCliReq(clonePath: string, launchId: number): LaunchCliRequest {
  return {
    cli: 'codex',
    args: ['exec', '--', 'test'],
    clone_path: clonePath,
    launch_id: launchId,
    env: { NORANEKO_MCP_URL: 'http://127.0.0.1:47100/mcp', NORANEKO_MCP_TOKEN: `tok-${launchId}` },
    author: { name: 'Worker', email: 'worker@example.invalid' },
  };
}

function createStubLauncherScript(dir: string): { scriptPath: string; killLogPath: string; modePath: string } {
  const scriptPath = path.join(dir, 'stub-launcher.mjs');
  const killLogPath = path.join(dir, 'kill-log.jsonl');
  const modePath = path.join(dir, 'mode.json');

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const op = process.argv[process.argv.length - 1];
let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinBuf += c; });
process.stdin.on('end', () => {
  const cfg = JSON.parse(readFileSync(${JSON.stringify(modePath)}, 'utf8'));
  const req = JSON.parse(stdinBuf);
  if (op === 'kill-process-group') {
    appendFileSync(${JSON.stringify(killLogPath)}, JSON.stringify(req) + '\\n');
    const km = cfg.killMode;
    if (km === 'killed_0') {
      process.stdout.write(JSON.stringify({ ok: true, result: { status: 'killed', remaining: 0 } }) + '\\n');
      process.exit(0);
    }
    if (km === 'already_gone_0') {
      process.stdout.write(JSON.stringify({ ok: true, result: { status: 'already_gone', remaining: 0 } }) + '\\n');
      process.exit(0);
    }
    if (km === 'killed_3') {
      process.stdout.write(JSON.stringify({ ok: true, result: { status: 'killed', remaining: 3 } }) + '\\n');
      process.exit(0);
    }
    if (km === 'mismatch') {
      process.stdout.write(JSON.stringify({ ok: true, result: { status: 'mismatch', remaining: 1 } }) + '\\n');
      process.exit(0);
    }
    if (km === 'invalid_json') {
      process.stdout.write('NOT-JSON\\n');
      process.exit(0);
    }
    if (km === 'exit_error') {
      process.exit(3);
    }
    process.stdout.write(JSON.stringify({ ok: true, result: { status: 'killed', remaining: 0 } }) + '\\n');
    process.exit(0);
  }
  if (op === 'launch-cli') {
    const lm = cfg.launchMode;
    if (lm === 'started_then_broken') {
      process.stdout.write(JSON.stringify({ type: 'started', pgid: cfg.pgid, pg_started_at: cfg.pgStartedAt }) + '\\n');
      process.stdout.write('{broken-ndjson\\n');
      process.exit(0);
      return;
    }
    if (lm === 'started_then_missing_exit') {
      process.stdout.write(JSON.stringify({ type: 'started', pgid: cfg.pgid, pg_started_at: cfg.pgStartedAt }) + '\\n');
      process.exit(0);
      return;
    }
    if (lm === 'started_then_order_violation') {
      process.stdout.write(JSON.stringify({ type: 'started', pgid: cfg.pgid, pg_started_at: cfg.pgStartedAt }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'started', pgid: cfg.pgid, pg_started_at: cfg.pgStartedAt }) + '\\n');
      process.exit(0);
      return;
    }
    if (lm === 'prestart_invalid_input') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'invalid_input', message: '引数不正' } }) + '\\n');
      process.exit(2);
      return;
    }
    if (lm === 'prestart_precondition') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'precondition', message: '前提違反' } }) + '\\n');
      process.exit(1);
      return;
    }
    if (lm === 'prestart_path_not_allowed') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'path_not_allowed', message: '許可外パス' } }) + '\\n');
      process.exit(1);
      return;
    }
    if (lm === 'prestart_not_found') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'not_found', message: '無し' } }) + '\\n');
      process.exit(1);
      return;
    }
    if (lm === 'prestart_git_failed') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'git_failed', message: 'git失敗' } }) + '\\n');
      process.exit(1);
      return;
    }
    if (lm === 'prestart_internal_frame') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'internal', message: '内部失敗' } }) + '\\n');
      process.exit(3);
      return;
    }
    if (lm === 'prestart_broken_frame') {
      process.stdout.write('BROKEN\\n');
      process.exit(0);
      return;
    }
    if (lm === 'prestart_bad_exit_code') {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: 'invalid_input', message: 'コード不一致' } }) + '\\n');
      process.exit(9);
      return;
    }
    if (lm === 'prestart_silent_nonzero') {
      process.exit(1);
      return;
    }
  }
});
`,
    'utf8',
  );
  chmodSync(scriptPath, 0o755);
  return { scriptPath, killLogPath, modePath };
}

async function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

describe('Issue 50 C-10：NDJSON の口と停止結果の記録', () => {
  it('C-10: started 後の異常終了で kill-process-group を呼び、応答ごとに正しい stop_outcome と引き数を照合する', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c10-ndjson-'));
    try {
      const { scriptPath, killLogPath, modePath } = createStubLauncherScript(tmpDir);
      const port = createLauncherPort({ executable: process.execPath, fixedArgs: [scriptPath] });
      const clonePath = path.join(tmpDir, 'clone-1');

      const cases: Array<{
        launchMode: string;
        killMode: string;
        expectedStatus: 'stopped' | 'remaining' | 'unknown';
        expectedRemaining?: number;
        expectedReason?: string;
      }> = [
        { launchMode: 'started_then_broken', killMode: 'killed_0', expectedStatus: 'stopped' },
        { launchMode: 'started_then_missing_exit', killMode: 'already_gone_0', expectedStatus: 'stopped' },
        {
          launchMode: 'started_then_broken',
          killMode: 'killed_3',
          expectedStatus: 'remaining',
          expectedRemaining: 3,
        },
        {
          launchMode: 'started_then_order_violation',
          killMode: 'mismatch',
          expectedStatus: 'unknown',
          expectedReason: 'kill_pgid_mismatch',
        },
        {
          launchMode: 'started_then_missing_exit',
          killMode: 'invalid_json',
          expectedStatus: 'unknown',
          expectedReason: 'kill_port_internal',
        },
        {
          launchMode: 'started_then_missing_exit',
          killMode: 'exit_error',
          expectedStatus: 'unknown',
          expectedReason: 'kill_port_internal',
        },
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i];
        assert.ok(c !== undefined);
        const pgid = 41000 + i;
        const pgStartedAt = `Wed Dec 09 00:0${i}:00 2026`;
        writeFileSync(
          modePath,
          JSON.stringify({ launchMode: c.launchMode, killMode: c.killMode, pgid, pgStartedAt }),
          'utf8',
        );
        const res = await port.launchCli(makeCliReq(clonePath, i + 1), () => {});
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.stop_outcome.status, c.expectedStatus, `case ${i}`);
          if (res.stop_outcome.status === 'remaining') {
            assert.equal(res.stop_outcome.remaining_count, c.expectedRemaining);
          } else if (res.stop_outcome.status === 'unknown') {
            assert.equal(res.stop_outcome.reason, c.expectedReason);
          }
        }
      }

      // kill-process-group に渡された pgid と pg_started_at が各回の started フレームと一致すること
      const killLines = readFileSync(killLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { pgid: number; pg_started_at: string });
      assert.equal(killLines.length, cases.length);
      for (let i = 0; i < cases.length; i += 1) {
        assert.equal(killLines[i]?.pgid, 41000 + i);
        assert.equal(killLines[i]?.pg_started_at, `Wed Dec 09 00:0${i}:00 2026`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-10: 起動係の生成自体に失敗した（実行ファイルがない）場合は not_started になり、unknown にしない', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c10-spawn-'));
    try {
      const port = createLauncherPort({ executable: path.join(tmpDir, 'no-such-launcher'), fixedArgs: [] });
      const res = await port.launchCli(makeCliReq(path.join(tmpDir, 'clone-1'), 1), () => {});
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.stop_outcome.status, 'not_started');
        assert.equal(res.error.code, 'internal');
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-10: started 前の生成前エラーは not_started（未確認なし）、internal・壊れた行・異常終了は unknown になる', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c10-pre-'));
    try {
      const { scriptPath, modePath } = createStubLauncherScript(tmpDir);
      const port = createLauncherPort({ executable: process.execPath, fixedArgs: [scriptPath] });
      const clonePath = path.join(tmpDir, 'clone-pre');

      const preStartCases = [
        'prestart_invalid_input',
        'prestart_precondition',
        'prestart_path_not_allowed',
        'prestart_not_found',
        'prestart_git_failed',
      ];
      for (let i = 0; i < preStartCases.length; i += 1) {
        writeFileSync(
          modePath,
          JSON.stringify({ launchMode: preStartCases[i], killMode: 'killed_0', pgid: 1, pgStartedAt: 'x' }),
          'utf8',
        );
        const res = await port.launchCli(makeCliReq(clonePath, i + 1), () => {});
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.stop_outcome.status, 'not_started', preStartCases[i]);
        }
      }

      const unknownCases = [
        'prestart_internal_frame',
        'prestart_broken_frame',
        'prestart_bad_exit_code',
        'prestart_silent_nonzero',
      ];
      for (let i = 0; i < unknownCases.length; i += 1) {
        writeFileSync(
          modePath,
          JSON.stringify({ launchMode: unknownCases[i], killMode: 'killed_0', pgid: 1, pgStartedAt: 'x' }),
          'utf8',
        );
        const res = await port.launchCli(makeCliReq(clonePath, 100 + i), () => {});
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.stop_outcome.status, 'unknown', unknownCases[i]);
        }
      }

      // ハブとの組合せ：not_started は launch_failed + cli_failure に進み launch_end_unconfirmed が増えない
      const git = new FakeHubGitPort();
      const fake = new FakeLauncherPort(git);
      fake.launchCli = async (req, onFrame) => {
        writeFileSync(
          modePath,
          JSON.stringify({ launchMode: 'prestart_precondition', killMode: 'killed_0', pgid: 1, pgStartedAt: 'x' }),
          'utf8',
        );
        return await port.launchCli(req, onFrame);
      };
      const clock = new FakeClock();
      const orchTok = 'c10-orch-prestart';
      const hub = createHub({
        dbPath: ':memory:',
        config: makeTestConfig(),
        orchestratorTokenHash: hashToken(orchTok),
        hubHomeDir: tmpDir,
        launcher: fake,
        git,
        workerRuntime: createTestWorkerRuntime(tmpDir),
        now: clock.now,
      });
      const orch = await connectInMemoryMcp(hub, orchTok, orchTok);
      try {
        const post = await callMcpTool<{ work_no: string }>(orch.client, 'post_contract', {
          idempotency_key: 'c10_pre_post',
          project: 'demo',
          requirement: 'C10 prestart',
          acceptance: ['ok'],
        });
        assert.equal(post.outcome, 'accepted');
        if (post.outcome !== 'accepted') return;
        await callMcpTool(orch.client, 'propose_roster', {
          idempotency_key: 'c10_pre_roster',
          work_no: post.hub.work_no,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await hub.jobs.drainJobs();
        await waitUntil(
          () =>
            (
              hub.db.prepare('SELECT ended_at FROM launches ORDER BY id DESC LIMIT 1').get() as {
                ended_at: string | null;
              }
            ).ended_at !== null,
        );
        const lRow = hub.db.prepare('SELECT end_reason FROM launches ORDER BY id DESC LIMIT 1').get() as {
          end_reason: string | null;
        };
        assert.equal(lRow.end_reason, 'launch_failed');
        const tRow = hub.db
          .prepare('SELECT state, pause_reasons_json FROM tickets WHERE work_no = ?')
          .get(post.hub.work_no) as { state: string; pause_reasons_json: string };
        assert.equal(tRow.state, 'paused');
        assert.deepEqual(JSON.parse(tRow.pause_reasons_json), ['cli_failure']);
        const unconfCnt = (hub.db.prepare('SELECT COUNT(*) AS c FROM launch_end_unconfirmed').get() as { c: number }).c;
        assert.equal(unconfCnt, 0);
      } finally {
        await orch.close();
        await hub.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-10: 停止要求と終端到着の前後で残存・不明の記録と通知が残り、再起動後も起動と再開を止める', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c10-order-'));
    const dbPath = path.join(tmpDir, 'ledger.db');
    try {
      const { scriptPath, modePath } = createStubLauncherScript(tmpDir);
      const port = createLauncherPort({ executable: process.execPath, fixedArgs: [scriptPath] });
      const clock = new FakeClock();
      const orchTok = 'c10-orch-order';

      // ケースA：launchCli が先（started 後に壊れ、kill-process-group が remaining=3）→ launch_end_unconfirmed が残り再起動後も停止する
      {
        const git = new FakeHubGitPort();
        const launcher = new FakeLauncherPort(git);
        let useRealOnce = true;
        launcher.launchCli = async (req, onFrame): Promise<LaunchCliPortResult> => {
          if (useRealOnce) {
            useRealOnce = false;
            writeFileSync(
              modePath,
              JSON.stringify({
                launchMode: 'started_then_broken',
                killMode: 'killed_3',
                pgid: 42001,
                pgStartedAt: 'Wed Dec 09 01:00:00 2026',
              }),
              'utf8',
            );
            return await port.launchCli(req, onFrame);
          }
          return { ok: true, result: { exit: { type: 'exit', code: 0, signal: null } } };
        };
        const hub = createHub({
          dbPath,
          config: makeTestConfig(),
          orchestratorTokenHash: hashToken(orchTok),
          hubHomeDir: tmpDir,
          launcher,
          git,
          workerRuntime: createTestWorkerRuntime(tmpDir),
          now: clock.now,
        });
        const orch = await connectInMemoryMcp(hub, orchTok, orchTok);
        let workNo = '';
        try {
          const post = await callMcpTool<{ work_no: string }>(orch.client, 'post_contract', {
            idempotency_key: 'c10_a_post',
            project: 'demo',
            requirement: 'C10 order A',
            acceptance: ['ok'],
          });
          if (post.outcome !== 'accepted') throw new Error('post failed');
          workNo = post.hub.work_no;
          await callMcpTool(orch.client, 'propose_roster', {
            idempotency_key: 'c10_a_roster',
            work_no: workNo,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          await hub.jobs.drainJobs();
          await waitUntil(
            () => (hub.db.prepare('SELECT COUNT(*) AS c FROM launch_end_unconfirmed').get() as { c: number }).c > 0,
          );

          const leu = hub.db
            .prepare('SELECT reason, remaining_count, confirmed_at FROM launch_end_unconfirmed')
            .get() as { reason: string; remaining_count: number | null; confirmed_at: string | null } | undefined;
          assert.ok(leu !== undefined);
          assert.equal(leu.reason, 'processes_remaining');
          assert.equal(leu.remaining_count, 3);
          assert.equal(leu.confirmed_at, null);
          const notices = hub.db
            .prepare("SELECT summary FROM posts WHERE kind = 'notice' AND summary LIKE '%プロセス終了確認に失敗%'")
            .all() as Array<{ summary: string }>;
          assert.equal(notices.length, 1);
        } finally {
          await orch.close();
          await hub.close();
        }

        // 再起動後も同じ未確認記録が残り、再開判子も後続起動も止まる
        const git2 = new FakeHubGitPort();
        const launcher2 = new FakeLauncherPort(git2);
        const hub2 = createHub({
          dbPath,
          config: makeTestConfig(),
          orchestratorTokenHash: hashToken(orchTok),
          hubHomeDir: tmpDir,
          launcher: launcher2,
          git: git2,
          workerRuntime: createTestWorkerRuntime(tmpDir),
          now: clock.now,
        });
        try {
          const check = await hub2.stamps.getStampCheck(workNo as `NRK-${string}`);
          assert.equal(check.outcome, 'unchanged');
          if (check.outcome !== 'unchanged') throw new Error('check');
          const resumeRes = await hub2.stamps.submitResume(
            {
              idempotency_key: 'c10_a_resume',
              work_no: workNo as `NRK-${string}`,
              shown_target: {
                state: 'paused',
                last_transition_seq: check.hub.last_transition_seq,
              },
              shown_clones: check.hub.clones,
            },
            { session_ref: 's1' },
          );
          assert.equal(resumeRes.outcome, 'rejected');
          if (resumeRes.outcome === 'rejected') {
            assert.equal(resumeRes.rejection.condition, 'slot_end_unconfirmed');
          }
          // 待機予約があっても枠の起動が起きないこと
          const ticketRow = hub2.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const slotRow = hub2.db
            .prepare("SELECT id FROM roster_slots WHERE phase = 'design' ORDER BY id DESC LIMIT 1")
            .get() as { id: number };
          hub2.db
            .prepare(
              `INSERT INTO launch_reservations (ticket_id, slot_id, phase, roster_version, expected_max_gen, trigger_seq, created_at, status)
               VALUES (?, ?, 'design', 1, 1, ?, ?, 'waiting')`,
            )
            .run(ticketRow.id, slotRow.id, check.hub.last_transition_seq, clock.now());
          hub2.jobs.notifyLaunchScanner();
          await hub2.jobs.drainJobs();
          assert.equal(launcher2.launched.length, 0);
        } finally {
          await hub2.close();
        }
      }

      // ケースB：停止要求が先（kill-process-group が mismatch = unknown）→ 後に launchCli から遅れて exit が届いても unknown と未確認が保たれる
      {
        const dbPathB = path.join(tmpDir, 'ledger-b.db');
        const git = new FakeHubGitPort();
        const launcher = new FakeLauncherPort(git);
        launcher.killProcessGroup = async (req) => {
          writeFileSync(
            modePath,
            JSON.stringify({
              launchMode: 'started_then_broken',
              killMode: 'mismatch',
              pgid: req.pgid,
              pgStartedAt: req.pg_started_at,
            }),
            'utf8',
          );
          return await port.killProcessGroup(req);
        };
        const hub = createHub({
          dbPath: dbPathB,
          config: makeTestConfig(),
          orchestratorTokenHash: hashToken(orchTok),
          hubHomeDir: tmpDir,
          launcher,
          git,
          workerRuntime: createTestWorkerRuntime(tmpDir),
          now: clock.now,
        });
        const orch = await connectInMemoryMcp(hub, orchTok, orchTok);
        try {
          const post = await callMcpTool<{ work_no: string }>(orch.client, 'post_contract', {
            idempotency_key: 'c10_b_post',
            project: 'demo',
            requirement: 'C10 order B',
            acceptance: ['ok'],
          });
          if (post.outcome !== 'accepted') throw new Error('post failed');
          const workNo = post.hub.work_no;
          await callMcpTool(orch.client, 'propose_roster', {
            idempotency_key: 'c10_b_roster',
            work_no: workNo,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          await hub.jobs.drainJobs();
          const rec = launcher.launched[0];
          assert.ok(rec !== undefined);
          await hub.jobs.killLaunch(rec.launchId, 'timeout');
          const leu = hub.db
            .prepare('SELECT reason, confirmed_at FROM launch_end_unconfirmed WHERE launch_id = ?')
            .get(rec.launchId) as { reason: string; confirmed_at: string | null };
          assert.equal(leu.reason, 'cannot_verify');
          assert.equal(leu.confirmed_at, null);
          const lBefore = hub.db.prepare('SELECT end_reason FROM launches WHERE id = ?').get(rec.launchId) as {
            end_reason: string;
          };
          assert.equal(lBefore.end_reason, 'timeout');

          // 遅れて exit が届いても、記録済みの timeout と unknown 未確認は消えない
          rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
          await hub.jobs.drainJobs();
          const lAfter = hub.db.prepare('SELECT end_reason FROM launches WHERE id = ?').get(rec.launchId) as {
            end_reason: string;
          };
          assert.equal(lAfter.end_reason, 'timeout');
          const leuAfter = hub.db
            .prepare('SELECT reason, confirmed_at FROM launch_end_unconfirmed WHERE launch_id = ?')
            .get(rec.launchId) as { reason: string; confirmed_at: string | null };
          assert.equal(leuAfter.reason, 'cannot_verify');
          assert.equal(leuAfter.confirmed_at, null);
        } finally {
          for (const l of launcher.launched) {
            l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
          }
          await orch.close();
          await hub.close();
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Issue 50 2.5 の 6：終了未確認のまま戻らない launch-cli の呼出しが、閉鎖の後もプロセスを止めないこと
describe('Issue 50：閉鎖のときに戻らない launch-cli の呼出しを切り離す', () => {
  // launch-cli は started を返して戻らない。garbage のときは、少し後に壊れた行を送る（口がグループ終了を要求する）。
  // kill-process-group も戻らない。起こした子の PID は pids.txt に1行ずつ残す（後片付け用）
  function writeHangingStub(dir: string, garbage: boolean): { scriptPath: string; pidsPath: string } {
    const scriptPath = path.join(dir, `hang-launcher-${garbage ? 'garbage' : 'plain'}.mjs`);
    const pidsPath = path.join(dir, 'pids.txt');
    writeFileSync(
      scriptPath,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(pidsPath)}, String(process.pid) + '\\n');
const op = process.argv[process.argv.length - 1];
process.stdin.resume();
process.stdin.on('end', () => {
  if (op === 'launch-cli') {
    process.stdout.write(JSON.stringify({ type: 'started', pgid: 999999, pg_started_at: 'Thu Jan  1 00:00:00 2026' }) + '\\n');
    ${garbage ? "setTimeout(() => process.stdout.write('not json\\n'), 300);" : ''}
  }
  setInterval(() => {}, 1000);
});
`,
    );
    chmodSync(scriptPath, 0o755);
    return { scriptPath, pidsPath };
  }

  // 子の Node を起こし、口の launchCli を呼ぶ。started を受けたら印のファイルを書き、release なら切り離す。
  // 時間内に終わったかと、終了コード・シグナルを返す
  async function runDriver(
    dir: string,
    scriptPath: string,
    release: boolean,
    name: string,
    holdMs = 0,
  ): Promise<{ exited: boolean; code: number | null; signal: NodeJS.Signals | null; startedSeen: boolean }> {
    const { spawn } = await import('node:child_process');
    const { existsSync } = await import('node:fs');
    const portUrl = new URL('../../src/hubgit/index.ts', import.meta.url).href;
    const driverPath = path.join(dir, `driver-${name}.mjs`);
    const startedMark = path.join(dir, `started-${name}`);
    writeFileSync(
      driverPath,
      `import { writeFileSync } from 'node:fs';
import { createLauncherPort } from ${JSON.stringify(portUrl)};
const port = createLauncherPort({ executable: process.execPath, fixedArgs: [${JSON.stringify(scriptPath)}] });
const req = ${JSON.stringify(makeCliReq(dir, 1))};
void port.launchCli(req, (f) => {
  if (f.type === 'started') {
    writeFileSync(${JSON.stringify(startedMark)}, 'x');
    ${release ? 'port.releaseOutstanding();' : ''}
  }
});
${holdMs > 0 ? `setTimeout(() => {}, ${holdMs});` : ''}
`,
    );
    const proc = spawn(process.execPath, [driverPath], { stdio: 'ignore' });
    const res = await new Promise<{ exited: boolean; code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve({ exited: false, code: null, signal: null });
        }, 3000);
        proc.on('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ exited: true, code, signal });
        });
      },
    );
    return { ...res, startedSeen: existsSync(startedMark) };
  }

  it('releaseOutstanding の後は、起動係が戻らなくてもプロセスが終わる。呼ばなければ終わらない', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-release-'));
    let pidsPath: string | null = null;
    try {
      const plain = writeHangingStub(dir, false);
      const garbage = writeHangingStub(dir, true);
      pidsPath = plain.pidsPath;

      const kept = await runDriver(dir, plain.scriptPath, false, 'keep');
      assert.equal(kept.startedSeen, true, 'started を受けてから待っている');
      assert.equal(kept.exited, false, '切り離さなければ、戻らない呼出しがプロセスを保つ（直しの前の状態）');

      const released = await runDriver(dir, plain.scriptPath, true, 'release');
      assert.equal(released.startedSeen, true);
      assert.deepEqual([released.exited, released.code, released.signal], [true, 0, null], '切り離せば、正常に終わる');

      // 切り離した後に壊れた行が届き、口がグループ終了を要求して、その要求も戻らない場合
      // （ほかの処理が1秒だけプロセスを保ち、その間に壊れた行が届く）
      const late = await runDriver(dir, garbage.scriptPath, true, 'late', 1000);
      assert.equal(late.startedSeen, true);
      assert.deepEqual([late.exited, late.code, late.signal], [true, 0, null], '後から始めた終了の要求も切り離す');
    } finally {
      if (pidsPath !== null) {
        let text = '';
        try {
          text = readFileSync(pidsPath, 'utf8');
        } catch {
          // 子が起きていない
        }
        for (const line of text.split('\n')) {
          const pid = Number(line);
          if (!Number.isInteger(pid) || pid <= 0) continue;
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // 既に終わっている
          }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
