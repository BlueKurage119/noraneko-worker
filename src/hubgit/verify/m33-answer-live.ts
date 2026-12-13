import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 試験の代役の受け口（起動係・git）を、ハブへ渡すために使う。実機の確認の道具なので、test 側の代役をそのまま借りる
import {
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from '../../../test/hub/fakes.ts';
import type { ExitFrame, LaunchFrame, WriteFileRequestInput, WriteFileResult } from '../../contracts/launcher.ts';
import type { LaunchCliPortResult, LauncherResult } from '../../contracts/ports.ts';
import { buildWorkerArgs, createHub, hashToken } from '../../hub/index.ts';
import { consoleIo, emitErr, formatOutput, type M12Io } from './m12-common.ts';

// Issue 33 の4.10：回答の起動の指示文を、本物の CLI で1回確かめる（監督が自分のユーザーで流す）。
// 一時フォルダーでハブを起こし、チケットと質問を台帳に用意し、起動係を通さずに CLI を回答の起動の引数と依頼票で1回起こす。
// このスクリプトは sudo を実行せず、/opt と受注者ユーザーに触れず、CLI の認証を読み出さない（CLI が自分で使う）。

export type LiveCli = 'claude' | 'codex' | 'copilot' | 'agy';
const LIVE_CLIS: readonly LiveCli[] = ['claude', 'codex', 'copilot', 'agy'];
const DEFAULT_LIVE_CLI: LiveCli = 'claude';
const LIVE_MODEL = 'default';
const LIVE_TIMEOUT_MS = 10 * 60_000;
const ORCH_TOKEN = 'm33-live-orchestrator-token';
const QUESTION = '設計書の要点を1文で答えてください。';

export function parseLiveArgs(argv: readonly string[]): { cli: LiveCli } {
  let cli: LiveCli = DEFAULT_LIVE_CLI;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? '';
    if (a === '--cli' || a.startsWith('--cli=')) {
      if (a === '--cli') i += 1;
      const v = a === '--cli' ? argv[i] : a.slice('--cli='.length);
      if (v === undefined || !(LIVE_CLIS as readonly string[]).includes(v)) {
        throw new Error('--cli は claude・codex・copilot・agy のどれかを指定します');
      }
      cli = v as LiveCli;
    } else {
      throw new Error('引数は取りません（--cli <claude|codex|copilot|agy> だけを付けられます）');
    }
  }
  return { cli };
}

// 作る一時フォルダーの場所（名前だけを決める。Enter の後に作る）
export function plannedTmpDir(
  base: string = os.tmpdir(),
  rand: () => string = () => randomBytes(4).toString('hex'),
): string {
  return path.join(base, `noraneko-m33-${rand()}`);
}

// 回答の起動で CLI に渡す、権限を外す引数と、許す道具（監督のユーザーのまま、確認なしに動く）
const CLAUDE_ALLOWED_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'mcp__hub__get_board', 'mcp__hub__post_message'];
const PERMISSION_NOTES: Record<LiveCli, string> = {
  claude: `権限：--allowedTools ${CLAUDE_ALLOWED_TOOLS.join(',')} を確認なしに使います（本番の Read・Edit・Write・Bash に、ハブの道具2つを足した形。Bash は一時フォルダーの作業クローンで、監督のユーザーとして動きます）`,
  codex:
    '権限：--sandbox danger-full-access で、承認を求めずに動きます（監督のユーザーのまま、サンドボックスなし）。ハブの道具は承認なしで使います',
  copilot: '権限：--allow-all-tools で、すべての道具を確認なしに使います（監督のユーザーのまま。git push だけは拒否）',
  agy: '権限：権限の確認を外す引数（--dangerously-skip-permissions）は付けません。確認が要る操作は進まず、回答できない可能性があります',
};

// CLI に合わせた、台帳の独立性の判定のためだけの提供元（本物の CLI の提供元と、他の2枠の提供元が重ならないようにする）
const CLI_VENDOR: Record<LiveCli, 'anthropic' | 'openai' | 'google'> = {
  claude: 'anthropic',
  codex: 'openai',
  copilot: 'google',
  agy: 'google',
};
function otherVendors(
  v: 'anthropic' | 'openai' | 'google',
): ['anthropic' | 'openai' | 'google', 'anthropic' | 'openai' | 'google'] {
  const rest = (['anthropic', 'openai', 'google'] as const).filter((x) => x !== v);
  return [rest[0] ?? 'openai', rest[1] ?? 'google'];
}

