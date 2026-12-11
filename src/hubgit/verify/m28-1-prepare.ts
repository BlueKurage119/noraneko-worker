import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hubHomeChmodLine, sudoLines } from './m12-1-prepare.ts';
import {
  backupRestoreLine,
  checkHubStopped,
  confirmBackupAfterSudo,
  consoleIo,
  formatOutput,
  HUB_RUNNING_NEXT,
  HUB_RUNNING_NOTE,
  type ItemRecord,
  type M12Io,
  type M12Layout,
  m12ModelTable,
  missingRosterModels,
  oldBackupRestoreLine,
  type PortProbe,
  planConfigBackup,
  removeResetArtifacts,
  resolvePrepareRoster,
  rosterOf,
  runCommand,
  StopError,
  showSudoBlock,
  stopOptions,
  tally,
  tallyLine,
  writeTestPassphrase,
} from './m12-common.ts';
import {
  areaLinkProblem,
  buildM28Instructions,
  decideStart28,
  inspectWorkArea,
  type M28State,
  m28Layout,
  readState28,
  recordStage28,
  reportStop28,
  stageLabel28,
  writeState28,
} from './m28-common.ts';

// 1本目：準備（設計書 3.4 の段1-1〜1-5）。sudo は実行しない。sudo の行は、表示だけして、監督が別の端末で流す。

// 試験用の本線の README.md の最初の1行（チケットB の題材が、この末尾へ1行を足す）
const README_FIRST_LINE = '# m28 の試験用のリポジトリ';

export interface PrepareEnv {
  layout: M12Layout;
  argv: readonly string[];
  io: M12Io;
  // 段1-3 の合言葉の日付（試験が固定する）
  now?: () => Date;
  // --reset の前の、台帳の -wal の確かめの待ち（ミリ秒）
  walWaitMs?: number;
  // ポートの確かめの差し替え（試験が、待受けも接続もしない形にする）
  probe?: (port: number) => Promise<PortProbe>;
  // 段1-4 の npm run check（試験が代役を渡す）
  runNpmCheck?: () => { code: number; out: string };
  // 段1-3 で写す AGENTS.md の場所（既定は、いまのフォルダーの AGENTS.md）
  agentsPath?: string;
}

interface Ctx {
  env: PrepareEnv;
  layout: M12Layout;
  io: M12Io;
  state: M28State;
  items: Record<string, ItemRecord>;
  // 段1-2 の権限の確かめが済むまでは、結果ファイルを書かない
  hold: boolean;
}

function saveState(ctx: Ctx): void {
  // ハブの領域が（監督の sudo の後に）できるまでは、結果ファイルを書けない
  if (!ctx.hold && existsSync(ctx.layout.M12.hubHome)) {
    writeState28(ctx.layout.FILES.state, ctx.state);
  }
}

function markStage(ctx: Ctx, id: string, status: '完了' | '止まった', note?: string): void {
  if (!ctx.hold && existsSync(ctx.layout.M12.hubHome)) {
    recordStage28(ctx.layout.FILES.state, ctx.state, id, status, note);
  } else {
    ctx.state.stages[id] = { status, at: new Date().toISOString(), ...(note !== undefined ? { note } : {}) };
  }
}

function setItem(ctx: Ctx, id: string, status: ItemRecord['status'], summary: string): void {
  ctx.items[id] = { status, summary };
  ctx.state.items[id] = { status, summary };
  ctx.io.out(`${id}\t${status}\t${summary}`);
}

