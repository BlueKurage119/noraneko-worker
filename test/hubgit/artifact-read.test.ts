import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { openLedger, recordOperationLog } from '../../src/hub/ledger.ts';
import {
  type ArtifactReadJudgement,
  gitCatFileReader,
  judgeArtifactGit,
  judgeArtifactRead,
  type ReadBlob,
} from '../../src/hubgit/verify/artifact-read.ts';
import { j09Items, judgeJ09, judgeJ10, runCheck } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  type ItemRecord,
  type M12Io,
  m12Layout,
  newState,
  type PortProbe,
  readState,
  tally,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';

// Issue 18 AC-A8：J-09・J-10 の判定関数（手作りの台帳の行で）と、3本目への組込み。待受けを使わず、/opt も使わない

const AT = '2026-12-12T00:00:00.000Z';
const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);
const DOC = 'docs/design/issue-18.md';
const BODY = '# 設計書\n本文\n';
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const BODY_SHA = sha(BODY);

const tempRoots: string[] = [];
after(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});
function tempRoot(): string {
  const r = mkdtempSync(path.join(os.tmpdir(), 'nrk-i18v-'));
  tempRoots.push(r);
  return r;
}

// ---- 台帳の用意（外部キーを切って、判定に要る行だけを置く） ----

function ledger(file = ':memory:', workNos: string[] = ['NRK-0001']): DatabaseSync {
  const db = openLedger(file);
  db.exec('PRAGMA foreign_keys = OFF;');
  db.prepare(
    "INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at) VALUES (1,'p','/r','main','trial','s','s@example.invalid',?)",
  ).run(AT);
  workNos.forEach((w, i) => {
    db.prepare(
      `INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, last_transition_seq, created_at, updated_at)
       VALUES (?, 1, ?, ?, 'r', '[]', 'main', 'w', 'orchestrator', 'done', 'normal', 1, ?, ?)`,
    ).run(i + 1, i + 1, w, AT, AT);
  });
  return db;
}

const ticketId = (db: DatabaseSync, workNo: string) =>
  (db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number }).id;

// 承認依頼の受理：approval_requests の行と、初回の受理の行
function approve(db: DatabaseSync, o: { workNo?: string; commit?: string; path?: string; log?: boolean } = {}): number {
  const workNo = o.workNo ?? 'NRK-0001';
  db.prepare(
    "INSERT INTO approval_requests (ticket_id, design_commit, design_doc_path, key_points, deferred_points, created_by, created_at) VALUES (?, ?, ?, 'k', 'd', 'orchestrator', ?)",
  ).run(ticketId(db, workNo), o.commit ?? C1, o.path ?? DOC, AT);
  if (o.log === false) return 0;
  return recordOperationLog(db, {
    at: AT,
    callerKind: 'orchestrator',
    callerRef: 'orchestrator',
    operation: 'submit_approval_request',
    target: workNo,
    result: 'accepted',
    rejectCategory: null,
    detail: null,
  });
}

// 同じ冪等キーの返し直しの行
function replay(db: DatabaseSync, workNo = 'NRK-0001'): number {
  return recordOperationLog(db, {
    at: AT,
    callerKind: 'orchestrator',
    callerRef: 'orchestrator',
    operation: 'submit_approval_request',
    target: workNo,
    result: 'accepted',
    rejectCategory: null,
    detail: { cached: true },
  });
}

function read(
  db: DatabaseSync,
  o: {
    workNo?: string | null;
    commit?: string;
    path?: string;
    ok?: boolean;
    truncated?: boolean;
    sha256?: string;
    caller?: 'orchestrator' | 'launch';
  } = {},
): number {
  const ok = o.ok ?? true;
  return recordOperationLog(db, {
    at: AT,
    callerKind: o.caller ?? 'orchestrator',
    callerRef: 'orchestrator',
    operation: 'read_deliverable',
    target: o.workNo === undefined ? 'NRK-0001' : o.workNo,
    result: ok ? 'unchanged' : 'rejected',
    rejectCategory: ok ? null : 'invalid_input',
    detail: ok
      ? {
          commit: o.commit ?? C1,
          path: o.path ?? DOC,
          delivery_id: 1,
          phase: 'design',
          bytes: 10,
          returned_bytes: 10,
          truncated: o.truncated ?? false,
          sha256: o.sha256 ?? BODY_SHA,
        }
      : { condition: 'invalid_work_no' },
  });
}

