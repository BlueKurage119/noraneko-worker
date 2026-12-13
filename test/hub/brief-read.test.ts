import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { WorkNo } from '../../src/contracts/common.ts';
import type { Envelope, ExternalItem } from '../../src/contracts/envelope.ts';
import type { WriteFileRequestInput } from '../../src/contracts/launcher.ts';
import type { BriefPayload } from '../../src/contracts/mcp-tools.ts';
import type { LauncherResult } from '../../src/contracts/ports.ts';
import {
  attachBriefToEnvelope,
  BRIEF_MAX_BYTES,
  BRIEF_NOTICE,
  briefPayloadSize,
  buildBriefParts,
} from '../../src/hub/brief.ts';
import { createHub, hashToken } from '../../src/hub/index.ts';
import {
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

// Issue 40：依頼票の中身を、道具の応答で渡す（AC-2〜AC-5・AC-9）。待受けを使わず、メモリ内の MCP 接続とメモリ内の台帳で確かめる

type WriteResult = Awaited<ReturnType<FakeLauncherPort['writeFile']>>;

// 書出しの後（又は失敗に差し替えて）に手を入れられる起動係の代役
class HookedLauncher extends FakeLauncherPort {
  onBriefWrite: ((launchId: number) => LauncherResult<never> | undefined) | null = null;
  override async writeFile(req: WriteFileRequestInput): Promise<WriteResult> {
    const res = await super.writeFile(req);
    if (this.onBriefWrite !== null && req.target.kind === 'launch_dir' && req.target.rel_path === 'brief.json') {
      const failed = this.onBriefWrite(req.target.launch_id);
      if (failed !== undefined) return failed;
    }
    return res;
  }
}

interface BriefHub {
  hub: ReturnType<typeof createHub>;
  launcher: HookedLauncher;
  orch: { client: Client; close: () => Promise<void> };
  orchToken: string;
  tmpDir: string;
  workNo: WorkNo;
  key: (p: string) => string;
  clock: FakeClock;
  stop: () => Promise<void>;
}

const BIG = 'あ'.repeat(2000);

async function startHub(
  options: { dbPath?: string; requirement?: string; acceptance?: string[]; launchTimeoutMs?: number } = {},
): Promise<BriefHub> {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i40-'));
  const clock = new FakeClock();
  const git = new FakeHubGitPort();
  const launcher = new HookedLauncher(git);
  const orchToken = 'orch-token-issue40';
  const hub = createHub({
    dbPath: options.dbPath ?? ':memory:',
    config: makeTestConfig({ wait_for_event_timeout_ms: 300, launch_timeout_ms: options.launchTimeoutMs ?? 60000 }),
    orchestratorTokenHash: hashToken(orchToken),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: clock.now,
  });
  const orch = await connectInMemoryMcp(hub, orchToken, orchToken);
  let n = 0;
  const key = (p: string) => `${p}_${String(++n).padStart(5, '0')}`;
  const post = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
    idempotency_key: key('post'),
    project: 'demo',
    requirement: options.requirement ?? 'Issue 40 の試験',
    acceptance: options.acceptance ?? ['条件'],
  });
  if (post.outcome !== 'accepted') throw new Error('起票に失敗しました');
  const workNo = post.hub.work_no;
  await callMcpTool(orch.client, 'propose_roster', {
    idempotency_key: key('roster'),
    work_no: workNo,
    slots: [
      { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
      { phase: 'build', cli: 'codex', model: 'gpt-5' },
      { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
    ],
  });
  await hub.jobs.drainJobs();
  return {
    hub,
    launcher,
    orch,
    orchToken,
    tmpDir,
    workNo,
    key,
    clock,
    stop: async () => {
      await orch.close();
      const closing = hub.close();
      for (const r of launcher.launched) r.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
      await closing;
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// 起動記録の id の brief.json（書き出した文字列）
function briefFileOf(h: BriefHub, launchId: number): string {
  const f = h.launcher.writtenFiles
    .filter(
      (x) => x.target.kind === 'launch_dir' && x.target.launch_id === launchId && x.target.rel_path === 'brief.json',
    )
    .at(-1);
  assert.ok(f !== undefined, `起動 ${launchId} の brief.json がありません`);
  return f.content;
}

interface BriefFile {
  hub: Record<string, unknown>;
  external: ExternalItem[];
}

function briefOf(env: Envelope<unknown>): BriefPayload | undefined {
  return (env.hub as { brief?: BriefPayload } | undefined)?.brief;
}

// AC-2 の (a)〜(c) と、hub の下に untrusted_text が無いこと
function assertBriefMatches(env: Envelope<unknown>, file: BriefFile, ownExternalCount: number): void {
  assert.ok(env.outcome === 'accepted' || env.outcome === 'unchanged');
  const brief = briefOf(env);
  assert.ok(brief !== undefined, 'hub.brief があること');
  const { notice, external_range, truncated, ...rest } = brief;
  assert.deepEqual(rest, file.hub, '(a) 元と等しい範囲');
  assert.equal(notice, BRIEF_NOTICE, '(b) notice');
  assert.equal(external_range.count, file.external.length, '(b) count');
  assert.equal(external_range.start, ownExternalCount, '(b) start');
  assert.equal(truncated, false, '(b) truncated');
  assert.deepEqual(
    env.external.slice(external_range.start, external_range.start + external_range.count),
    file.external,
    '(c)',
  );
  assert.equal(env.external.length, ownExternalCount + file.external.length);
  assert.ok(!JSON.stringify(env.hub).includes('"untrusted_text"'), 'hub の下に untrusted_text が無いこと');
}

function logRows(h: BriefHub, operation: string, callerRef?: string) {
  const rows = h.hub.db
    .prepare(
      'SELECT caller_ref, operation, result, reject_category, detail FROM operation_log WHERE operation = ? ORDER BY id',
    )
    .all(operation) as Array<{
    caller_ref: string;
    operation: string;
    result: string;
    reject_category: string | null;
    detail: string | null;
  }>;
  return rows
    .filter((r) => callerRef === undefined || r.caller_ref === callerRef)
    .map((r) => ({ ...r, detailObj: r.detail === null ? null : (JSON.parse(r.detail) as Record<string, unknown>) }));
}

// 設計を納品して、回答の起動を起こす（質問を投稿する）。回答の起動の記録を返す
async function startAnswerLaunch(h: BriefHub, designLaunchIndex = 0) {
  const rec = h.launcher.launched[designLaunchIndex];
  assert.ok(rec !== undefined);
  const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
    h.launcher.setCloneHead(rec.clonePath, COMMIT_DESIGN_1);
    h.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
    const res = await callMcpTool(conn.client, 'submit_deliverable', {
      idempotency_key: h.key('deliv'),
      target_commit: COMMIT_DESIGN_1,
      report: { summary: '設計書', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      design: { doc_path: 'docs/design.md' },
    });
    assert.equal(res.outcome, 'accepted');
  } finally {
    await conn.close();
  }
  await h.hub.jobs.drainJobs();
  const q = await callMcpTool(h.orch.client, 'post_message', {
    idempotency_key: h.key('msg'),
    work_no: h.workNo,
    kind: 'question',
    to: ['design'],
    summary: '設計の要点を1文で',
  });
  assert.equal(q.outcome, 'accepted');
  await h.hub.jobs.drainJobs();
  const answerRec = h.launcher.launched.at(-1);
  assert.ok(answerRec !== undefined && answerRec.launchId !== rec.launchId);
  return answerRec;
}

function seedDesignFiles(h: BriefHub): void {
  // 設計書の読出しの代役（納品の検証が読む）
  const git = (h.launcher as unknown as { git: FakeHubGitPort }).git;
  git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');
}

describe('Issue 40 AC-2：作業の起動の claim_contract', () => {
  it('受理・受理済みの呼び直し・同じ冪等キーの返し直しの3つで、hub.brief と external が brief.json と一致する', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const file = JSON.parse(briefFileOf(h, rec.launchId)) as BriefFile;
      assert.ok(file.external.length >= 2);
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const k = h.key('claim');
        const accepted = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: k });
        assert.equal(accepted.outcome, 'accepted');
        assertBriefMatches(accepted, file, 0);
        // 同じ冪等キーの返し直し
        const replay = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: k });
        assert.equal(replay.outcome, 'accepted');
        assertBriefMatches(replay, file, 0);
        // 受理済みの担当の呼び直し（新しい冪等キー）は unchanged
        const unchanged = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
        assert.equal(unchanged.outcome, 'unchanged');
        assertBriefMatches(unchanged, file, 0);

        // 印：3回とも brief_attached が正の数
        const rows = logRows(h, 'claim_contract', String(rec.launchId));
        assert.equal(rows.length, 3);
        for (const r of rows) {
          const n = r.detailObj?.brief_attached;
          assert.ok(typeof n === 'number' && n > 0, `brief_attached が正であること: ${r.detail}`);
        }
        assert.equal(rows[1]?.detailObj?.cached, true);

        // 冪等の記録に brief が入らない
        const idem = h.hub.db.prepare('SELECT response_json FROM idempotency').all() as Array<{
          response_json: string | null;
        }>;
        for (const r of idem) assert.ok(!(r.response_json ?? '').includes('brief'));
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });

  it('回答の起動の claim_contract は拒否され、応答に hub.brief が無い。作業の起動の get_board にも hub.brief が無い', async () => {
    const h = await startHub();
    try {
      seedDesignFiles(h);
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const answerRec = await startAnswerLaunch(h);
      const conn = await connectInMemoryMcp(h.hub, answerRec.token, h.orchToken);
      try {
        const rej = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
        assert.equal(rej.outcome, 'rejected');
        assert.equal(briefOf(rej), undefined);
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });

  it('作業の起動の get_board（thread）には hub.brief が付かない', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const board = await callMcpTool(conn.client, 'get_board', { scope: 'thread' });
        assert.equal(board.outcome, 'unchanged');
        assert.equal(briefOf(board), undefined);
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });

  it('(d) 既存の外部項目に、依頼票由来と同じ source の要素が混ざっていても、範囲で見分けられる。拒否の応答には付かない', () => {
    const file = JSON.stringify({
      hub: { work_no: 'X', task: 't' },
      external: [
        { author_kind: 'orchestrator', source: 'ticket:X:requirement', untrusted_text: '要件' },
        { author_kind: 'orchestrator', source: 'post:5', untrusted_text: '投稿' },
      ],
    });
    const existing: ExternalItem[] = [
      { author_kind: 'orchestrator', source: 'ticket:X:requirement', untrusted_text: '既存の同じ source' },
      { author_kind: 'supervisor', source: 'post:5', untrusted_text: '既存の投稿' },
    ];
    const env: Envelope<{ brief?: BriefPayload }> = { outcome: 'unchanged', hub: {}, external: existing };
    const { env: out, result } = attachBriefToEnvelope(env, file);
    assert.equal(result.attached, true);
    const brief = briefOf(out);
    assert.deepEqual(brief?.external_range, { start: 2, count: 2 });
    assert.deepEqual(out.external.slice(0, 2), existing);
    assert.deepEqual(out.external.slice(2), (JSON.parse(file) as BriefFile).external);

    const rejected: Envelope<{ brief?: BriefPayload }> = {
      outcome: 'rejected',
      rejection: { category: 'precondition', condition: 'x', message: 'm' },
      external: [],
    };
    const r = attachBriefToEnvelope(rejected, file);
    assert.equal(r.env, rejected);
    assert.equal(r.result.attached, false);
  });
});