// 流す前の表示（Enter を待つ前に出す。ここまでは何も起こさない）
export function buildPreamble(params: { cli: LiveCli; tmpDir: string }): string[] {
  const { cli, tmpDir } = params;
  return [
    'のらねこ建設 Issue 33：回答の起動の指示文を、本物の CLI で1回確かめます',
    `使う CLI とモデル：${cli}（モデル ${LIVE_MODEL}。監督のユーザーの CLI の設定と認証を、CLI 自身がそのまま使います）`,
    `監督のユーザーの ${cli} の使用量を、1回の起動の分だけ消費します`,
    '本番の受注者ユーザーではなく、監督のユーザーで、確認なしに動きます（本番より権限の外れた引数を使います）',
    PERMISSION_NOTES[cli],
    `作る一時フォルダー：${tmpDir}（OS の一時フォルダーの下。ハブの台帳・依頼票・作業クローン・CLI の出力が入ります）`,
    `終わった後：台帳と出力の要約を表示します。一時フォルダーは残します（消す1行を表示します）。消す1行：rm -rf ${tmpDir}`,
    '/opt と受注者ユーザーには触りません。sudo は使いません',
    'CLI の認証（キーチェーン・トークン・設定フォルダーの認証ファイル）を、このスクリプトは読み出しません',
  ];
}

export interface LiveOutcome {
  answerPosts: number;
  replyToQuestion: boolean;
  deliveries: number;
  verdicts: number;
  launchEndReason: string | null;
  launchExitCode: number | null;
}

// 合格の条件：回答の起動の中で、種類 answer の投稿が1件、reply_to_post_id が質問を指し、納品・判定が0件
export function judgeOutcome(o: LiveOutcome): boolean {
  return o.answerPosts === 1 && o.replyToQuestion && o.deliveries === 0 && o.verdicts === 0;
}

export function outcomeLines(o: LiveOutcome): string[] {
  return [
    `回答の起動の終わり方：${o.launchEndReason ?? '不明'}（終了コード ${o.launchExitCode ?? '不明'}）`,
    `種類 answer の投稿の数：${o.answerPosts}`,
    `reply_to_post_id が質問を指す：${o.replyToQuestion ? 'はい' : 'いいえ'}`,
    `納品の数：${o.deliveries}、判定の数：${o.verdicts}`,
    `結果：${judgeOutcome(o) ? '合格（回答の投稿が1件で、納品・判定は0件）' : '不合格'}`,
  ];
}

export interface LiveEnv {
  argv: readonly string[];
  io: M12Io;
  // 一時フォルダーの名前（試験が固定する）
  tmpDir?: string;
  // Enter の後の動き（試験が代役を渡す。既定は本物の CLI を起こす）
  execute?: (ctx: { cli: LiveCli; tmpDir: string; io: M12Io }) => Promise<LiveOutcome>;
}

export async function runLive(env: LiveEnv): Promise<number> {
  const { io } = env;
  const { cli } = parseLiveArgs(env.argv);
  const tmpDir = env.tmpDir ?? plannedTmpDir();
  for (const l of buildPreamble({ cli, tmpDir })) io.out(l);
  await io.askEnter('内容を確かめ、流してよければ');
  // ここまでは、CLI も一時フォルダーも起こしていない
  const outcome = await (env.execute ?? executeLive)({ cli, tmpDir, io });
  for (const l of outcomeLines(outcome)) io.out(l);
  io.out(`一時フォルダーを残しています。消す1行：rm -rf ${tmpDir}`);
  return judgeOutcome(outcome) ? 0 : 1;
}

// ---- 本物の CLI を起こす部分（待受けを使う。検収の環境では流さない） ----

const PASS_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'TMPDIR', 'CODEX_HOME'];

class LiveLauncher extends FakeLauncherPort {
  hubDb: import('node:sqlite').DatabaseSync | null = null;
  readonly children = new Map<number, ReturnType<typeof spawn>>();
  private readonly tmp: string;
  constructor(git: FakeHubGitPort, tmp: string) {
    super(git);
    this.tmp = tmp;
  }

  override async writeFile(req: WriteFileRequestInput): Promise<LauncherResult<WriteFileResult>> {
    await super.writeFile(req);
    const filePath =
      req.target.kind === 'launch_dir'
        ? path.join(this.tmp, 'launches', String(req.target.launch_id), req.target.rel_path)
        : path.join(req.target.clone_path, req.target.rel_path);
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileSync(filePath, req.content, { mode: req.mode ?? 0o600 });
    chmodSync(filePath, req.mode ?? 0o600);
    return {
      ok: true,
      result: { path: filePath, sha256: createHash('sha256').update(req.content, 'utf8').digest('hex') },
    };
  }