describe('Issue 18 AC-A8：J-09 の判定', () => {
  it('AC-A8 J-09：合格（承認依頼の前に、同じ版・同じパスの全文を載せた）。作業番号を渡さなくても判定できる', () => {
    const db = ledger();
    read(db);
    approve(db);
    const j = judgeArtifactRead(db);
    assert.equal(j.status, '合格');
    assert.equal(j.requests[0]?.result, '載せた');
    assert.equal(j.requests[0]?.marks.length, 1);
  });

  it('AC-A8 J-09：不合格（道具を使っていない）。承認依頼の後の読取りだけでは、印に数えない', () => {
    const none = ledger();
    approve(none);
    assert.equal(judgeArtifactRead(none).status, '不合格');
    assert.equal(judgeArtifactRead(none).requests[0]?.result, '道具を使っていない');

    const after = ledger();
    approve(after);
    read(after);
    const j = judgeArtifactRead(after);
    assert.equal(j.status, '不合格');
    assert.equal(j.requests[0]?.marks.length, 0);
    assert.equal(j.requests[0]?.attempts, 0);
  });

  it('AC-A8 J-09：別の版・別のパスの読取りは印に数えない（試みの行には数える。未検証）', () => {
    for (const other of [{ commit: C2 }, { path: 'docs/other.md' }]) {
      const db = ledger();
      read(db, other);
      approve(db);
      const j = judgeArtifactRead(db);
      assert.equal(j.requests[0]?.marks.length, 0);
      assert.equal(j.requests[0]?.result, '道具では読めていない');
      assert.equal(j.status, '未検証');
    }
  });

  it('AC-A8 J-09：未検証（切られた）。印の中に全文のものが1つでもあれば「載せた」', () => {
    const cut = ledger();
    read(cut, { truncated: true });
    approve(cut);
    const j = judgeArtifactRead(cut);
    assert.equal(j.requests[0]?.result, '切られた');
    assert.equal(j.status, '未検証');

    const mixed = ledger();
    read(mixed, { truncated: true });
    read(mixed, { truncated: false });
    approve(mixed);
    assert.equal(judgeArtifactRead(mixed).status, '合格');
  });

  it('AC-A8 J-09：未検証（道具では読めていない）。早い段の拒否の行（target が NULL）を試みの行に数える', () => {
    const rejected = ledger();
    read(rejected, { ok: false });
    approve(rejected);
    assert.equal(judgeArtifactRead(rejected).requests[0]?.result, '道具では読めていない');
    assert.equal(judgeArtifactRead(rejected).status, '未検証');

    const early = ledger();
    read(early, { workNo: null, ok: false });
    approve(early);
    const j = judgeArtifactRead(early);
    assert.equal(j.requests[0]?.attempts, 1);
    assert.equal(j.requests[0]?.result, '道具では読めていない');
    assert.equal(j.status, '未検証');

    // 担当（launch）の行は数えない
    const assignee = ledger();
    read(assignee, { caller: 'launch' });
    approve(assignee);
    assert.equal(judgeArtifactRead(assignee).status, '不合格');
  });

  it('AC-A8 J-09：未検証（承認依頼が無い／記録を結べない）', () => {
    const empty = ledger();
    read(empty);
    const e = judgeArtifactRead(empty);
    assert.equal(e.status, '未検証');
    assert.equal(e.requests.length, 0);

    // approval_requests の行だけがあり、受理の行が無い
    const unlinked = ledger();
    read(unlinked);
    approve(unlinked, { log: false });
    const u = judgeArtifactRead(unlinked);
    assert.equal(u.status, '未検証');
    assert.deepEqual(u.unlinked, ['NRK-0001']);
  });

  it('AC-A8 J-09：初回の受理の行（detail が NULL）を承認依頼に数え、返し直し（detail.cached）の行は数えない', () => {
    const db = ledger();
    read(db);
    approve(db);
    replay(db);
    replay(db);
    const j = judgeArtifactRead(db);
    assert.equal(j.status, '合格');
    assert.equal(j.requests.length, 1);
    // 返し直しの行を数えると、件数が合わず結べないはず（数えていないことの確認）
    const only = ledger();
    read(only);
    approve(only, { log: false });
    replay(only);
    assert.equal(judgeArtifactRead(only).status, '未検証');
  });

  it('AC-A8 J-09：1つ前の承認依頼の受理より前の試みの行は、後の承認依頼の試みに数えない', () => {
    // 1回目：C1 を載せて承認依頼。2回目：別の版 C2 の承認依頼だが、道具を使っていない
    const db = ledger();
    read(db, { workNo: null, ok: false });
    read(db);
    approve(db);
    approve(db, { commit: C2 });
    const j = judgeArtifactRead(db);
    assert.deepEqual(
      j.requests.map((r) => r.result),
      ['載せた', '道具を使っていない'],
    );
    assert.equal(j.status, '不合格');
    // 2回目の前に試みがあれば、数える
    const db2 = ledger();
    read(db2);
    approve(db2);
    read(db2, { workNo: null, ok: false });
    approve(db2, { commit: C2 });
    assert.deepEqual(
      judgeArtifactRead(db2).requests.map((r) => r.result),
      ['載せた', '道具では読めていない'],
    );
  });

  it('AC-A8 J-09：チケットが2件以上ある台帳では、ほかの条件より先に「未検証」を返す', () => {
    const db = ledger(':memory:', ['NRK-0001', 'NRK-0002']);
    read(db);
    approve(db);
    const j = judgeArtifactRead(db);
    assert.equal(j.status, '未検証');
    assert.equal(j.ticketCount, 2);
    // 道具を使っていない承認依頼があっても、不合格にはならない
    const db2 = ledger(':memory:', ['NRK-0001', 'NRK-0002']);
    approve(db2);
    assert.equal(judgeArtifactRead(db2).status, '未検証');
  });

  it('AC-A8：未検証は集計で合格に数えられない', () => {
    const items: Record<string, ItemRecord> = {
      'J-09': { status: '未検証', summary: '' },
      'J-10': { status: '未実行', summary: '' },
      'J-08': { status: '合格', summary: '' },
    };
    assert.deepEqual(tally(items), { pass: 1, fail: 0, notRun: 2 });
  });
});