describe('Issue 40 AC-3：回答の起動の get_board（scope=thread）', () => {
  it('hub.brief が brief.json と一致し、purpose=answer と questions を含む。my_queue には付かない', async () => {
    const h = await startHub();
    try {
      seedDesignFiles(h);
      const answerRec = await startAnswerLaunch(h);
      const file = JSON.parse(briefFileOf(h, answerRec.launchId)) as BriefFile;
      const conn = await connectInMemoryMcp(h.hub, answerRec.token, h.orchToken);
      try {
        const board = await callMcpTool(conn.client, 'get_board', { scope: 'thread' });
        assert.equal(board.outcome, 'unchanged');
        const brief = briefOf(board);
        assert.ok(brief !== undefined);
        assert.equal(brief.purpose, 'answer');
        assert.ok(Array.isArray(brief.questions) && brief.questions.length >= 1);
        // 盤面の既存の外部項目の数は、依頼票を付けない統括の応答と同じ
        const plain = await callMcpTool(h.orch.client, 'get_board', { scope: 'thread', work_no: h.workNo });
        assert.equal(plain.outcome, 'unchanged');
        assert.ok(plain.external.length > 0, '盤面に既存の外部項目があること');
        assertBriefMatches(board, file, plain.external.length);
        assert.deepEqual(board.external.slice(0, plain.external.length), plain.external);

        const rows = logRows(h, 'get_board', String(answerRec.launchId));
        const n = rows[0]?.detailObj?.brief_attached;
        assert.ok(typeof n === 'number' && n > 0);

        const queue = await callMcpTool(conn.client, 'get_board', { scope: 'my_queue' });
        assert.equal(queue.outcome, 'unchanged');
        assert.equal(briefOf(queue), undefined);
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });
});

describe('Issue 40 AC-4：失効と、大きさの上限', () => {
  it('失効した識別子の新しい呼出しには hub.brief が無く、記録済みの返し直しにも付かない。行は cached・revoked_lookup のまま', async () => {
    const h = await startHub({ launchTimeoutMs: 5000 });
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const k = h.key('claim');
        const first = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: k });
        assert.equal(first.outcome, 'accepted');
        assert.ok(briefOf(first) !== undefined);
        const recorded = h.hub.db.prepare('SELECT response_json FROM idempotency WHERE idem_key = ?').get(k) as {
          response_json: string;
        };
        h.clock.advanceMs(6000);

        // (i) 新しい呼出し
        const board = await callMcpTool(conn.client, 'get_board', { scope: 'thread' });
        assert.equal(board.outcome, 'rejected');
        assert.equal(board.rejection?.category, 'revoked');
        assert.equal(briefOf(board), undefined);
        const fresh = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
        assert.equal(fresh.outcome, 'rejected');
        assert.equal(fresh.rejection?.category, 'revoked');
        assert.equal(briefOf(fresh), undefined);

        // (ii) 記録済みの返し直し
        const replay = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: k });
        assert.deepEqual(replay, JSON.parse(recorded.response_json));
        assert.equal(briefOf(replay), undefined);
        const last = logRows(h, 'claim_contract', String(rec.launchId)).at(-1);
        assert.equal(last?.detailObj?.cached, true);
        assert.equal(last?.detailObj?.revoked_lookup, true);
        assert.equal(last?.detailObj?.brief_attached, undefined);
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });

  it('上限を超える依頼票：truncated=true。hub の部分は元と等しく、external は先頭部分に切り詰められ、合計が上限以下', async () => {
    const h = await startHub({ requirement: BIG.repeat(10), acceptance: Array.from({ length: 50 }, () => BIG) });
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const file = JSON.parse(briefFileOf(h, rec.launchId)) as BriefFile;
      assert.ok(Buffer.byteLength(briefFileOf(h, rec.launchId)) > BRIEF_MAX_BYTES, '元が上限を超えていること');
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const res = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
        assert.equal(res.outcome, 'accepted');
        const brief = briefOf(res);
        assert.ok(brief !== undefined);
        assert.equal(brief.truncated, true);
        const { notice: _n, external_range: range, truncated: _t, ...rest } = brief;
        assert.deepEqual(rest, file.hub);
        const items = res.external.slice(range.start, range.start + range.count);
        assert.equal(items.length, file.external.length);
        items.forEach((it, i) => {
          const orig = file.external[i];
          assert.ok(orig !== undefined);
          assert.equal(it.source, orig.source);
          assert.equal(it.author_kind, orig.author_kind);
          assert.ok(orig.untrusted_text.startsWith(it.untrusted_text));
        });
        assert.ok(briefPayloadSize(brief, items) <= BRIEF_MAX_BYTES);
        const row = logRows(h, 'claim_contract').at(0);
        assert.ok(typeof row?.detailObj?.brief_attached === 'number');
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });

  it('hub の部分だけで上限を超えるときは、依頼票を付けず brief_omitted を返す（上限を小さくして確かめる）', () => {
    const content = JSON.stringify({
      hub: { work_no: 'X', task: 'あ'.repeat(500) },
      external: [{ author_kind: 'orchestrator', source: 's', untrusted_text: 'x' }],
    });
    assert.deepEqual(buildBriefParts(content, 0, 300), { omitted: 'too_large' });
    const ok = buildBriefParts(content, 0, 100000);
    assert.ok('brief' in ok);
    const broken = buildBriefParts('{', 0);
    assert.deepEqual(broken, { omitted: 'invalid' });
  });
});

