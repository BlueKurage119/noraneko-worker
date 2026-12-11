import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { openLedger } from '../../src/hub/ledger.ts';
import { runCheck as runCheck12 } from '../../src/hubgit/verify/m12-3-check.ts';
import {
  HUB_STOP_UNCONFIRMED_NOTE,
  type HubChildLike,
  type M12Io,
  type M12Layout,
  m12Layout,
  newState,
  type PortProbe,
  readState,
  stopHubChild,
  writeState,
} from '../../src/hubgit/verify/m12-common.ts';
import { runCheck as runCheck28 } from '../../src/hubgit/verify/m28-3-check.ts';
import { type M28State, newState28, readState28, writeState28 } from '../../src/hubgit/verify/m28-common.ts';

// 2本目の停止の確かめ（stopHubChild）と、3本目が「停止を確かめられませんでした」を引き受ける条件。
// 待受けも接続もしない（probe を差し替える）

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function makeLayout(): M12Layout {
  const root = mkdtempSync(path.join(os.tmpdir(), 'nrk-hubstop-'));
  roots.push(root);
  const layout = m12Layout(root, { mcpPort: 1, uiPort: 2 });
  mkdirSync(layout.M12.hubHome, { recursive: true, mode: 0o700 });
  return layout;
}

const refused = async (): Promise<PortProbe> => 'refused';
const open = async (): Promise<PortProbe> => 'open';

function makeIo(): { io: M12Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => out.push(...t.split('\n')),
      err: (t) => err.push(...t.split('\n')),
      askEnter: async () => undefined,
      askYesNo: async () => false,
    } as M12Io,
  };
}

// 子プロセスの代役。exit は emitExit で起こす
function fakeChild(pid: number | undefined): HubChildLike & { killed: string[]; emitExit: () => void } {
  const listeners: Array<() => void> = [];
  const c = {
    pid,
    exitCode: null as number | null,
    killed: [] as string[],
    kill(sig: NodeJS.Signals) {
      c.killed.push(sig);
      return true;
    },
    once(_ev: 'exit', l: () => void) {
      listeners.push(l);
    },
    emitExit() {
      for (const l of listeners) l();
    },
  };
  return c;
}

describe('stopHubChild（2本目の停止の確かめ）', () => {
  it('(a) exit が来て、ポート2つが空いていれば止まった', async () => {
    const layout = makeLayout();
    const child = fakeChild(99999);
    setTimeout(() => child.emitExit(), 30);
    const ok = await stopHubChild(child, layout, { probe: refused, pollMs: 10, limitMs: 2000, isAlive: () => true });
    assert.equal(ok, true);
    assert.deepEqual(child.killed, ['SIGTERM']);
  });

  it('(a) exit が来ても、ポートが空かなければ、上限で false', async () => {
    const layout = makeLayout();
    const child = fakeChild(99999);
    setTimeout(() => child.emitExit(), 10);
    const ok = await stopHubChild(child, layout, { probe: open, pollMs: 10, limitMs: 200, isAlive: () => false });
    assert.equal(ok, false);
  });

  it('(b) exit が来なくても、プロセスが生きておらず checkHubStopped が ok なら止まった（遅れて終わる場合）', async () => {
    const layout = makeLayout();
    const child = fakeChild(99999);
    let alive = true;
    setTimeout(() => {
      alive = false;
    }, 50);
    const ok = await stopHubChild(child, layout, {
      probe: refused,
      pollMs: 10,
      limitMs: 2000,
      walWaitMs: 1,
      isAlive: () => alive,
    });
    assert.equal(ok, true);
  });

  it('(b) プロセスが生きていない（ESRCH）が、ポートが空かなければ false', async () => {
    const layout = makeLayout();
    const child = fakeChild(99999);
    const ok = await stopHubChild(child, layout, {
      probe: open,
      pollMs: 10,
      limitMs: 150,
      walWaitMs: 1,
      isAlive: () => false,
    });
    assert.equal(ok, false);
  });

  it('プロセスが生きたまま、exit も来なければ、上限で false', async () => {
    const layout = makeLayout();
    const ok = await stopHubChild(fakeChild(99999), layout, {
      probe: refused,
      pollMs: 10,
      limitMs: 150,
      walWaitMs: 1,
      isAlive: () => true,
    });
    assert.equal(ok, false);
  });

  it('(a) exit が来ても、台帳の -wal が動いていれば false（ポートが空いていても）', async () => {
    const layout = makeLayout();
    const wal = `${layout.FILES.ledger}-wal`;
    writeFileSync(wal, 'x');
    const timer = setInterval(() => appendFileSync(wal, 'y'), 5);
    try {
      const child = fakeChild(99999);
      setTimeout(() => child.emitExit(), 10);
      const ok = await stopHubChild(child, layout, {
        probe: refused,
        pollMs: 10,
        limitMs: 300,
        walWaitMs: 40,
        isAlive: () => true,
      });
      assert.equal(ok, false);
    } finally {
      clearInterval(timer);
    }
  });

  it('子がない（起こす前に止める）道でも、MCP と画面の両方のポートを確かめる', async () => {
    const layout = makeLayout();
    const only =
      (port: number) =>
      async (p: number): Promise<PortProbe> =>
        p === port ? 'open' : 'refused';
    const opts = { pollMs: 10, limitMs: 100, walWaitMs: 1 };
    assert.equal(await stopHubChild(null, layout, { ...opts, probe: refused }), true);
    assert.equal(await stopHubChild(null, layout, { ...opts, probe: only(layout.M12.mcpPort) }), false);
    assert.equal(await stopHubChild(null, layout, { ...opts, probe: only(layout.M12.uiPort) }), false);
  });

  it('既定の isAlive は、実在しない pid（ESRCH）を生きていないとみなす', async () => {
    const layout = makeLayout();
    // 十分大きく、通常は使われない pid
    const ok = await stopHubChild(fakeChild(2 ** 22 + 12345), layout, {
      probe: refused,
      pollMs: 10,
      limitMs: 2000,
      walWaitMs: 1,
    });
    assert.equal(ok, true);
  });
});