// J-09 の結果（印の行）から J-10 を判定する
function j09With(marks: Array<{ commit?: string; path?: string; sha256?: string; truncated?: boolean }>) {
  const db = ledger();
  for (const m of marks) read(db, m);
  const last = marks[marks.length - 1];
  approve(db, { commit: last?.commit ?? C1, path: last?.path ?? DOC });
  return judgeArtifactRead(db);
}

const blobOf =
  (map: Record<string, string | Buffer>): ReadBlob =>
  (commit, p) => {
    const v = map[`${commit}:${p}`];
    if (v === undefined) throw new Error('読めません');
    return Buffer.from(v);
  };

describe('Issue 18 AC-A8：J-10 の判定', () => {
  it('AC-A8 J-10：合格（全体の SHA-256 が一致）。切られた印の行でも、Git で読んだ全体の SHA-256 と detail.sha256 が等しければ一致', () => {
    const j = judgeArtifactGit(j09With([{}]), blobOf({ [`${C1}:${DOC}`]: BODY }));
    assert.equal(j.status, '合格');
    assert.equal(j.rows[0]?.result, '一致');
    assert.equal(j.bodies.length, 1);
    assert.equal(j.bodies[0]?.bytes.toString('utf8'), BODY);

    const cut = judgeArtifactGit(j09With([{ truncated: true }]), blobOf({ [`${C1}:${DOC}`]: BODY }));
    assert.equal(cut.status, '合格');
    assert.equal(cut.rows[0]?.truncated, true);
  });

  it('AC-A8 J-10：不合格（読めない／SHA-256 が違う／版の形が不正）', () => {
    const unreadable = judgeArtifactGit(j09With([{}]), blobOf({}));
    assert.equal(unreadable.status, '不合格');
    assert.equal(unreadable.rows[0]?.result, '読めない');

    const differ = judgeArtifactGit(j09With([{}]), blobOf({ [`${C1}:${DOC}`]: `${BODY}違い` }));
    assert.equal(differ.status, '不合格');
    assert.equal(differ.rows[0]?.result, '違う');

    const badCommit = judgeArtifactGit(j09With([{ commit: 'ABC' }]), blobOf({}));
    assert.equal(badCommit.rows[0]?.result, '読めない');
    assert.equal(badCommit.status, '不合格');

    // 一部が一致していても、1件でも違えば不合格
    const mix = judgeArtifactGit(
      j09With([{ truncated: true }, { path: 'docs/b.md' }]),
      blobOf({ [`${C1}:${DOC}`]: BODY }),
    );
    assert.equal(mix.status, '不合格');
  });

  it('AC-A8 J-10：未検証（統括の Git の口では読めないパス＝日本語・空白などを含む）。読取りは行わない', () => {
    let called = 0;
    for (const p of ['docs/設計書.md', 'docs/a b.md', "docs/it's.md", 'docs/a\nb.md']) {
      const j = judgeArtifactGit(j09With([{ path: p }]), () => {
        called += 1;
        return Buffer.from(BODY);
      });
      assert.equal(j.status, '未検証', p);
      assert.equal(j.rows[0]?.result, '統括の Git の口では読めないパス');
    }
    assert.equal(called, 0);
    // 読めない行があれば、未検証より不合格が先
    const both = judgeArtifactGit(j09With([{ path: 'docs/設計書.md' }, { path: 'docs/x.md' }]), blobOf({}));
    assert.equal(both.status, '不合格');
  });

  it('AC-A8 J-10：未検証（比べる行が無い。J-09 に印が無い）', () => {
    const db = ledger();
    approve(db);
    const j = judgeArtifactGit(judgeArtifactRead(db), blobOf({}));
    assert.equal(j.status, '未検証');
    assert.equal(j.rows.length, 0);
  });
});

