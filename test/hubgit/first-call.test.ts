import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { openLedger, recordOperationLog } from '../../src/hub/ledger.ts';
import { FIRST_CALL_LIMIT_NOTE, judgeFirstCall, launchOutputMaterials } from '../../src/hubgit/verify/first-call.ts';
import { runPrepare } from '../../src/hubgit/verify/m12-1-prepare.ts';
import { cleanupItems, runCheck } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  claudeStartCheckLine,
  HUB_STOP_UNCONFIRMED_NOTE,
  type M12Io,
  m12Layout,
  newState,
  type PortProbe,
  readState,
  removeResetArtifacts,
  saveEvidence,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';

// Issue 17：J-07a の判定の関数（AC-A9）と、J-07 の組立て・証拠の控え・--check-login（AC-A10）。
// 台帳はメモリ内（AC-A9）か一時フォルダーの中（AC-A10）。待受けを使わず、/opt も使わない

const TEST_PORTS = { mcpPort: 47190, uiPort: 47191 };
// ポートの確かめの代役：どのポートにも接続せず、常に「拒否」を返す。台帳の -wal の待ちも短くする
const NO_NETWORK = { probe: async (): Promise<PortProbe> => 'refused', walWaitMs: 50 } as const;

const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});
function tempRoot(): string {
  const r = mkdtempSync(path.join(os.tmpdir(), 'nrk-i17-'));
  tempRoots.push(r);
  return r;
}

// ---- 台帳の用意 ----

function openTestLedger(file: string): DatabaseSync {
  const db = openLedger(file);
  // 試験は、起動の行だけを置く（チケットなどの外部キーは省く）
  db.exec('PRAGMA foreign_keys = OFF;');
  return db;
}

function addLaunch(db: DatabaseSync, id: number, cli: string, purpose: 'work' | 'answer'): void {
  db.prepare(
    `INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home,
       path_env, clone_id, deadline_at, started_at, purpose)
     VALUES (?, 1, 1, 1, ?, ?, 'u', ?, '[]', '/h', '/p', 1, '2026-12-11T01:00:00.000Z', '2026-12-11T00:00:00.000Z', ?)`,
  ).run(id, id, `hash${id}`, cli, purpose);
}

function addLog(
  db: DatabaseSync,
  launchId: number,
  operation: string,
  result: 'accepted' | 'rejected' | 'unchanged' | 'in_progress',
  category: 'forbidden' | 'invalid_input' | 'precondition' | null = null,
  condition: string | null = null,
  callerKind: 'launch' | 'orchestrator' = 'launch',
): void {
  recordOperationLog(db, {
    at: '2026-12-11T00:00:00.000Z',
    callerKind,
    callerRef: callerKind === 'launch' ? String(launchId) : 'orchestrator',
    operation,
    target: callerKind === 'launch' ? `launch:${launchId}` : null,
    result,
    rejectCategory: category,
    detail: condition === null ? null : { condition },
  });
}

// 3つの CLI を覆う、誤りの無い台帳（codex の作業・codex の回答・copilot の作業）
function coveredLedger(db: DatabaseSync): void {
  addLaunch(db, 1, 'codex', 'work');
  addLaunch(db, 2, 'codex', 'answer');
  addLaunch(db, 3, 'copilot', 'work');
  addLog(db, 1, 'register', 'accepted');
  addLog(db, 1, 'get_board', 'unchanged');
  addLog(db, 2, 'get_board', 'unchanged');
  addLog(db, 2, 'post_message', 'accepted');
  addLog(db, 3, 'register', 'accepted');
}

const CLIS = ['codex', 'copilot'];