// 段1-1 前提の点検
function stage11(ctx: Ctx): void {
  const { io, layout } = ctx;
  const { M12 } = layout;
  io.out(`== ${stageLabel28('1-1')}`);
  const major = Number(process.versions.node.split('.')[0]);
  if (!(major >= 24)) {
    throw new StopError('1-1', `Node.js の版が24未満です（${process.versions.node}）`, 'Node.js 24 以上で流し直す');
  }
  const git = runCommand('git', ['--version']);
  if (git.code !== 0) {
    throw new StopError('1-1', 'git を実行できません', 'git を使える状態にして流し直す');
  }
  io.out(`Node.js ${process.versions.node}／${git.out.trim()}`);
  if (!existsSync(M12.launcherWrapper)) {
    throw new StopError(
      '1-1',
      '起動係（launcher-wrapper）が見つかりません',
      'docs/setup/launcher-setup.md の手順で、監督が起動係を設置する',
    );
  }
  let cfg: { clis?: Record<string, { executable?: string }> };
  try {
    cfg = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as typeof cfg;
  } catch {
    throw new StopError(
      '1-1',
      '起動係の設定（launcher-config.json）を読めません',
      '起動係の設定を点検する（docs/setup/launcher-setup.md）',
    );
  }
  // 編成は設計 codex・製造 codex・検収 copilot。agy は使わない（見ない）
  for (const cli of ['codex', 'copilot']) {
    const exe = cfg.clis?.[cli]?.executable;
    if (typeof exe !== 'string' || exe.length === 0) {
      throw new StopError('1-1', `起動係の設定に ${cli} の実行ファイルがありません`, '起動係の設定を直す');
    }
    io.out(`${cli}：起動係の設定にあります`);
  }
  for (const d of ['', 'clones', 'launches', 'checks', 'mirrors']) {
    const p = path.join(M12.workRoot, d);
    if (!existsSync(p)) {
      throw new StopError(
        '1-1',
        `作業の根の下に ${d === '' ? '作業の根' : d} がありません`,
        'docs/setup/launcher-setup.md 4.2 節で作業の根を用意する',
      );
    }
    io.out(`作業の根/${d}：権限 ${(statSync(p).mode & 0o777).toString(8)}`);
  }
  setItem(ctx, 'S-01', '合格', '前提（Node.js・git・起動係・作業の根）を点検した');
}

// 段1-2 sudo の行の表示と、監督の実行の確かめ
async function stage12(ctx: Ctx): Promise<void> {
  const { io, layout } = ctx;
  const { M12, FILES } = layout;
  io.out(`== ${stageLabel28('1-2')}`);

  // 控えの確かめ（読むだけ）。旧控えがあれば、sudo の行は旧控えを戻す1行だけを示して止まる
  const plan = planConfigBackup(layout, ctx.state);
  const backupHelp = '起動係の設定と控えを監督が確かめ、控えを戻すか消してから流し直す';
  if (plan.action === 'old-backup') {
    io.out('前の確認スクリプトが取った控え（旧控え）が残っています。次の1行で設定へ戻してください。');
    showSudoBlock(io, [oldBackupRestoreLine(layout)]);
    throw new StopError('1-2', '旧控えが残っています', '上の1行を流してから、1本目を流し直す');
  }
  if (plan.action === 'stop') {
    throw new StopError('1-2', plan.reason, backupHelp);
  }
  if (plan.action === 'take') {
    ctx.state.config_before_sha256 = plan.before;
    ctx.state.config_after_sha256 = null;
  } else {
    io.out('控えは前の試行のものです。取り直しません');
  }

  io.out(
    '次の行を、別の端末で1行ずつ流してください（sudo の行は、このスクリプトは実行しません）。zsh と bash の両方で通ります。',
  );
  // 控えを取る行は、控えを取り直さないとき（take でないとき）は出さない
  const lines = sudoLines(layout, plan.action === 'take', rosterOf(ctx.state));
  showSudoBlock(io, lines);
  await io.askEnter('別の端末で、上の行を上から順に1行ずつ実行する');
  // sudo の行の後は、領域の確かめが済むまで結果ファイルを書かない
  ctx.hold = true;
  // 控えの照合（読むだけ）。書換え後の値の記録は、場所・持ち主・権限の点検の後に行う
  const confirmed = confirmBackupAfterSudo(layout, ctx.state);
  if (!confirmed.ok) {
    throw new StopError('1-2', confirmed.reason, backupHelp);
  }
  // 領域の実体を確かめるまで、結果ファイルを書かない
  const link = areaLinkProblem(layout);
  if (link !== null) {
    throw new StopError('1-2', link, '領域をシンボリックリンクでない実体にしてから、1本目を流し直す');
  }
  // 権限の確かめより前に結果ファイルを書かない。止まったときは、書換えが済んだ設定を控えから戻してから流し直す
  const permNext = (head: string): string =>
    `${head}。控えを設定へ戻す行（${backupRestoreLine(layout)}）も流してから、1本目を流し直す`;
  const uid = process.getuid?.();
  for (const d of [M12.testRepo, M12.hubHome, M12.mirrorsDir]) {
    if (!existsSync(d)) {
      throw new StopError('1-2', `${d} がありません`, permNext('上の sudo の行を流す'));
    }
    if (uid !== undefined && statSync(d).uid !== uid) {
      throw new StopError('1-2', `${d} の持ち主が監督のユーザーではありません`, permNext('上の chown の行を流す'));
    }
  }
  const hubMode = statSync(M12.hubHome).mode & 0o777;
  if (hubMode !== 0o700) {
    throw new StopError(
      '1-2',
      `${M12.hubHome} の権限が 0700 ではありません（${hubMode.toString(8)}）`,
      permNext(`次の行を流す：${hubHomeChmodLine(layout)}`),
    );
  }
  ctx.state.config_after_sha256 = confirmed.after;
  // ここまで来て初めて結果ファイルを書く
  ctx.hold = false;
  saveState(ctx);
  let cfg: {
    write_file?: { launch_dir?: string[] };
    clis?: Record<string, { models?: string[] }>;
    mirrors?: Array<{ mirror_path: string; source_repo_path: string }>;
  };
  try {
    cfg = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as typeof cfg;
  } catch {
    throw new StopError('1-2', '起動係の設定を読めません', '上の sudo の行を流し直す');
  }
  const mirrorOk =
    cfg.mirrors?.some((m) => m.mirror_path === M12.testMirror && m.source_repo_path === M12.testRepo) === true;
  const briefOk = cfg.write_file?.launch_dir?.includes('brief.json') === true;
  const modelOk = missingRosterModels(cfg, rosterOf(ctx.state)).length === 0;
  if (!mirrorOk || !briefOk || !modelOk) {
    throw new StopError(
      '1-2',
      `起動係の設定が足りません（写し=${String(mirrorOk)}、brief.json=${String(briefOk)}、モデル=${String(modelOk)}）`,
      '上の起動係の設定を直す行を流し直す',
    );
  }
  if (!existsSync(FILES.workerHome)) {
    throw new StopError('1-2', '受注者のホームの控えがありません', '上の最後の行（受注者のホームを控える行）を流す');
  }
  const workerHome = readFileSync(FILES.workerHome, 'utf8').trim();
  if (!path.isAbsolute(workerHome) || workerHome === os.homedir()) {
    throw new StopError(
      '1-2',
      '受注者のホームの控えが不正です（監督のホームと同じ、又は絶対パスでない）',
      '上の最後の行を流し直す',
    );
  }
  setItem(ctx, 'S-02', '合格', 'sudo の行の結果（場所の持ち主・権限・起動係の設定と控え・受注者のホーム）を点検した');
}