// ---- 3本目への組込み（表示・結果ファイルへの記録・集計・控え） ----

const TEST_PORTS = { mcpPort: 47192, uiPort: 47193 };
const NO_NETWORK = { probe: async (): Promise<PortProbe> => 'refused', walWaitMs: 50 } as const;
const NOW = () => new Date('2026-12-12T01:02:03.000Z');

function makeArea() {
  const root = tempRoot();
  const home = path.join(tempRoot(), 'fake-home');
  mkdirSync(home, { recursive: true });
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

function writeState12(area: ReturnType<typeof makeArea>, stage: '完了' | '止まった'): void {
  const st = newState();
  st.stages['2-9'] = stage === '完了' ? { status: '完了', at: AT } : { status: '止まった', at: AT, note: '途中' };
  st.workNo = 'NRK-0001';
  writeState(area.layout.FILES.state, st);
}

function fillLedger(area: ReturnType<typeof makeArea>, fill: (db: DatabaseSync) => void): void {
  const db = ledger(area.layout.FILES.ledger);
  try {
    fill(db);
  } finally {
    db.close();
  }
}

const goodBlob = blobOf({ [`${C1}:${DOC}`]: BODY });

describe('Issue 18 AC-A8：3本目への組込み（J-08 と同じ扱い）', () => {
  it('AC-A8：通常の入口で、J-09・J-10 が表示・結果ファイル・集計に入り、控えに設計書の本文が写る', async () => {
    const area = makeArea();
    writeState12(area, '完了');
    mkdirSync(area.layout.M12.testRepo, { recursive: true });
    fillLedger(area, (db) => {
      read(db);
      approve(db);
    });
    const fake = fakeIo([false]);
    const code = await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: [],
      io: fake.io,
      evidenceHome: area.home,
      now: NOW,
      readBlob: goodBlob,
    });
    assert.equal(code, 1, '（ほかの J は不合格なので、終了コードは1）');
    const state = readState(area.layout.FILES.state);
    assert.equal(state?.items['J-09']?.status, '合格');
    assert.equal(state?.items['J-10']?.status, '合格');
    assert.ok(fake.out.some((l) => l.startsWith('J-09\t合格\t')));
    assert.ok(fake.out.some((l) => l.startsWith('J-10\t合格\t')));
    assert.ok(fake.out.some((l) => l.startsWith('注記：J-09 は')));
    // 集計に入る（合格に数える）
    assert.ok(fake.out.some((l) => /^合格 \d+／不合格 \d+／未実行 \d+$/.test(l)));
    // 控え：deliverables/ に、版とパスの分かる名前で、本文が写る
    const evDir = path.join(area.home, '.noraneko-verify', 'evidence');
    const [run] = readdirSync(evDir);
    assert.ok(run !== undefined);
    const file = path.join(evDir, run, 'deliverables', `${C1}__${sha(DOC).slice(0, 12)}__${DOC.replaceAll('/', '__')}`);
    assert.ok(existsSync(file));
    assert.equal(readFileSync(file, 'utf8'), BODY);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  });

  it('AC-A8：J-09 が不合格、J-10 が未検証になる台帳（道具を使っていない）で、結果ファイルにそのまま記録される', async () => {
    const area = makeArea();
    writeState12(area, '完了');
    mkdirSync(area.layout.M12.testRepo, { recursive: true });
    fillLedger(area, (db) => approve(db));
    const fake = fakeIo([false]);
    await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: [],
      io: fake.io,
      evidenceHome: area.home,
      now: NOW,
      readBlob: goodBlob,
    });
    const state = readState(area.layout.FILES.state);
    assert.equal(state?.items['J-09']?.status, '不合格');
    assert.equal(state?.items['J-10']?.status, '未検証');
    assert.ok(!fake.out.some((l) => l.startsWith('J-10 で読んだ設計書の本文')));
  });

  it('AC-A8：試験用本線のフォルダーが無いとき、J-10 は未実行（J-09 は判定する）', async () => {
    const area = makeArea();
    writeState12(area, '完了');
    fillLedger(area, (db) => {
      read(db);
      approve(db);
    });
    await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fakeIo([false]).io, evidenceHome: area.home });
    const state = readState(area.layout.FILES.state);
    assert.equal(state?.items['J-09']?.status, '合格');
    assert.equal(state?.items['J-10']?.status, '未実行');
  });

  it('AC-A8：途中で止まった通しでも、台帳を読めれば同じ定義で判定する。ほかの J は未実行のまま。台帳が無ければ記録しない', async () => {
    for (const argv of [[]]) {
      const area = makeArea();
      writeState12(area, '止まった');
      mkdirSync(area.layout.M12.testRepo, { recursive: true });
      fillLedger(area, (db) => {
        read(db);
        approve(db);
      });
      const fake = fakeIo();
      const code = await runCheck({
        ...NO_NETWORK,
        layout: area.layout,
        argv,
        io: fake.io,
        evidenceHome: area.home,
        now: NOW,
        readBlob: goodBlob,
      });
      assert.equal(code, 1);
      const state = readState(area.layout.FILES.state);
      assert.equal(state?.items['J-09']?.status, '合格');
      assert.equal(state?.items['J-10']?.status, '合格');
      assert.ok(fake.out.some((l) => l.startsWith('J-09\t合格\t')));
      assert.equal(state?.finished, false);
      for (const id of ['J-01', 'J-02', 'J-03', 'J-04', 'J-05', 'J-06']) {
        const st = state?.items[id]?.status;
        assert.ok(st === undefined || st === '未実行', `${id} は未実行のまま`);
      }
    }
    // 台帳が無い
    const none = makeArea();
    writeState12(none, '止まった');
    const fake = fakeIo();
    await runCheck({ ...NO_NETWORK, layout: none.layout, argv: [], io: fake.io, evidenceHome: none.home });
    assert.equal(readState(none.layout.FILES.state)?.items['J-09'], undefined);
    assert.ok(!fake.out.some((l) => l.startsWith('J-09\t')));
  });

  it('AC-A8：--cleanup-only では J-09・J-10 を判定せず「未実行」（記録のある項目は上書きしない）', async () => {
    const area = makeArea();
    writeState12(area, '止まった');
    mkdirSync(area.layout.M12.testRepo, { recursive: true });
    fillLedger(area, (db) => {
      read(db);
      approve(db);
    });
    const fake = fakeIo();
    const code = await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: ['--cleanup-only'],
      io: fake.io,
      evidenceHome: area.home,
      now: NOW,
      readBlob: goodBlob,
    });
    assert.equal(code, 1);
    const state = readState(area.layout.FILES.state);
    assert.equal(state?.items['J-09']?.status, '未実行');
    assert.equal(state?.items['J-10']?.status, '未実行');
    assert.ok(fake.out.some((l) => l.startsWith('J-09\t未実行\t')));
    assert.ok(fake.out.some((l) => l.startsWith('J-10\t未実行\t')));

    // 記録済みの値は上書きしない
    const st = readState(area.layout.FILES.state);
    assert.ok(st !== null);
    st.items['J-09'] = { status: '合格', summary: '記録済み' };
    writeState(area.layout.FILES.state, st);
    await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: ['--cleanup-only'],
      io: fakeIo().io,
      evidenceHome: area.home,
      now: NOW,
    });
    assert.equal(readState(area.layout.FILES.state)?.items['J-09']?.status, '合格');
  });
});

