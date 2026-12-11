import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { BRIEF_CLIS, judgeBriefRead, judgeBriefReadAll } from '../../src/hubgit/verify/brief-read.ts';
import { type ItemRecord, tally } from '../../src/hubgit/verify/m12-common.ts';

// Issue 40 AC-6：J-08・J-08x の判定関数（手作りの台帳の行で）

interface LaunchSeed {
  id: number;
  cli: string;
  purpose: 'work' | 'answer';
}
interface LogSeed {
  launch: number;
  operation: 'claim_contract' | 'get_board';
  result: 'accepted' | 'unchanged' | 'rejected';
  detail?: Record<string, unknown> | null;
}

function ledger(launches: LaunchSeed[], logs: LogSeed[]): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE launches (id INTEGER PRIMARY KEY, cli TEXT NOT NULL, purpose TEXT NOT NULL)');
  db.exec(
    'CREATE TABLE operation_log (id INTEGER PRIMARY KEY, caller_kind TEXT, caller_ref TEXT, operation TEXT, result TEXT, detail TEXT)',
  );
  for (const l of launches) db.prepare('INSERT INTO launches VALUES (?, ?, ?)').run(l.id, l.cli, l.purpose);
  for (const r of logs) {
    db.prepare(
      "INSERT INTO operation_log (caller_kind, caller_ref, operation, result, detail) VALUES ('launch', ?, ?, ?, ?)",
    ).run(
      String(r.launch),
      r.operation,
      r.result,
      r.detail === undefined || r.detail === null ? null : JSON.stringify(r.detail),
    );
  }
  return db;
}

const LAUNCHES: LaunchSeed[] = [
  { id: 1, cli: 'claude', purpose: 'work' },
  { id: 2, cli: 'codex', purpose: 'work' },
  { id: 3, cli: 'claude', purpose: 'answer' },
];
const ATTACHED = { brief_attached: 120 };
const FULL_LOGS: LogSeed[] = [
  { launch: 1, operation: 'claim_contract', result: 'accepted', detail: ATTACHED },
  { launch: 2, operation: 'claim_contract', result: 'accepted', detail: ATTACHED },
  { launch: 3, operation: 'get_board', result: 'unchanged', detail: ATTACHED },
];

describe('Issue 40 AC-6：J-08 の判定', () => {
  it('合格：充てた CLI ごとに載せた起動があり、回答の起動にも載せたものがある', () => {
    const j = judgeBriefRead(ledger(LAUNCHES, FULL_LOGS), ['claude', 'codex']);
    assert.equal(j.status, '合格');
    assert.deepEqual(
      j.launches.map((x) => x.result),
      ['載せた', '載せた', '載せた'],
    );
  });

  it('不合格：受理されたのに印が無い（brief_omitted を含む）起動が1件でもある', () => {
    for (const detail of [{ brief_omitted: 'not_found' }, { brief_omitted: 'too_large' }]) {
      const logs: LogSeed[] = [
        { launch: 1, operation: 'claim_contract', result: 'accepted', detail },
        ...FULL_LOGS.slice(1),
      ];
      const j = judgeBriefRead(ledger(LAUNCHES, logs), ['claude', 'codex']);
      assert.equal(j.status, '不合格');
      assert.equal(j.missed.length, 1);
      assert.equal(j.missed[0]?.launchId, 1);
    }
  });

  it('未検証：載せそこねは無いが、CLI の欠け、又は回答の起動の欠けがある', () => {
    // CLI の欠け（codex の起動が受理されていない）
    const noCodex = judgeBriefRead(
      ledger(LAUNCHES, [
        FULL_LOGS[0] as LogSeed,
        FULL_LOGS[2] as LogSeed,
        { launch: 2, operation: 'claim_contract', result: 'rejected' },
      ]),
      ['claude', 'codex'],
    );
    assert.equal(noCodex.status, '未検証');
    assert.deepEqual(noCodex.missingClis, ['codex']);
    assert.equal(noCodex.launches[1]?.result, '覆えない');
    // 回答の起動の欠け
    const noAnswer = judgeBriefRead(ledger(LAUNCHES, FULL_LOGS.slice(0, 2)), ['claude', 'codex']);
    assert.equal(noAnswer.status, '未検証');
    assert.equal(noAnswer.answerCovered, false);
  });

  it('4.4 の⑤（失効した識別子の記録済みの返し直し）の行は、載せそこねに数えない', () => {
    const logs: LogSeed[] = [
      ...FULL_LOGS,
      { launch: 1, operation: 'claim_contract', result: 'accepted', detail: { cached: true, revoked_lookup: true } },
    ];
    const j = judgeBriefRead(ledger(LAUNCHES, logs), ['claude', 'codex']);
    assert.equal(j.status, '合格');
    // 印の行が無く、⑤の行だけのときも、載せそこねではなく覆えない
    const only5 = judgeBriefRead(
      ledger(LAUNCHES.slice(0, 1), [
        { launch: 1, operation: 'claim_contract', result: 'accepted', detail: { cached: true, revoked_lookup: true } },
      ]),
      ['claude'],
    );
    assert.equal(only5.launches[0]?.result, '覆えない');
    assert.equal(only5.missed.length, 0);
  });
});