describe('Issue 17 AC-A9：J-07a の判定の関数', () => {
  it('AC-A9①：誤り0で、覆いの要件（CLI ごとに組があり、回答の起動に組がある）を満たせば合格', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    const j = judgeFirstCall(db, CLIS);
    assert.equal(j.status, '合格');
    assert.equal(j.errors.length, 0);
    assert.deepEqual(j.missingClis, []);
    assert.equal(j.answerCovered, true);
  });

  it('AC-A9②：組の最初の行が拒否なら、区分によらず不合格とし、起動・道具・区分・条件を返す', () => {
    for (const [category, condition] of [
      ['forbidden', 'orchestrator_scope_forbidden'],
      ['invalid_input', 'invalid_arguments'],
      ['precondition', 'contract_not_claimed'],
    ] as const) {
      const db = openTestLedger(':memory:');
      coveredLedger(db);
      addLaunch(db, 4, 'copilot', 'work');
      addLog(db, 4, 'submit_verdict', 'rejected', category, condition);
      addLog(db, 4, 'submit_verdict', 'accepted');
      const j = judgeFirstCall(db, CLIS);
      assert.equal(j.status, '不合格', category);
      assert.equal(j.errors.length, 1);
      const e = j.errors[0];
      assert.equal(e?.launchId, '4');
      assert.equal(e?.cli, 'copilot');
      assert.equal(e?.tool, 'submit_verdict');
      assert.equal(e?.category, category);
      assert.equal(e?.condition, condition);
      assert.ok(j.lines.join('\n').includes(condition));
    }
  });

  it('AC-A9③：2行目以降の拒否は数えない', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    addLog(db, 1, 'get_board', 'rejected', 'forbidden', 'orchestrator_scope_forbidden');
    addLog(db, 3, 'register', 'rejected', 'invalid_input', 'invalid_arguments');
    const j = judgeFirstCall(db, CLIS);
    assert.equal(j.status, '合格');
    assert.equal(j.errors.length, 0);
  });

  it('AC-A9④：in_progress の行は除く（先に in_progress の行があっても、次の行が最初になる）', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    addLaunch(db, 4, 'codex', 'work');
    addLog(db, 4, 'submit_deliverable', 'in_progress');
    addLog(db, 4, 'submit_deliverable', 'accepted');
    const ok = judgeFirstCall(db, CLIS);
    assert.equal(ok.status, '合格');
    assert.equal(ok.groups.find((g) => g.launchId === '4')?.result, 'accepted');
    // in_progress の行しかない組は、組に数えない
    addLaunch(db, 5, 'codex', 'work');
    addLog(db, 5, 'submit_deliverable', 'in_progress');
    assert.equal(
      judgeFirstCall(db, CLIS).groups.some((g) => g.launchId === '5'),
      false,
    );
  });

  it('AC-A9⑤：誤りが無く、CLI に組が無い、又は回答の起動に組が無ければ未検証。誤りと欠けが両方あれば不合格', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    const missingCli = judgeFirstCall(db, [...CLIS, 'claude']);
    assert.equal(missingCli.status, '未検証');
    assert.deepEqual(missingCli.missingClis, ['claude']);

    const noAnswer = openTestLedger(':memory:');
    addLaunch(noAnswer, 1, 'codex', 'work');
    addLaunch(noAnswer, 3, 'copilot', 'work');
    addLog(noAnswer, 1, 'register', 'accepted');
    addLog(noAnswer, 3, 'register', 'accepted');
    const j2 = judgeFirstCall(noAnswer, CLIS);
    assert.equal(j2.status, '未検証');
    assert.equal(j2.answerCovered, false);

    addLog(noAnswer, 3, 'get_board', 'rejected', 'forbidden', 'orchestrator_scope_forbidden');
    // 組の最初の行は accepted なので、まだ誤りではない。新しい道具の最初の呼出しが拒否なら誤り
    addLog(noAnswer, 3, 'submit_verdict', 'rejected', 'invalid_input', 'invalid_arguments');
    const both = judgeFirstCall(noAnswer, [...CLIS, 'claude']);
    assert.equal(both.status, '不合格');
    assert.ok(both.missingClis.length > 0 && !both.answerCovered);

    // 通しが完走していないとき（completed が false）は、誤りが無ければ未検証、誤りがあれば不合格
    assert.equal(judgeFirstCall(db, CLIS, { completed: false }).status, '未検証');
    assert.equal(judgeFirstCall(noAnswer, CLIS, { completed: false }).status, '不合格');
  });

  it('AC-A9⑥：未知の道具名の行（4.5.5）を、ほかの道具と同じく組として数える', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    addLog(db, 3, 'no_such_tool', 'rejected', 'invalid_input', 'unknown_tool');
    const j = judgeFirstCall(db, CLIS);
    assert.equal(j.status, '不合格');
    const e = j.errors[0];
    assert.equal(e?.tool, 'no_such_tool');
    assert.equal(e?.condition, 'unknown_tool');
  });

  it('AC-A9⑦：最初の行が ticket_locked で、同じ組に後の accepted がある場合は、不合格のまま順序の入れ替わりの疑いを表示する', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    addLog(db, 3, 'submit_verdict', 'rejected', 'precondition', 'ticket_locked');
    addLog(db, 3, 'submit_verdict', 'accepted');
    const j = judgeFirstCall(db, CLIS);
    assert.equal(j.status, '不合格');
    assert.equal(j.groups.find((g) => g.tool === 'submit_verdict')?.reorderSuspect, true);
    assert.ok(j.lines.some((l) => l.includes('順序の入れ替わりの疑い')));
    // 後の accepted が無ければ、疑いは出さない
    const db2 = openTestLedger(':memory:');
    coveredLedger(db2);
    addLog(db2, 3, 'submit_verdict', 'rejected', 'precondition', 'ticket_locked');
    assert.ok(!judgeFirstCall(db2, CLIS).lines.some((l) => l.includes('順序の入れ替わりの疑い')));
  });

  it('AC-A9⑧：結果の表示に、ハブに届かない誤りは拾えない旨の注記が出る', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    const j = judgeFirstCall(db, CLIS);
    assert.ok(j.lines.includes(FIRST_CALL_LIMIT_NOTE));
    assert.match(FIRST_CALL_LIMIT_NOTE, /ハブに届かなかった誤り/);
  });

  it('AC-A9：統括（caller_kind が launch でない行）は対象にしない', () => {
    const db = openTestLedger(':memory:');
    coveredLedger(db);
    addLog(db, 0, 'get_board', 'rejected', 'invalid_input', 'invalid_arguments', 'orchestrator');
    assert.equal(judgeFirstCall(db, CLIS).status, '合格');
  });
});