function makeLedger(dbPath: string, states: Array<[string, string]>): void {
  const db = openLedger(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      "INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at) VALUES (1,'p','/r','main','trial','s','s@example.invalid','2026-12-11T00:00:00.000Z')",
    ).run();
    const ticket = db.prepare(
      `INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, last_transition_seq, created_at, updated_at)
       VALUES (?, 1, ?, ?, 'r', '[]', 'main', 'w', 'orchestrator', ?, 'normal', 1, '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')`,
    );
    states.forEach(([workNo, st], i) => {
      ticket.run(i + 1, i + 1, workNo, st);
    });
  } finally {
    db.close();
  }
}

const AT = '2026-12-11T00:00:00.000Z';
const OBS = {
  launchId: 1,
  pgid: 1,
  stampedAt: AT,
  observedFrom: AT,
  samples: [{ at: AT, count: 0 }],
  goneAt: AT,
  withinLimit: true,
};

describe('3本目（m12）：2本目が「ハブの停止を確かめられませんでした」で止まっていたとき', () => {
  function prepare(note: string, ticketState: string): M12Layout {
    const layout = makeLayout();
    makeLedger(layout.FILES.ledger, [['NRK-0001', ticketState]]);
    const st = newState();
    st.workNo = 'NRK-0001';
    st.stages['2-9'] = { status: '止まった', at: AT, note };
    writeState(layout.FILES.state, st);
    return layout;
  }

  it('チケットが done で、停止が ok なら、判定へ進み、扱いを出力と結果ファイルに残す', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, 'done');
    const f = makeIo();
    await runCheck12({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 });
    assert.ok(
      f.out.some((l) => l.includes('判定へ進みます')),
      f.out.join('\n'),
    );
    assert.ok(f.out.some((l) => l.startsWith('J-01\t')));
    const rec = readState(layout.FILES.state)?.stages['2-9'];
    assert.equal(rec?.status, '止まった');
    assert.match(rec?.acceptedByCheck ?? '', /判定へ進みます/);
  });

  it('チケットが done でなければ止まる', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, 'building');
    const f = makeIo();
    assert.equal(await runCheck12({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
    assert.match(f.err.join('\n'), /done ではありません/);
  });

  it('3本目の停止の確かめが ng なら止まる', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, 'done');
    const f = makeIo();
    assert.equal(await runCheck12({ layout, argv: [], io: f.io, probe: open, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
    assert.match(f.err.join('\n'), /停止の確かめが通りません/);
  });

  it('注記が別の理由なら止まる', async () => {
    const layout = prepare('完了（done）を確かめられませんでした', 'done');
    const f = makeIo();
    assert.equal(await runCheck12({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
  });
});

describe('3本目（m28）：2本目が「ハブの停止を確かめられませんでした」で止まっていたとき', () => {
  function prepare(
    note: string,
    states: Array<[string, string]>,
    obs: M28State['processObservations'] = { '2-7': OBS, '2-11': OBS },
  ): M12Layout {
    const layout = makeLayout();
    makeLedger(layout.FILES.ledger, states);
    const st = newState28();
    st.workNo = 'NRK-A';
    st.workNoB = 'NRK-B';
    st.processObservations = obs;
    st.stages['2-11'] = { status: '止まった', at: AT, note };
    writeState28(layout.FILES.state, st);
    return layout;
  }
  const GOOD: Array<[string, string]> = [
    ['NRK-A', 'done'],
    ['NRK-B', 'cancelled'],
  ];

  it('A が done、B が cancelled、観測がそろい、停止が ok なら、判定へ進み、記録に残す', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, GOOD);
    const f = makeIo();
    await runCheck28({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 });
    assert.ok(
      f.out.some((l) => l.includes('判定へ進みます')),
      f.out.join('\n'),
    );
    assert.ok(f.out.some((l) => l.startsWith('J-01\t')));
    assert.match(readState28(layout.FILES.state)?.stages['2-11']?.acceptedByCheck ?? '', /判定へ進みます/);
  });

  it('A が done でなければ止まる', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, [
      ['NRK-A', 'building'],
      ['NRK-B', 'cancelled'],
    ]);
    const f = makeIo();
    assert.equal(await runCheck28({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
  });

  it('観測がそろっていなければ止まる', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, GOOD, { '2-7': OBS });
    const f = makeIo();
    assert.equal(await runCheck28({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
    assert.match(f.err.join('\n'), /観測がありません/);
  });

  it('停止が ng なら止まる', async () => {
    const layout = prepare(HUB_STOP_UNCONFIRMED_NOTE, GOOD);
    const f = makeIo();
    assert.equal(await runCheck28({ layout, argv: [], io: f.io, probe: open, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
  });

  it('注記が別の理由なら止まる', async () => {
    const layout = prepare('取り消されませんでした', GOOD);
    const f = makeIo();
    assert.equal(await runCheck28({ layout, argv: [], io: f.io, probe: refused, walWaitMs: 1 }), 1);
    assert.ok(!f.out.some((l) => l.startsWith('J-01\t')));
  });
});