describe('Issue 18：直しの補い（控えの名前の重なり、記録済みの値、台帳が読めないとき）', () => {
  it('項目1：同じ版で、パス a/b と a__b の本文が、別々の名前で両方残る', async () => {
    const area = makeArea();
    writeState12(area, '完了');
    mkdirSync(area.layout.M12.testRepo, { recursive: true });
    const p1 = 'docs/a/b.md';
    const p2 = 'docs/a__b.md';
    fillLedger(area, (db) => {
      read(db, { path: p1, sha256: sha('本文1') });
      approve(db, { path: p1 });
      read(db, { path: p2, sha256: sha('本文2') });
      approve(db, { path: p2 });
    });
    await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: [],
      io: fakeIo([false]).io,
      evidenceHome: area.home,
      now: NOW,
      readBlob: blobOf({ [`${C1}:${p1}`]: '本文1', [`${C1}:${p2}`]: '本文2' }),
    });
    const evDir = path.join(area.home, '.noraneko-verify', 'evidence');
    const [run] = readdirSync(evDir);
    assert.ok(run !== undefined);
    const dir = path.join(evDir, run, 'deliverables');
    const files = readdirSync(dir);
    assert.equal(files.length, 2);
    assert.deepEqual(files.map((f) => readFileSync(path.join(dir, f), 'utf8')).sort(), ['本文1', '本文2']);
    for (const f of files) assert.ok(f.startsWith(`${C1}__`), '版が名前から分かる');
    for (const f of files) assert.ok(f.endsWith('docs__a__b.md'), 'パスが名前から分かる');
  });

  it('項目2：途中で止まった通しで、台帳のファイルはあるが読めないとき、J-09・J-10 は記録済みの値を保ち、表示は J-08 と同じく「未実行」', async () => {
    const area = makeArea();
    const st = newState();
    st.stages['2-9'] = { status: '止まった', at: AT, note: '途中' };
    st.workNo = 'NRK-0001';
    st.items['J-08'] = { status: '合格', summary: '記録済み8' };
    st.items['J-09'] = { status: '合格', summary: '記録済み9' };
    st.items['J-10'] = { status: '不合格', summary: '記録済み10' };
    writeState(area.layout.FILES.state, st);
    writeFileSync(area.layout.FILES.ledger, 'これは台帳ではありません');
    const fake = fakeIo();
    await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io, evidenceHome: area.home, now: NOW });
    const state = readState(area.layout.FILES.state);
    assert.deepEqual(state?.items['J-08'], { status: '合格', summary: '記録済み8' });
    assert.deepEqual(state?.items['J-09'], { status: '合格', summary: '記録済み9' });
    assert.deepEqual(state?.items['J-10'], { status: '不合格', summary: '記録済み10' });
    assert.ok(fake.out.some((l) => l.startsWith('J-08\t未実行\t')));
    assert.ok(fake.out.some((l) => l.startsWith('J-09\t未実行\t')));
    assert.ok(fake.out.some((l) => l.startsWith('J-10\t未実行\t')));
  });

  it('項目8：判定の包み（judgeJ09・judgeJ10・j09Items）は、台帳のファイルが無い・壊れているとき null を返し、J-09・J-10 の記録は「未実行」になる', () => {
    for (const broken of [false, true]) {
      const area = makeArea();
      mkdirSync(area.layout.M12.testRepo, { recursive: true });
      if (broken) writeFileSync(area.layout.FILES.ledger, 'これは台帳ではありません');
      const env = { layout: area.layout, argv: [], io: fakeIo().io, readBlob: goodBlob };
      const j09 = judgeJ09(env);
      const j10 = judgeJ10(env, j09);
      assert.equal(j09, null, broken ? '壊れた台帳' : '台帳なし');
      assert.equal(j10, null);
      const items = j09Items(j09, j10);
      assert.equal(items['J-09']?.status, '未実行');
      assert.equal(items['J-10']?.status, '未実行');
    }
  });

  it('項目2：長いパスでも、控えの名前は255バイト以下で書け、先頭の版とハッシュは残る', async () => {
    const area = makeArea();
    writeState12(area, '完了');
    mkdirSync(area.layout.M12.testRepo, { recursive: true });
    const longPath = `docs/${'a'.repeat(100)}/${'b'.repeat(120)}.md`;
    fillLedger(area, (db) => {
      read(db, { path: longPath, sha256: sha('長い') });
      approve(db, { path: longPath });
    });
    await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: [],
      io: fakeIo([false]).io,
      evidenceHome: area.home,
      now: NOW,
      readBlob: blobOf({ [`${C1}:${longPath}`]: '長い' }),
    });
    const evDir = path.join(area.home, '.noraneko-verify', 'evidence');
    const [run] = readdirSync(evDir);
    assert.ok(run !== undefined);
    const dir = path.join(evDir, run, 'deliverables');
    const [name] = readdirSync(dir);
    assert.ok(name !== undefined);
    assert.ok(Buffer.byteLength(name, 'utf8') <= 255);
    assert.ok(name.startsWith(`${C1}__${sha(longPath).slice(0, 12)}__`));
    assert.ok(!name.includes('\uFFFD'));
    assert.equal(readFileSync(path.join(dir, name), 'utf8'), '長い');
  });

  it('項目3：途中で止まった通しで、台帳は読めるが試験用本線のフォルダーが無いとき、J-10 の「未実行」を結果ファイルにも書く（前の値を残さない）', async () => {
    const area = makeArea();
    const st = newState();
    st.stages['2-9'] = { status: '止まった', at: AT, note: '途中' };
    st.workNo = 'NRK-0001';
    st.items['J-10'] = { status: '合格', summary: '前の値' };
    writeState(area.layout.FILES.state, st);
    fillLedger(area, (db) => {
      read(db);
      approve(db);
    });
    const fake = fakeIo();
    await runCheck({ ...NO_NETWORK, layout: area.layout, argv: [], io: fake.io, evidenceHome: area.home, now: NOW });
    const state = readState(area.layout.FILES.state);
    assert.equal(state?.items['J-09']?.status, '合格');
    assert.equal(state?.items['J-10']?.status, '未実行');
    assert.ok(fake.out.some((l) => l.startsWith('J-10\t未実行\t')));
  });

  it('項目8：--cleanup-only で、記録済みの J-10 の値が保たれる。途中で止まった通しの J-10 の表示が出る', async () => {
    const area = makeArea();
    writeState12(area, '止まった');
    mkdirSync(area.layout.M12.testRepo, { recursive: true });
    fillLedger(area, (db) => {
      read(db);
      approve(db);
    });
    const stopped = fakeIo();
    await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: [],
      io: stopped.io,
      evidenceHome: area.home,
      now: NOW,
      readBlob: goodBlob,
    });
    assert.ok(stopped.out.some((l) => l.startsWith('J-10\t合格\t')));
    assert.ok(stopped.out.some((l) => l.startsWith('注記：J-10 は')));
    assert.equal(readState(area.layout.FILES.state)?.items['J-10']?.status, '合格');
    await runCheck({
      ...NO_NETWORK,
      layout: area.layout,
      argv: ['--cleanup-only'],
      io: fakeIo().io,
      evidenceHome: area.home,
      now: NOW,
    });
    assert.equal(readState(area.layout.FILES.state)?.items['J-10']?.status, '合格');
    assert.equal(readState(area.layout.FILES.state)?.items['J-09']?.status, '合格');
  });

  it('項目3：J-09 の注記が、O-1 を検収担当の判定（合否を付ける）とし、届いたこと・読んだことは示さないと書く', () => {
    const db = ledger();
    read(db);
    approve(db);
    const note = judgeArtifactRead(db).lines.at(-1) ?? '';
    assert.ok(note.includes('O-1 で判定します（合否を付けます）'));
    assert.ok(note.includes('届いたこと・統括が読んだことは示しません'));
    assert.ok(!note.includes('所見'));
  });
});