// ---- AC-A10：J-07 の組立てと控え ----

interface Area {
  root: string;
  home: string;
  layout: ReturnType<typeof m12Layout>;
}

function makeArea(): Area {
  const root = tempRoot();
  const home = path.join(tempRoot(), 'fake-home');
  mkdirSync(home, { recursive: true });
  // 試験用のポート（実際のハブの 47100・47101 などは使わない。待受けも接続もしない）
  const layout = m12Layout(root, TEST_PORTS);
  mkdirSync(layout.M12.hubHome, { recursive: true, mode: 0o700 });
  return { root, home, layout };
}

function fakeIo(yesNo: boolean[] = []): { io: M12Io; out: string[]; err: string[] } {
  const f = { out: [] as string[], err: [] as string[] };
  const answers = [...yesNo];
  return {
    ...f,
    io: {
      out: (t) => f.out.push(...t.split('\n')),
      err: (t) => f.err.push(...t.split('\n')),
      askEnter: async () => {},
      askYesNo: async () => {
        const v = answers.shift();
        if (v === undefined) throw new Error('問いの答えが用意されていません');
        return v;
      },
    },
  };
}

function writeFinishedState(area: Area, stage: '完了' | '止まった', note = '途中'): void {
  const st = newState();
  st.stages['2-9'] =
    stage === '完了'
      ? { status: '完了', at: '2026-12-11T00:00:00.000Z' }
      : { status: '止まった', at: '2026-12-11T00:00:00.000Z', note };
  st.workNo = 'NRK-0001';
  writeState(area.layout.FILES.state, st);
}

// 完了（done）のチケットを1件置く（3本目が停止を引き受ける条件の、台帳の状態）
function addDoneTicket(db: DatabaseSync, workNo: string): void {
  db.prepare(
    "INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at) VALUES (1,'p','/r','main','trial','s','s@example.invalid','2026-12-11T00:00:00.000Z')",
  ).run();
  db.prepare(
    `INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, last_transition_seq, created_at, updated_at)
     VALUES (1, 1, 1, ?, 'r', '[]', 'main', 'w', 'orchestrator', 'done', 'normal', 1, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')`,
  ).run(workNo);
}

function writeLedger(area: Area, fill: (db: DatabaseSync) => void): void {
  const db = openTestLedger(area.layout.FILES.ledger);
  try {
    fill(db);
  } finally {
    db.close();
  }
}

const NOW = () => new Date('2026-12-11T01:02:03.000Z');