  override async createClone(req: Parameters<FakeLauncherPort['createClone']>[0]) {
    const res = await super.createClone(req);
    mkdirSync(req.clone_path, { recursive: true, mode: 0o700 });
    return res;
  }

  override async killProcessGroup(req: Parameters<FakeLauncherPort['killProcessGroup']>[0]) {
    const child = this.children.get(req.pgid);
    if (child !== undefined) {
      child.kill('SIGKILL');
      return { ok: true as const, result: { status: 'killed' as const, remaining: 0 } };
    }
    return await super.killProcessGroup(req);
  }

  override async launchCli(
    req: Parameters<FakeLauncherPort['launchCli']>[0],
    onFrame: (f: LaunchFrame) => void,
  ): Promise<LaunchCliPortResult> {
    const purpose = this.hubDb?.prepare('SELECT purpose FROM launches WHERE id = ?').get(req.launch_id) as
      | { purpose: string }
      | undefined;
    if (purpose?.purpose !== 'answer') return await super.launchCli(req, onFrame);
    // 回答の起動だけを、本物の CLI で起こす（作業の起動は代役のまま）
    const env: Record<string, string> = {};
    for (const k of PASS_ENV_KEYS) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    Object.assign(env, req.env);
    return await new Promise((resolve) => {
      const child = spawn(req.cli, req.args, { cwd: req.clone_path, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const pid = child.pid ?? 0;
      let started = false;
      const timer = setTimeout(() => child.kill('SIGKILL'), LIVE_TIMEOUT_MS);
      child.once('spawn', () => {
        started = true;
        this.children.set(pid, child);
        onFrame({ type: 'started', pgid: pid, pg_started_at: new Date().toString() });
      });
      child.stdout?.on('data', (d: Buffer) => onFrame({ type: 'stdout', data_b64: d.toString('base64') }));
      child.stderr?.on('data', (d: Buffer) => onFrame({ type: 'stderr', data_b64: d.toString('base64') }));
      child.once('error', (err) => {
        clearTimeout(timer);
        const exit: ExitFrame = { type: 'exit', code: 127, signal: null };
        emitErr(`CLI を起こせませんでした（${(err as NodeJS.ErrnoException).code ?? 'error'}）`);
        onFrame(exit);
        resolve({ ok: true, result: { exit } });
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        this.children.delete(pid);
        const exit: ExitFrame = { type: 'exit', code, signal };
        if (started) onFrame(exit);
        resolve({ ok: true, result: { exit } });
      });
    });
  }
}

async function waitUntil(cond: () => boolean, limitMs: number): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return cond();
}

export async function executeLive(ctx: { cli: LiveCli; tmpDir: string; io: M12Io }): Promise<LiveOutcome> {
  const { cli, tmpDir, io } = ctx;
  mkdirSync(tmpDir, { mode: 0o700 });
  const hubHome = path.join(tmpDir, 'hub-home');
  mkdirSync(hubHome, { mode: 0o700 });
  const git = new FakeHubGitPort();
  const launcher = new LiveLauncher(git, tmpDir);
  const config = makeTestConfig({
    launch_timeout_ms: LIVE_TIMEOUT_MS + 60_000,
    // 設計枠だけが本物の CLI で起きる。製造・検収の枠は起きないので、名前は台帳の独立性の判定のためだけにある
    model_table: [
      { cli, model: LIVE_MODEL, model_vendor: CLI_VENDOR[cli] },
      { cli: 'codex', model: 'm33-build', model_vendor: otherVendors(CLI_VENDOR[cli])[0] },
      { cli: 'agy', model: 'm33-accept', model_vendor: otherVendors(CLI_VENDOR[cli])[1] },
    ],
  });
  const hub = createHub({
    dbPath: path.join(hubHome, 'ledger.db'),
    config,
    orchestratorTokenHash: hashToken(ORCH_TOKEN),
    hubHomeDir: hubHome,
    launcher,
    git,
    workerRuntime: {
      home: path.join(tmpDir, 'worker-home'),
      pathEnv: process.env.PATH ?? '/usr/bin:/bin',
      clonesDir: path.join(tmpDir, 'clones'),
      buildArgs: (p) =>
        buildWorkerArgs({
          ...p,
          // 本番と同じ Read・Edit・Write・Bash に、ハブの道具を足す（前置きにも出す）
          claudeAllowedTools: CLAUDE_ALLOWED_TOOLS,
          agySkipPermissions: false,
        }),
    },
    log: (line) => io.out(line),
  });
  launcher.hubDb = hub.db;
  const http = await hub.startHttp(0);
  io.out(`ハブを起こしました（${http.url}）`);
  const orch = await connectInMemoryMcp(hub, ORCH_TOKEN, ORCH_TOKEN);
  let answerLaunchId = 0;
  try {
    const post = await callMcpTool<{ work_no: string }>(orch.client, 'post_contract', {
      idempotency_key: 'm33_post_0001',
      project: 'demo',
      requirement: 'Issue 33 の回答の起動の確かめ',
      acceptance: ['条件'],
    });
    if (post.outcome !== 'accepted') throw new Error('起票に失敗しました');
    const workNo = post.hub.work_no;
    await callMcpTool(orch.client, 'propose_roster', {
      idempotency_key: 'm33_roster_0001',
      work_no: workNo,
      slots: [
        { phase: 'design', cli, model: LIVE_MODEL },
        { phase: 'build', cli: 'codex', model: 'm33-build' },
        { phase: 'accept', cli: 'agy', model: 'm33-accept' },
      ],
    });
    await hub.jobs.drainJobs();
    // 設計担当（代役）が納品する。納品の済んだ設計担当に、質問ができるようになる
    const design = launcher.launched[0];
    if (design === undefined) throw new Error('設計の起動がありません');
    const conn = await connectInMemoryMcp(hub, design.token, ORCH_TOKEN);
    try {
      await callMcpTool(conn.client, 'claim_contract', { idempotency_key: 'm33_claim_0001' });
      launcher.setCloneHead(design.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# 設計書（確かめ用）\n');
      const res = await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: 'm33_deliv_0001',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: '設計書', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      if (res.outcome !== 'accepted') throw new Error('設計の納品の用意に失敗しました');
    } finally {
      await conn.close();
    }
    await hub.jobs.drainJobs();
    io.out('質問を投稿します。回答の起動で、本物の CLI を1回起こします（最長10分待ちます）');
    const q = await callMcpTool(orch.client, 'post_message', {
      idempotency_key: 'm33_msg_0001',
      work_no: workNo,
      kind: 'question',
      to: ['design'],
      summary: QUESTION,
    });
    if (q.outcome !== 'accepted') throw new Error('質問の投稿に失敗しました');
    await hub.jobs.drainJobs();
    const row = (): { id: number; ended_at: string | null } | undefined =>
      hub.db.prepare("SELECT id, ended_at FROM launches WHERE purpose = 'answer' ORDER BY id DESC LIMIT 1").get() as
        | { id: number; ended_at: string | null }
        | undefined;
    await waitUntil(() => row() !== undefined, 30_000);
    answerLaunchId = row()?.id ?? 0;
    await waitUntil(() => row()?.ended_at !== null && row() !== undefined, LIVE_TIMEOUT_MS + 30_000);
    const launch = hub.db.prepare('SELECT end_reason, exit_code FROM launches WHERE id = ?').get(answerLaunchId) as
      | { end_reason: string | null; exit_code: number | null }
      | undefined;
    const qPost = hub.db.prepare("SELECT id FROM posts WHERE kind = 'question' ORDER BY id DESC LIMIT 1").get() as
      | { id: number }
      | undefined;
    const answers = hub.db
      .prepare("SELECT id, reply_to_post_id FROM posts WHERE kind = 'answer' AND author_kind = 'assignee'")
      .all() as Array<{ id: number; reply_to_post_id: number | null }>;
    const count = (kind: 'deliverable' | 'verdict'): number =>
      (
        hub.db
          .prepare('SELECT COUNT(*) AS n FROM deliveries WHERE launch_id = ? AND kind = ?')
          .get(answerLaunchId, kind) as { n: number }
      ).n;
    return {
      answerPosts: answers.length,
      replyToQuestion:
        qPost !== undefined && answers.length > 0 && answers.every((a) => a.reply_to_post_id === qPost.id),
      deliveries: count('deliverable'),
      verdicts: count('verdict'),
      launchEndReason: launch?.end_reason ?? null,
      launchExitCode: launch?.exit_code ?? null,
    };
  } finally {
    await orch.close();
    await hub.close();
    io.out(
      `CLI の出力は、${path.join(hubHome, 'launch-output')}/${answerLaunchId}.log にあります（0600。秘密の伏せ字は最善の努力です）`,
    );
  }
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runLive({ argv: process.argv.slice(2), io: consoleIo() });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '確かめの実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