describe('Issue 18：J-09 の台帳の読み方', () => {
  it('台帳は読取り専用の接続でも判定でき、書き込まない（行数が変わらない）', async () => {
    const area = makeArea();
    fillLedger(area, (db) => {
      read(db);
      approve(db);
    });
    const { openLedgerReadOnly } = await import('../../src/hubgit/verify/m12-common.ts');
    const db = openLedgerReadOnly(area.layout.FILES.ledger);
    let j: ArtifactReadJudgement;
    try {
      const before = (db.prepare('SELECT COUNT(*) AS n FROM operation_log').get() as { n: number }).n;
      j = judgeArtifactRead(db);
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM operation_log').get() as { n: number }).n, before);
    } finally {
      db.close();
    }
    assert.equal(j.status, '合格');
  });
});

describe('Issue 18：J-10 の Git の読取り（本物の Git）', () => {
  it('gitCatFileReader が、本線の同じ版・パスの blob のバイト列を返し、J-10 が合格になる。無いパスは読めない', () => {
    const repo = tempRoot();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Supervisor');
    git('config', 'user.email', 'supervisor@example.invalid');
    mkdirSync(path.join(repo, 'docs', 'design'), { recursive: true });
    writeFileSync(path.join(repo, DOC), BODY);
    git('add', '.');
    git('commit', '-m', 'init');
    const commit = git('rev-parse', 'HEAD').trim();

    const db = ledger();
    read(db, { commit });
    approve(db, { commit });
    const j = judgeArtifactGit(judgeArtifactRead(db), gitCatFileReader(repo));
    assert.equal(j.status, '合格');
    assert.equal(j.bodies[0]?.bytes.toString('utf8'), BODY);

    const db2 = ledger();
    read(db2, { commit, path: 'docs/none.md' });
    approve(db2, { commit, path: 'docs/none.md' });
    assert.equal(judgeArtifactGit(judgeArtifactRead(db2), gitCatFileReader(repo)).status, '不合格');
  });
});