describe('Issue 17 AC-A10：J-07 の組立てと控え', () => {
  it('AC-A10①：結果ファイルの J-07 が、J-07a の判定と同じ値になる（合格・不合格）', async () => {
    for (const withError of [false, true]) {
      const area = makeArea();
      writeFinishedState(area, '完了');
      writeLedger(area, (db) => {
        coveredLedger(db);
        if (withError) addLog(db, 3, 'submit_verdict', 'rejected', 'invalid_input', 'invalid_arguments');
      });
      const fake = fakeIo([false]);
      await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io, evidenceHome: area.home, now: NOW });
      const state = readState(area.layout.FILES.state);
      assert.ok(state !== null);
      const want = withError ? '不合格' : '合格';
      assert.equal(state.items['J-07']?.status, want);
      assert.equal(state.firstCall?.j07a.status, want);
      assert.ok(fake.out.some((l) => l.startsWith(`J-07\t${want}\t`)));
      assert.ok(fake.out.includes(FIRST_CALL_LIMIT_NOTE));
    }
  });

  it('AC-A10②：2本目が止まった結果ファイルでは、誤りがあれば J-07 は不合格、無ければ未検証。ほかの J は未実行のまま（通常の入口と --cleanup-only の両方）', async () => {
    for (const argv of [[], ['--cleanup-only']]) {
      for (const withError of [false, true]) {
        const area = makeArea();
        writeFinishedState(area, '止まった');
        writeLedger(area, (db) => {
          coveredLedger(db);
          if (withError) addLog(db, 1, 'claim_contract', 'rejected', 'precondition', 'x');
        });
        const fake = fakeIo();
        const code = await runCheck({
          ...NO_NETWORK,
          layout: area.layout,
          argv,
          io: fake.io,
          evidenceHome: area.home,
          now: NOW,
        });
        assert.equal(code, 1);
        const state = readState(area.layout.FILES.state);
        assert.ok(state !== null);
        assert.equal(state.items['J-07']?.status, withError ? '不合格' : '未検証', argv.join(' '));
        for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06']) {
          const st = state.items[id]?.status;
          assert.ok(st === undefined || st === '未実行', `${id} は未実行のまま`);
        }
        assert.equal(state.finished, false);
      }
    }
  });

  it('AC-A10②（例外の経路）：2本目の最後の段が「ハブの停止を確かめられませんでした」で止まり、3本目が停止を確かめて判定へ進んだ場合は、止まった扱いにならず、J-07 は通常の判定になる', async () => {
    const cases: Array<{ label: string; want: string; fill: (db: DatabaseSync) => void }> = [
      { label: '誤りが無く覆いを満たす', want: '合格', fill: coveredLedger },
      {
        label: '覆いに欠けがある（回答の起動の組が無い）',
        want: '未検証',
        fill: (db) => {
          addLaunch(db, 1, 'codex', 'work');
          addLaunch(db, 3, 'copilot', 'work');
          addLog(db, 1, 'register', 'accepted');
          addLog(db, 3, 'register', 'accepted');
        },
      },
      {
        label: '誤りがある',
        want: '不合格',
        fill: (db) => {
          coveredLedger(db);
          addLog(db, 3, 'submit_verdict', 'rejected', 'invalid_input', 'invalid_arguments');
        },
      },
    ];
    for (const c of cases) {
      const area = makeArea();
      writeFinishedState(area, '止まった', HUB_STOP_UNCONFIRMED_NOTE);
      writeLedger(area, (db) => {
        addDoneTicket(db, 'NRK-0001');
        c.fill(db);
      });
      const fake = fakeIo([false]);
      await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io, evidenceHome: area.home, now: NOW });
      const state = readState(area.layout.FILES.state);
      assert.ok(state !== null);
      // 判定へ進んだ（止まった扱いではない）
      assert.ok(
        fake.out.some((l) => l.includes('判定へ進みます')),
        c.label,
      );
      assert.ok(
        fake.out.some((l) => l.startsWith('J-01\t')),
        c.label,
      );
      assert.equal(state.finished, true, c.label);
      assert.match(state.stages['2-9']?.acceptedByCheck ?? '', /判定へ進みます/);
      // J-07 は通常の判定（completed が true）
      assert.equal(state.items['J-07']?.status, c.want, c.label);
      assert.ok(!(state.items['J-07']?.summary ?? '').includes('最後まで進んでいない'), c.label);
    }
  });

  it('AC-A10②：完走して J-07 が合格又は不合格で記録された後に --cleanup-only を流しても、J-07 と firstCall の判定は上書きされない（控えは写す）', async () => {
    for (const withError of [false, true]) {
      const area = makeArea();
      writeFinishedState(area, '完了');
      writeLedger(area, (db) => {
        coveredLedger(db);
        if (withError) addLog(db, 3, 'submit_verdict', 'rejected', 'invalid_input', 'invalid_arguments');
      });
      await runCheck({
        ...NO_NETWORK,
        layout: area.layout,
        argv: [],
        io: fakeIo([false]).io,
        evidenceHome: area.home,
        now: NOW,
      });
      const before = readState(area.layout.FILES.state);
      const want = withError ? '不合格' : '合格';
      assert.equal(before?.items['J-07']?.status, want);

      const fake = fakeIo();
      const code = await runCheck({
        ...NO_NETWORK,
        layout: area.layout,
        argv: ['--cleanup-only'],
        io: fake.io,
        evidenceHome: area.home,
        now: () => new Date('2026-12-11T02:00:00.000Z'),
      });
      assert.equal(code, 1);
      const after = readState(area.layout.FILES.state);
      assert.deepEqual(after?.items['J-07'], before?.items['J-07']);
      assert.deepEqual(after?.firstCall, before?.firstCall);
      assert.equal(after?.items['J-07']?.status, want);
      assert.ok(fake.out.some((l) => l.startsWith(`J-07\t${want}\t`) && l.includes('上書きしません')));
      // 控えは、今までどおり写す（2回目の控えが別の場所にできる）
      assert.ok(fake.out.some((l) => l.startsWith('証拠の控え：')));
    }
  });

  it('AC-A10③：控えの関数が、結果ファイル・台帳・launch-output/・hub.log を写し、その後の --reset 相当の消去で控えが残る', () => {
    const area = makeArea();
    const { FILES, M12 } = area.layout;
    writeFinishedState(area, '完了');
    writeLedger(area, coveredLedger);
    mkdirSync(path.join(M12.hubHome, 'launch-output'), { recursive: true });
    writeFileSync(path.join(M12.hubHome, 'launch-output', '1.log'), 'x\n');
    writeFileSync(FILES.hubLog, 'ハブのログ\n');
    const dir = saveEvidence(area.layout, { home: area.home, now: NOW() });
    for (const rel of ['verify-m12-state.json', 'ledger.db', 'launch-output/1.log', 'hub.log']) {
      assert.ok(existsSync(path.join(dir, rel)), `${rel} を写す`);
      if (rel.includes('/') === false) assert.equal(statSync(path.join(dir, rel)).mode & 0o777, 0o600, rel);
    }
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, 'launch-output')).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, 'launch-output', '1.log')).mode & 0o777, 0o600);
    // 写した台帳が、元と同じ起動の行を持つ
    const copied = openLedger(path.join(dir, 'ledger.db'));
    try {
      assert.equal((copied.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n, 3);
    } finally {
      copied.close();
    }
    // --reset 相当の消去（名前で限ったものを消す）の後も、控えは残る
    removeResetArtifacts(area.layout);
    assert.ok(!existsSync(FILES.ledger) && !existsSync(FILES.hubLog));
    for (const rel of ['verify-m12-state.json', 'ledger.db', 'launch-output/1.log', 'hub.log']) {
      assert.ok(existsSync(path.join(dir, rel)), `消去の後も ${rel} が残る`);
    }
    // 同じ日時でも、控えの場所は上書きしない
    const dir2 = saveEvidence(area.layout, { home: area.home, now: NOW() });
    assert.notEqual(dir2, dir);
    assert.ok(existsSync(dir));
  });

  it('AC-A10④：結果ファイルの J-07b の材料に、起動ごとの出力の有無・省略の行の有無・保存の失敗の有無が並ぶ（保存の失敗の行を置くと「あり」）', async () => {
    const area = makeArea();
    const { FILES, M12 } = area.layout;
    writeFinishedState(area, '完了');
    writeLedger(area, coveredLedger);
    mkdirSync(path.join(M12.hubHome, 'launch-output'), { recursive: true });
    writeFileSync(path.join(M12.hubHome, 'launch-output', '1.log'), '先頭\n… 100 バイト省略 …\n末尾\n');
    writeFileSync(path.join(M12.hubHome, 'launch-output', '2.log'), '全部\n');
    writeFileSync(FILES.hubLog, '起動 3 の出力の保存に失敗しました（ENOSPC）。以後は保存しません\n');
    const fake = fakeIo([false]);
    await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io, evidenceHome: area.home, now: NOW });
    const state = readState(FILES.state);
    const material = state?.firstCall?.material ?? [];
    assert.equal(material.length, 3);
    const byId = new Map(material.map((m) => [m.launchId, m]));
    assert.deepEqual(
      [byId.get(1)?.outputExists, byId.get(1)?.omissionLine, byId.get(1)?.saveFailed],
      [true, true, false],
    );
    assert.deepEqual(
      [byId.get(2)?.outputExists, byId.get(2)?.omissionLine, byId.get(2)?.saveFailed],
      [true, false, false],
    );
    assert.deepEqual(
      [byId.get(3)?.outputExists, byId.get(3)?.omissionLine, byId.get(3)?.saveFailed],
      [false, false, true],
    );
    assert.ok(fake.out.some((l) => l.startsWith('起動3\t') && l.includes('保存の失敗=あり')));
    // 控えの結果ファイルにも、材料が入っている
    const evidence = state?.firstCall?.evidence;
    assert.ok(evidence?.startsWith('~/.noraneko-verify/evidence/m12-'));
    // 部品の関数でも同じ
    const direct = launchOutputMaterials([{ id: 1, cli: 'codex', purpose: 'work' }], path.join(M12.hubHome));
    assert.equal(direct[0]?.outputExists, true);
  });

  it('AC-A10⑤：--check-login が、m12 の結果ファイルを作らず、試行の行（( umask 077; sudo で始まり、実行ファイルを単一引用符で囲む）を出す。単一引用符があれば、行を出さず終了コード1（Issue 45 の AC-6）', async () => {
    const area = makeArea();
    const { M12, FILES } = area.layout;
    mkdirSync(M12.installDir, { recursive: true });
    const writeConfig = (exe: string) =>
      writeFileSync(M12.launcherConfig, `${JSON.stringify({ clis: { claude: { executable: exe } } })}\n`);
    writeConfig('/usr/local/bin/claude');
    // 監督が行を流した代わりに、記録（exit=0）を置く io
    const fake = fakeIo();
    const base = fake.io;
    const io: M12Io = {
      ...base,
      askEnter: async () => {
        const last = [...fake.out].reverse().find((l) => l.startsWith('( umask 077; sudo '));
        const m = /^.*>'([^']+)\/try-(\d+)\.exit'; printf/.exec(last ?? '');
        if (m?.[1] !== undefined && m[2] !== undefined) {
          writeFileSync(path.join(m[1], `try-${m[2]}.exit`), 'exit=0 at=2026-12-12T09:33:00Z\n');
        }
      },
    };
    const code = await runPrepare({ layout: area.layout, argv: ['--check-login'], io, home: area.home, now: NOW });
    assert.equal(code, 0);
    assert.ok(!existsSync(FILES.state), '結果ファイルを作らない');
    const lines = fake.out.filter((l) => l.startsWith('( umask 077; sudo '));
    assert.equal(lines.length, 1);
    assert.ok(lines[0]?.startsWith("( umask 077; sudo -u noraneko-worker -H /bin/sh -c '"));
    assert.ok(lines[0]?.includes("sh '/usr/local/bin/claude' >'"));
    assert.equal(claudeStartCheckLine('u', "/a/b'c", '/t', 1), null);

    writeConfig("/usr/local/bin/cl'aude");
    const quoted = fakeIo();
    const code2 = await runPrepare({
      layout: area.layout,
      argv: ['--check-login'],
      io: quoted.io,
      home: area.home,
      now: NOW,
    });
    assert.equal(code2, 1);
    assert.ok(!quoted.out.some((l) => l.includes("sudo -u noraneko-worker -H /bin/sh -c 'cd / ||")));
    assert.ok(!existsSync(FILES.state));

    // ほかの引数とは一緒に指定できない
    await assert.rejects(
      runPrepare({ layout: area.layout, argv: ['--check-login', '--reset'], io: fakeIo().io, home: area.home }),
      /ほかの引数/,
    );
  });

  it('AC-A10⑥：控えの場所が、試験用の領域のどの下にも無く、片付けの行と --reset の消す対象に入っていない。控えには hub.log が含まれる', () => {
    const area = makeArea();
    const { M12, FILES } = area.layout;
    writeFinishedState(area, '完了');
    writeLedger(area, coveredLedger);
    writeFileSync(FILES.hubLog, 'log\n');
    const dir = saveEvidence(area.layout, { home: area.home, now: NOW() });
    assert.ok(existsSync(path.join(dir, 'hub.log')));
    const under = (parent: string) => dir === parent || dir.startsWith(`${parent}${path.sep}`);
    for (const parent of [M12.hubHome, M12.testRepo, M12.testMirror, M12.workRoot]) {
      assert.ok(!under(parent), `${parent} の下ではない`);
    }
    for (const restorable of [true, false]) {
      for (const line of cleanupItems(area.layout, restorable)) {
        assert.ok(!line.includes(dir) && !line.includes('.noraneko-verify'), `片付けの行の対象ではない: ${line}`);
      }
    }
    for (const f of area.layout.resetFiles) assert.ok(!f.startsWith(dir) && !dir.startsWith(f));
    assert.ok(!dir.startsWith(M12.hubHome));
  });

  it('AC-A10：控えのホームが渡されないとき（試験）は、控えを写さず、判定は変わらない', async () => {
    const area = makeArea();
    writeFinishedState(area, '完了');
    writeLedger(area, coveredLedger);
    const fake = fakeIo([false]);
    await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io });
    assert.ok(!fake.out.some((l) => l.startsWith('証拠の控え')));
    assert.ok(!existsSync(path.join(area.home, '.noraneko-verify')));
  });
});