describe('Issue 40：上限を超えて付けない場合（ハブ経由）', () => {
  it('hub の部分だけで上限を超える依頼票は、応答に hub.brief が無く、detail に brief_omitted（too_large）が残る', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      // 上限は固定なので、表に、hub の部分だけで上限を超える依頼票を直接入れる
      const huge = JSON.stringify({ hub: { work_no: 'X', task: 'あ'.repeat(100000) }, external: [] });
      (h.hub.jobs as unknown as { briefs: Map<number, string> }).briefs.set(rec.launchId, huge);
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const res = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
        assert.equal(res.outcome, 'accepted');
        assert.equal(briefOf(res), undefined);
        const row = logRows(h, 'claim_contract', String(rec.launchId)).at(0);
        assert.equal(row?.detailObj?.brief_omitted, 'too_large');
        assert.equal(row?.detailObj?.brief_attached, undefined);
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });
});

describe('Issue 40 AC-5：依頼票の表', () => {
  it('① 起動の準備の後、getBrief が書き出した brief.json と一字一句等しい', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      assert.equal(h.hub.jobs.getBrief(rec.launchId), briefFileOf(h, rec.launchId));
    } finally {
      await h.stop();
    }
  });

  it('② 終了の記録の後は消える（正常の終了）', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      assert.ok(h.hub.jobs.getBrief(rec.launchId) !== undefined);
      rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await h.hub.jobs.drainJobs();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(h.hub.jobs.getBrief(rec.launchId), undefined);
    } finally {
      await h.stop();
    }
  });

  it('② 終了の記録の後は消える（停止）', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      await h.hub.jobs.killLaunch(rec.launchId, 'killed');
      rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(h.hub.jobs.getBrief(rec.launchId), undefined);
    } finally {
      await h.stop();
    }
  });

  it('② 書出しの失敗、起動前の再照合の不一致、枠が止められている場合は、起動せず、表から消える', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i40-fail-'));
    try {
      for (const mode of ['write_fail', 'recheck_mismatch', 'slot_blocked'] as const) {
        const clock = new FakeClock();
        const git = new FakeHubGitPort();
        const launcher = new HookedLauncher(git);
        const orchToken = 'orch-token-issue40-fail';
        const hub = createHub({
          dbPath: ':memory:',
          config: makeTestConfig(),
          orchestratorTokenHash: hashToken(orchToken),
          hubHomeDir: tmpDir,
          launcher,
          git,
          workerRuntime: createTestWorkerRuntime(tmpDir),
          now: clock.now,
        });
        const seen: number[] = [];
        launcher.onBriefWrite = (launchId) => {
          seen.push(launchId);
          if (mode === 'write_fail') {
            return {
              ok: false,
              error: { code: 'io_error', message: '試験用の失敗' },
            } as unknown as LauncherResult<never>;
          }
          if (mode === 'recheck_mismatch') {
            hub.db.prepare('UPDATE tickets SET last_transition_seq = last_transition_seq + 100').run();
          } else {
            const slot = hub.db.prepare("SELECT id FROM roster_slots WHERE phase = 'design' LIMIT 1").get() as {
              id: number;
            };
            const ticketRow = hub.db.prepare('SELECT id FROM tickets LIMIT 1').get() as { id: number };
            const asgRow = hub.db.prepare('SELECT id FROM assignees WHERE slot_id = ? LIMIT 1').get(slot.id) as {
              id: number;
            };
            const cloneRow = hub.db.prepare('SELECT id FROM clones WHERE slot_id = ? LIMIT 1').get(slot.id) as {
              id: number;
            };
            hub.db
              .prepare(
                `INSERT INTO launches (
                  id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json,
                  home, path_env, clone_id, start_commit, deadline_at, started_at, ended_at, end_reason,
                  revoked_at, revoke_reason, purpose
                ) VALUES (9999, ?, ?, ?, 1, ?, 'w', 'claude', '[]', '/tmp', '/usr/bin', ?, '1111111111111111111111111111111111111111', '2026-01-01T01:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 'killed', '2026-01-01T00:00:01.000Z', 'killed', 'work')`,
              )
              .run(asgRow.id, ticketRow.id, slot.id, hashToken('blocked-tok'), cloneRow.id);
            hub.db
              .prepare(
                `INSERT INTO launch_end_unconfirmed (launch_id, detected_at, reason, remaining_count, confirmed_at, confirmed_by_uid)
                 VALUES (9999, '2026-01-01T00:00:01.000Z', 'processes_remaining', 1, NULL, NULL)`,
              )
              .run();
          }
          return undefined;
        };
        const orch = await connectInMemoryMcp(hub, orchToken, orchToken);
        try {
          const post = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
            idempotency_key: 'fail_post_00001',
            project: 'demo',
            requirement: '要件',
            acceptance: ['条件'],
          });
          assert.equal(post.outcome, 'accepted');
          if (post.outcome !== 'accepted') return;
          await callMcpTool(orch.client, 'propose_roster', {
            idempotency_key: 'fail_roster_0001',
            work_no: post.hub.work_no,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          await hub.jobs.drainJobs();
          assert.ok(seen.length >= 1, `${mode}: 書出しに入ったこと`);
          assert.equal(launcher.launched.length, 0, `${mode}: 起動しなかったこと`);
          for (const id of seen) assert.equal(hub.jobs.getBrief(id), undefined, `${mode}: 表から消えたこと`);
        } finally {
          await orch.close();
          await hub.close();
        }
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('③ 表に無い起動の claim_contract は、受理されても hub.brief を持たず、detail.brief_omitted がある', async () => {
    const h = await startHub();
    try {
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      (h.hub.jobs as unknown as { briefs: Map<number, string> }).briefs.delete(rec.launchId);
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const res = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: h.key('claim') });
        assert.equal(res.outcome, 'accepted');
        assert.equal(briefOf(res), undefined);
        const row = logRows(h, 'claim_contract', String(rec.launchId)).at(0);
        assert.equal(row?.detailObj?.brief_omitted, 'not_found');
      } finally {
        await conn.close();
      }
    } finally {
      await h.stop();
    }
  });

  it('④ ハブを作り直した後、前の起動の識別子による呼出しは失効で拒否され、hub.brief が無い', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i40-db-'));
    const dbPath = path.join(dir, 'ledger.db');
    try {
      const h = await startHub({ dbPath });
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const token = rec.token;
      const orchToken = h.orchToken;
      await h.stop();

      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i40-re-'));
      const git = new FakeHubGitPort();
      const hub2 = createHub({
        dbPath,
        config: makeTestConfig(),
        orchestratorTokenHash: hashToken(orchToken),
        hubHomeDir: tmpDir,
        launcher: new FakeLauncherPort(git),
        git,
        workerRuntime: createTestWorkerRuntime(tmpDir),
        now: new FakeClock('2026-12-10T00:00:00.000Z').now,
      });
      try {
        assert.equal(hub2.jobs.getBrief(rec.launchId), undefined);
        const conn = await connectInMemoryMcp(hub2, token, orchToken);
        try {
          const board = await callMcpTool(conn.client, 'get_board', { scope: 'thread' });
          assert.equal(board.outcome, 'rejected');
          assert.equal(board.rejection?.category, 'revoked');
          assert.equal(briefOf(board), undefined);
          const claim = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: 'after_restart_01' });
          assert.equal(claim.outcome, 'rejected');
          assert.equal(briefOf(claim), undefined);
        } finally {
          await conn.close();
        }
      } finally {
        await hub2.close();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Issue 40 AC-9：依頼票を付けても、operation_log の行と J-07a の判定が変わらない', () => {
  async function scenario(strip: boolean) {
    const h = await startHub();
    try {
      seedDesignFiles(h);
      const stripAll = () => {
        if (!strip) return;
        const briefs = (h.hub.jobs as unknown as { briefs: Map<number, string> }).briefs;
        briefs.clear();
      };
      stripAll();
      const rec = h.launcher.launched[0];
      assert.ok(rec !== undefined);
      const conn = await connectInMemoryMcp(h.hub, rec.token, h.orchToken);
      try {
        const k = 'ac9_claim_00001';
        await callMcpTool(conn.client, 'claim_contract', { idempotency_key: k });
        await callMcpTool(conn.client, 'claim_contract', { idempotency_key: k });
        await callMcpTool(conn.client, 'claim_contract', { idempotency_key: 'ac9_claim_00002' });
        await callMcpTool(conn.client, 'get_board', { scope: 'thread' });
        h.launcher.setCloneHead(rec.clonePath, COMMIT_DESIGN_1);
        h.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
        await callMcpTool(conn.client, 'submit_deliverable', {
          idempotency_key: 'ac9_deliv_00001',
          target_commit: COMMIT_DESIGN_1,
          report: { summary: '設計書', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          design: { doc_path: 'docs/design.md' },
        });
      } finally {
        await conn.close();
      }
      await h.hub.jobs.drainJobs();
      await callMcpTool(h.orch.client, 'post_message', {
        idempotency_key: 'ac9_msg_000001',
        work_no: h.workNo,
        kind: 'question',
        to: ['design'],
        summary: '設計の要点を1文で',
      });
      await h.hub.jobs.drainJobs();
      stripAll();
      const answerRec = h.launcher.launched.at(-1);
      assert.ok(answerRec !== undefined && answerRec.launchId !== rec.launchId);
      const conn2 = await connectInMemoryMcp(h.hub, answerRec.token, h.orchToken);
      try {
        await callMcpTool(conn2.client, 'get_board', { scope: 'thread' });
        await callMcpTool(conn2.client, 'get_board', { scope: 'my_queue' });
      } finally {
        await conn2.close();
      }
      const rows = h.hub.db
        .prepare('SELECT caller_kind, caller_ref, operation, result, reject_category FROM operation_log ORDER BY id')
        .all();
      const { judgeFirstCall } = await import('../../src/hubgit/verify/first-call.ts');
      const j = judgeFirstCall(h.hub.db, ['claude'], { completed: true });
      return { rows, j07a: { status: j.status, groups: j.groups, summary: j.summary } };
    } finally {
      await h.stop();
    }
  }

  it('同じ呼出しの列を、依頼票を付ける版と付けない版で流すと、行の数・operation・result・reject_category・並びと J-07a が等しい', async () => {
    const withBrief = await scenario(false);
    const without = await scenario(true);
    assert.ok(withBrief.rows.length > 5);
    assert.deepEqual(withBrief.rows, without.rows);
    assert.deepEqual(withBrief.j07a, without.j07a);
  });
});