function whichGit(): string {
  const r = runCommand('which', ['git']);
  const p = r.out.trim();
  if (r.code !== 0 || !path.isAbsolute(p)) {
    throw new StopError('1-3', 'git の場所を取れません', 'git を PATH に通して流し直す');
  }
  return p;
}

// 段1-3 試験用のリポジトリ・ハブの領域と設定の作成
function stage13(ctx: Ctx): void {
  const { io, layout } = ctx;
  const { M12, FILES } = layout;
  io.out(`== ${stageLabel28('1-3')}`);
  const supervisor = os.userInfo().username;
  if (existsSync(path.join(M12.testRepo, '.git'))) {
    throw new StopError('1-3', '試験用のリポジトリが既にあります', '--reset を付けて、1本目を流し直す');
  }
  const gitSteps: string[][] = [
    ['init', '-b', 'main'],
    ['config', 'user.name', supervisor],
    ['config', 'user.email', 'supervisor@example.invalid'],
  ];
  for (const a of gitSteps) {
    const r = runCommand('git', ['-C', M12.testRepo, ...a]);
    if (r.code !== 0)
      throw new StopError('1-3', `git ${a[0]} に失敗しました`, '試験用のリポジトリの場所の権限を点検する');
  }
  const agents = ctx.env.agentsPath ?? path.resolve('AGENTS.md');
  if (!existsSync(agents)) {
    throw new StopError('1-3', 'リポジトリの根に AGENTS.md がありません', 'リポジトリの根で流す');
  }
  writeFileSync(path.join(M12.testRepo, 'AGENTS.md'), readFileSync(agents));
  // チケットA は ES モジュールで書かせるので、type を module にする。チケットB は README.md に1行を足す
  writeFileSync(
    path.join(M12.testRepo, 'package.json'),
    `${JSON.stringify({ name: 'm28-sample', private: true, type: 'module' })}\n`,
  );
  writeFileSync(path.join(M12.testRepo, 'README.md'), `${README_FIRST_LINE}\n`);
  for (const a of [
    ['add', 'AGENTS.md', 'package.json', 'README.md'],
    ['commit', '-m', '初期コミット'],
  ]) {
    const r = runCommand('git', ['-C', M12.testRepo, ...a]);
    if (r.code !== 0) throw new StopError('1-3', `git ${a[0]} に失敗しました`, '試験用のリポジトリを点検する');
  }
  runCommand('chmod', ['-R', 'go-rwx', M12.testRepo]);

  const workerHome = readFileSync(FILES.workerHome, 'utf8').trim();
  const node = realpathSync(process.execPath);
  const git = whichGit();
  const config = {
    mcp_port: M12.mcpPort,
    ui_port: M12.uiPort,
    launcher_command: M12.launcherWrapper,
    worker_user: M12.workerUser,
    launch_timeout_ms: M12.launchTimeoutMs,
    return_limit: 3,
    model_table: m12ModelTable(rosterOf(ctx.state)),
    projects: [
      {
        name: M12.projectName,
        repo_path: M12.testRepo,
        mirror_path: M12.testMirror,
        default_base_branch: 'main',
        supervisor_git: { name: supervisor, email: 'supervisor@example.invalid' },
        checks: [
          {
            name: 'verify-deliverable',
            argv: [node, '-e', 'if(!require("node:fs").existsSync("src/textstats/index.js"))process.exit(1);'],
            required: true,
            timeout_ms: 10000,
          },
          {
            name: 'verify-tests',
            argv: [node, '--test', 'test/textstats.test.js'],
            required: true,
            timeout_ms: 60000,
          },
        ],
      },
    ],
    worker_runtime: {
      work_root: M12.workRoot,
      git_path: git,
      worker_home: workerHome,
      path: Array.from(
        new Set([path.dirname(node), path.dirname(git), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']),
      ),
      claude_allowed_tools: ['Read', 'Edit', 'Write', 'Bash'],
      agy_skip_permissions: true,
    },
  };
  writeFileSync(FILES.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(FILES.config, 0o600);
  const mcp = {
    mcpServers: {
      hub: {
        type: 'http',
        url: `http://127.0.0.1:${M12.mcpPort}/mcp`,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: 接続設定には、環境変数の参照をそのまま書く（認証の中身は書かない）
        headers: { Authorization: 'Bearer ${NRK_ORCHESTRATOR_TOKEN}' },
      },
    },
  };
  writeFileSync(FILES.orchestratorMcp, `${JSON.stringify(mcp)}\n`, { mode: 0o600 });
  chmodSync(FILES.orchestratorMcp, 0o600);
  writeFileSync(FILES.instructions, buildM28Instructions(M12, rosterOf(ctx.state)), { mode: 0o600 });
  // 試験用の合言葉（試験のためにわざと弱くした固定の値。ハブが起動のときに読む。値は画面にも結果ファイルにも出さない）
  writeTestPassphrase(layout, ctx.env.now?.() ?? new Date());
  setItem(
    ctx,
    'S-03',
    '合格',
    '試験用のリポジトリ・ハブの設定・統括の接続設定・指示文・試験用の合言葉を作った（認証の中身は書き出していない）',
  );
}

// 段1-4 単体の確かめ
function stage14(ctx: Ctx): void {
  const { io } = ctx;
  io.out(`== ${stageLabel28('1-4')}`);
  const r = (ctx.env.runNpmCheck ?? (() => runCommand('npm', ['run', 'check'])))();
  ctx.state.prepareExitCode = r.code;
  const tail = r.out.trim().split('\n').slice(-6).join('\n');
  io.out(tail);
  if (r.code !== 0) {
    setItem(ctx, 'S-04', '不合格', `npm run check の終了コード ${r.code}`);
    throw new StopError(
      '1-4',
      `npm run check が通りませんでした（終了コード ${r.code}）`,
      '失敗した試験を直してから、1本目を流し直す',
    );
  }
  setItem(ctx, 'S-04', '合格', 'npm run check の終了コード 0');
}

// 段1-5 共有の作業領域の残りの点検（設計書 3.4.1）。一覧は、監督が流す1行が取り、スクリプトが読む
async function stage15(ctx: Ctx): Promise<void> {
  const { io, layout } = ctx;
  io.out(`== ${stageLabel28('1-5')}`);
  try {
    await inspectWorkArea(
      io,
      layout,
      '1-5',
      '中身を確かめ、全部を消す行を流してから、1本目を --reset を付けてもう一度流す（node src/hubgit/verify/m28-1-prepare.ts --reset）',
    );
  } catch (err) {
    if (err instanceof StopError) {
      setItem(ctx, 'S-05', '不合格', err.message);
    }
    throw err;
  }
  setItem(ctx, 'S-05', '合格', '共有の作業領域に残りがない（監督が取った一覧）');
}

// --reset：このスクリプトが作った、試験用の領域の中の、sudo の要らないものを消す
function resetArtifacts(layout: M12Layout, io: M12Io): void {
  const { M12 } = layout;
  removeResetArtifacts(layout);
  if (existsSync(path.join(M12.testRepo, '.git'))) {
    runCommand('chmod', ['-R', 'u+rwX', M12.testRepo]);
    rmSync(path.join(M12.testRepo, '.git'), { recursive: true, force: true });
    for (const f of ['AGENTS.md', 'package.json', 'README.md']) {
      rmSync(path.join(M12.testRepo, f), { force: true });
    }
  }
  io.out(
    '試験用の領域の中の、このスクリプトが作ったものを消しました（共有の領域の物――本線の写し・受注者のクローンなど――は消しません。3本目の片付けの行で示します）。',
  );
}

export async function runPrepare(env: PrepareEnv): Promise<number> {
  const { layout, io } = env;
  const resolved = resolvePrepareRoster(env.argv);
  if (!resolved.ok) {
    // sudo の行を出す前に止まる
    for (const l of resolved.lines) io.err(l);
    return 1;
  }
  const { reset, roster } = resolved;
  // 最初の書込み・削除の前に、領域の実体を確かめる
  const link = areaLinkProblem(layout);
  if (link !== null) {
    io.err(`止まった段：領域の実体の確かめ（${link}）`);
    io.err('次にすること：領域をシンボリックリンクでない実体にしてから、1本目を流し直す');
    return 1;
  }
  let existing: M28State | null = null;
  try {
    existing = readState28(layout.FILES.state);
  } catch (err) {
    // 版が合わない結果ファイルは、--reset のときだけ捨てる
    if (!reset) throw err;
  }
  if (reset) {
    // ハブが動いているかもしれないときは、何も消さずに止まる
    const stopped = await checkHubStopped(layout, stopOptions(env));
    if (!stopped.ok) {
      io.err(`止まった段：--reset の前のハブの停止の確かめ（${HUB_RUNNING_NOTE}${stopped.reason}）`);
      io.err(`次にすること：${HUB_RUNNING_NEXT}`);
      return 1;
    }
    resetArtifacts(layout, io);
  }
  const now = env.now?.();
  const decision = decideStart28(existing, { reset, ...(now !== undefined ? { now } : {}) });
  if (decision.action === 'stop') {
    for (const l of decision.lines) io.out(l);
    return decision.exitCode;
  }
  decision.state.roster = roster;
  const ctx: Ctx = { env, layout, io, state: decision.state, items: {}, hold: false };
  // 控えとの照合の値を、初めからにした結果ファイルへ、すぐ書き戻す
  if (reset) saveState(ctx);
  io.out('のらねこ建設 Issue 28（一時停止からの再開）の確認　1本目：準備');
  io.out(
    '流す順：node src/hubgit/verify/m28-1-prepare.ts、node src/hubgit/verify/m28-2-run.ts、node src/hubgit/verify/m28-3-check.ts',
  );
  try {
    stage11(ctx);
    markStage(ctx, '1-1', '完了');
    await stage12(ctx);
    saveState(ctx);
    markStage(ctx, '1-2', '完了');
    stage13(ctx);
    markStage(ctx, '1-3', '完了');
    stage14(ctx);
    markStage(ctx, '1-4', '完了');
    await stage15(ctx);
    markStage(ctx, '1-5', '完了');
  } catch (err) {
    if (err instanceof StopError) {
      markStage(ctx, err.stage, '止まった', err.message);
      reportStop28(err, io);
      io.out(tallyLine(ctx.items));
      return 1;
    }
    throw err;
  }
  io.out(tallyLine(ctx.items));
  io.out('次にすること：node src/hubgit/verify/m28-2-run.ts を流す');
  return tally(ctx.items).fail > 0 ? 1 : 0;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runPrepare({ layout: m28Layout(), argv: process.argv.slice(2), io: consoleIo() });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '1本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