// ---- Issue 40：3本目の J-08・J-08x の組立て ----

describe('Issue 40：3本目の J-08・J-08x', () => {
  function addBriefLog(db: DatabaseSync, launchId: number, operation: string, detail: Record<string, unknown> | null) {
    recordOperationLog(db, {
      at: '2026-12-11T00:00:00.000Z',
      callerKind: 'launch',
      callerRef: String(launchId),
      operation,
      target: `launch:${launchId}`,
      result: 'accepted',
      rejectCategory: null,
      detail,
    });
  }

  it('完走した通し：載せそこねがあれば J-08 は不合格、無ければ不合格にならない。J-08x は常に未検証', async () => {
    for (const missed of [false, true]) {
      const area = makeArea();
      writeFinishedState(area, '完了');
      writeLedger(area, (db) => {
        coveredLedger(db);
        addBriefLog(db, 1, 'claim_contract', missed ? { brief_omitted: 'not_found' } : { brief_attached: 100 });
        addBriefLog(db, 2, 'get_board', { brief_attached: 100 });
        addBriefLog(db, 3, 'claim_contract', { brief_attached: 100 });
      });
      const fake = fakeIo([false]);
      await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io, evidenceHome: area.home, now: NOW });
      const state = readState(area.layout.FILES.state);
      assert.ok(state !== null);
      // 載せそこねが無ければ、不合格にならない（充てた CLI の覆いの欠けがあれば未検証）
      if (missed) assert.equal(state.items['J-08']?.status, '不合格');
      else assert.notEqual(state.items['J-08']?.status, '不合格');
      assert.equal(state.items['J-08x']?.status, '未検証');
      assert.ok(fake.out.some((l) => l.startsWith('J-08\t')));
      assert.ok(fake.out.some((l) => l.startsWith('J-08x\t未検証\t')));
    }
  });

  it('途中で止まった通しでも、台帳を読めれば J-08 を判定する。--cleanup-only では J-08 は未実行、J-08x は未検証', async () => {
    const stopped = makeArea();
    writeFinishedState(stopped, '止まった');
    writeLedger(stopped, (db) => {
      coveredLedger(db);
      addBriefLog(db, 1, 'claim_contract', { brief_omitted: 'not_found' });
    });
    const fake1 = fakeIo();
    await runCheck({
      ...NO_NETWORK,
      layout: stopped.layout,
      argv: [],
      io: fake1.io,
      evidenceHome: stopped.home,
      now: NOW,
    });
    const s1 = readState(stopped.layout.FILES.state);
    assert.equal(s1?.items['J-08']?.status, '不合格');
    assert.equal(s1?.items['J-08x']?.status, '未検証');

    const only = makeArea();
    writeFinishedState(only, '完了');
    writeLedger(only, (db) => {
      coveredLedger(db);
      addBriefLog(db, 1, 'claim_contract', { brief_attached: 100 });
    });
    const fake2 = fakeIo();
    await runCheck({
      ...NO_NETWORK,
      layout: only.layout,
      argv: ['--cleanup-only'],
      io: fake2.io,
      evidenceHome: only.home,
      now: NOW,
    });
    const s2 = readState(only.layout.FILES.state);
    assert.equal(s2?.items['J-08']?.status, '未実行');
    assert.equal(s2?.items['J-08x']?.status, '未検証');
  });
});