describe('Issue 40：J-08 は依頼票を付ける対象でない行を数えない', () => {
  it('回答の起動の get_board が scope=my_queue だけ（detail が null）なら、載せそこねではなく覆えない', () => {
    const logs: LogSeed[] = [
      { launch: 1, operation: 'claim_contract', result: 'accepted', detail: ATTACHED },
      { launch: 2, operation: 'claim_contract', result: 'accepted', detail: ATTACHED },
      { launch: 3, operation: 'get_board', result: 'unchanged', detail: null },
    ];
    const j = judgeBriefRead(ledger(LAUNCHES, logs), ['claude', 'codex']);
    assert.equal(j.launches[2]?.result, '覆えない');
    assert.equal(j.missed.length, 0);
    assert.equal(j.status, '未検証');
  });
});

describe('Issue 40：作業の起動の claim_contract は印が無くても数える', () => {
  it('claim_contract が accepted で detail=null なら、載せそこね・不合格', () => {
    const logs: LogSeed[] = [
      { launch: 1, operation: 'claim_contract', result: 'accepted', detail: null },
      { launch: 2, operation: 'claim_contract', result: 'accepted', detail: ATTACHED },
      { launch: 3, operation: 'get_board', result: 'unchanged', detail: ATTACHED },
    ];
    const j = judgeBriefRead(ledger(LAUNCHES, logs), ['claude', 'codex']);
    assert.equal(j.launches[0]?.result, '載せそこね');
    assert.equal(j.status, '不合格');
  });
});

describe('Issue 40 AC-6：J-08x と集計', () => {
  it('J-08x は、4つの CLI の J-08 がすべて載せた場合を含め、どの入力でも未検証を返す', () => {
    const four: LaunchSeed[] = BRIEF_CLIS.map((cli, i) => ({ id: i + 1, cli, purpose: 'work' }));
    const logs: LogSeed[] = four.map((l) => ({
      launch: l.id,
      operation: 'claim_contract',
      result: 'accepted',
      detail: ATTACHED,
    }));
    const all = judgeBriefRead(
      ledger(
        [...four, { id: 9, cli: 'claude', purpose: 'answer' }],
        [...logs, { launch: 9, operation: 'get_board', result: 'unchanged', detail: ATTACHED }],
      ),
      [...BRIEF_CLIS],
    );
    assert.equal(all.status, '合格');
    assert.equal(judgeBriefReadAll(all).status, '未検証');
    assert.equal(judgeBriefReadAll(judgeBriefRead(ledger(LAUNCHES, FULL_LOGS), ['claude', 'codex'])).status, '未検証');
    assert.equal(judgeBriefReadAll(judgeBriefRead(ledger(LAUNCHES, []), ['claude'])).status, '未検証');
    assert.equal(judgeBriefReadAll(null).status, '未検証');
    // CLI ごとの J-08 の結果の一覧を添える
    assert.ok(judgeBriefReadAll(all).summary.includes('agy=載せた'));
  });

  it('未検証と未実行は tally で合格に数えられない', () => {
    const items: Record<string, ItemRecord> = {
      'J-08': { status: '未検証', summary: '' },
      'J-08x': { status: '未検証', summary: '' },
      'J-09': { status: '未実行', summary: '' },
      'J-10': { status: '合格', summary: '' },
    };
    assert.deepEqual(tally(items), { pass: 1, fail: 0, notRun: 3 });
  });
});
