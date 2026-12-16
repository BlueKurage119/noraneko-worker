import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LauncherPort } from '../../contracts/ports.ts';
import { createLauncherPort } from '../launcher-port.ts';
import { CLAUDE_ALLOWED_TOOLS, hubHomeChmodLine, sudoLines } from './m12-1-prepare.ts';
import {
  backupRestoreLine,
  confirmBackupAfterSudo,
  consoleIo,
  formatOutput,
  type M12Io,
  type M12Layout,
  m12Layout,
  m12ModelTable,
  missingRosterModels,
  oldBackupRestoreLine,
  type PortProbe,
  planConfigBackup,
  probePort,
  rosterIndependenceProblems,
  runCommand,
  StopError,
  showSudoBlock,
  writeTestPassphrase,
} from './m12-common.ts';
import { m28Layout } from './m28-common.ts';
import {
  announceResult,
  archiveState50,
  beginStage,
  defaultOsView,
  describeStageProgress,
  endStage,
  ensureDir,
  inspectWorkArea50,
  m50Layout,
  type OsView,
  shellLineProblems,
  stageDone,
  workEvidenceRoot,
  writeState50,
} from './m50-common.ts';
import {
  buildM51Instructions,
  cliStatusConfigLine,
  hasCliStatusVersion,
  hasCodexStatusVersion,
  launcherReplaceGuide,
  M51_PORTS,
  M51_ROSTER,
  type M51State,
  m51Layout,
  m51Paths,
  m51Targets,
  NotRunStop51,
  newState51,
  readState51,
  reportStop51,
  resolveGitPath,
  STAGE_ORDER_51,
  setupSudoLines,
  stageLabel51,
  workAreaMoveBlocker,
} from './m51-common.ts';

// 1本目：準備（設計書 4.2 の段1-1〜1-4）。sudo は実行しない（段1-3 の確認は、ハブと同じ口の sudo -n の呼出しで、
// 監督が流す確認の中身）。sudo の行は、表示だけして、監督が別の端末で流す。流し直しても、以前の回の結果・台帳・領域を消さない

const README_FIRST_LINE = '# m51 の試験用のリポジトリ';

export interface Prepare51Env {
  layoutFor: (round: number) => M12Layout;
  argv: readonly string[];
  io: M12Io;
  now?: () => Date;
  probe?: (port: number) => Promise<PortProbe>;
  lookupUid?: (user: string) => number | null;
  os?: OsView;
  // 起動係の口（既定は sudo -n で本物）
  launcherFor?: (layout: M12Layout) => LauncherPort;
  // 普段のハブの領域（既定は resolveHubHomeDir）
  normalHubDir?: string;
  sourceRoot?: string;
  agentsPath?: string;
  nodeVersionOverride?: number;
}

function defaultLookupUid(user: string): number | null {
  if (!/^[A-Za-z0-9._-]+$/.test(user)) return null;
  try {
    const out = execFileSync('/usr/bin/id', ['-u', user], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return /^\d+$/.test(out) ? Number(out) : null;
  } catch {
    return null;
  }
}

export function defaultLauncherFor(layout: M12Layout): LauncherPort {
  return createLauncherPort({
    executable: '/usr/bin/sudo',
    fixedArgs: ['-n', '-u', layout.M12.workerUser, '--', layout.M12.launcherWrapper],
  });
}

function parseArgs51(argv: readonly string[]): { newRound: boolean } | { error: string } {
  let newRound = false;
  for (const a of argv) {
    if (a === '--new-round') newRound = true;
    else return { error: `不明な引数です：${a}（使えるのは --new-round だけです）` };
  }
  return { newRound };
}

// 別の確認（m12・m28・m50）の領域・ポートと重ならないこと
export function areaOverlapProblems51(layout: M12Layout): string[] {
  const problems: string[] = [];
  for (const other of [m12Layout(), m28Layout(), m50Layout()]) {
    if (other.M12.hubHome === layout.M12.hubHome) problems.push(`ハブの領域が ${other.M12.hubHome} と同じです`);
    if (other.M12.testRepo === layout.M12.testRepo)
      problems.push(`試験用のリポジトリが ${other.M12.testRepo} と同じです`);
    if (other.M12.testMirror === layout.M12.testMirror)
      problems.push(`本線の写しが ${other.M12.testMirror} と同じです`);
    for (const p of [layout.M12.mcpPort, layout.M12.uiPort]) {
      if (p === other.M12.mcpPort || p === other.M12.uiPort)
        problems.push(`ポート ${p} が ${other.M12.hubHome} の確認と重なります`);
    }
  }
  return problems;
}

interface Ctx {
  env: Prepare51Env;
  layout: M12Layout;
  io: M12Io;
  state: M51State;
  paths: ReturnType<typeof m51Paths>;
  persist: boolean;
  fresh: boolean;
  workAreaChecked: boolean;
  archiveOnPersist: M51State | null;
}

function statePathOrNull(ctx: Ctx): string | null {
  return ctx.persist && existsSync(ctx.layout.M12.hubHome) ? ctx.layout.FILES.state : null;
}

function workerUidOf(ctx: Ctx): number | null {
  return (ctx.env.lookupUid ?? defaultLookupUid)(ctx.layout.M12.workerUser);
}

function launchedRootsOf(ctx: Ctx): string[] {
  return [ctx.layout.M12.workRoot, ctx.layout.M12.installDir];
}

// 共有の作業領域の残りを確かめる（1回の流しで1回だけ）。移す行は、普段のハブと受注者のプロセスがないと確かめられたときだけ示す
async function inspectWorkAreaOnce(ctx: Ctx, stage: string): Promise<void> {
  if (ctx.workAreaChecked) return;
  const found = (ctx.env.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  await inspectWorkArea50(
    ctx.io,
    ctx.layout,
    stage,
    path.join(workEvidenceRoot(ctx.layout), `m51-found-${found}`),
    () =>
      workAreaMoveBlocker({
        os: ctx.env.os ?? defaultOsView(),
        probe: ctx.env.probe ?? probePort,
        workerUid: workerUidOf(ctx),
        launchedRoots: launchedRootsOf(ctx),
        ...(ctx.env.normalHubDir !== undefined ? { normalHubDir: ctx.env.normalHubDir } : {}),
      }),
  );
  ctx.workAreaChecked = true;
}

// 段1-1 共有の作業領域の残りの点検（と、前提・ポート・既設の起動係）
async function stage11(ctx: Ctx): Promise<void> {
  const { io, layout, env } = ctx;
  const { M12 } = layout;
  const major = env.nodeVersionOverride ?? Number(process.versions.node.split('.')[0]);
  if (!(major >= 24)) throw new StopError('1-1', `Node.js の版が24未満です（${major}）`, 'Node.js 24 以上で流し直す');
  const git = runCommand('git', ['--version']);
  if (git.code !== 0) throw new StopError('1-1', 'git を実行できません', 'git を使える状態にして流し直す');
  io.out(`Node.js ${major}／${git.out.trim()}`);

  const overlap = areaOverlapProblems51(layout);
  if (overlap.length > 0) {
    throw new StopError('1-1', `m51 の領域・ポートが他の確認と重なります（${overlap.join('。')}）`, 'm51 の配置を直す');
  }
  const probe = env.probe ?? probePort;
  for (const port of [M12.mcpPort, M12.uiPort]) {
    const r = await probe(port);
    if (r !== 'refused') {
      throw new StopError(
        '1-1',
        `ポート ${port} が ${r === 'open' ? '使われています' : '確かめられませんでした'}`,
        '使っているものを止めてから流し直す',
      );
    }
  }
  if (ctx.fresh && existsSync(ctx.paths.hubDir) && readdirSync(ctx.paths.hubDir).length > 0) {
    throw new StopError(
      '1-1',
      `この回のハブ領域（${ctx.paths.hubDir}）に、結果ファイルのない既存のファイルがあります`,
      '中身を確かめ、監督が別の回の番号へ移すか消してから流し直す（このスクリプトは消さない）',
    );
  }
  if (!existsSync(M12.launcherWrapper)) {
    throw new NotRunStop51(
      '1-1',
      '既設の起動係（launcher-wrapper）が見つかりません',
      'docs/setup/launcher-setup.md の手順で、監督が起動係を設置してから流し直す',
    );
  }
  for (const d of ['clones', 'launches', 'checks', 'mirrors']) {
    if (!existsSync(path.join(M12.workRoot, d))) {
      throw new NotRunStop51(
        '1-1',
        `作業の根の下に ${d} がありません`,
        'docs/setup/launcher-setup.md の手順で作業の根を用意してから流し直す',
      );
    }
  }
  const indep = rosterIndependenceProblems(M51_ROSTER);
  if (indep.length > 0) throw new StopError('1-1', `編成の独立性（${indep.join('。')}）`, 'm51 の編成を直す');
  // 基の領域があれば、ここで共有の作業領域の残りを確かめる。無い初めての回は、段1-2 で基の領域を作った後に確かめる
  if (existsSync(M12.hubHome)) await inspectWorkAreaOnce(ctx, '1-1');
}

// 段1-2 試験用の写し・モデル・cli_status の確認（足りなければ、m50 と同じ形で設定の案内を示す）
async function stage12(ctx: Ctx): Promise<void> {
  const { io, layout, env } = ctx;
  const { M12, FILES } = layout;
  const uid = process.getuid?.();
  const lookup = env.lookupUid ?? defaultLookupUid;

  const plan = planConfigBackup(layout, ctx.state);
  const backupHelp = '起動係の設定と控えを監督が確かめ、控えを戻すか消してから流し直す';
  if (plan.action === 'old-backup') {
    io.out('前の確認スクリプトが取った控え（旧控え）が残っています。次の1行で設定へ戻してください。');
    showSudoBlock(io, [oldBackupRestoreLine(layout)]);
    throw new StopError('1-2', '旧控えが残っています', '上の1行を流してから、1本目を流し直す');
  }
  if (plan.action === 'stop') throw new StopError('1-2', plan.reason, backupHelp);
  if (plan.action === 'take') {
    ctx.state.config_before_sha256 = plan.before;
    ctx.state.config_after_sha256 = null;
  } else {
    io.out('控えは前の試行のものです。取り直しません');
  }

  // 設定を書き換える行を示す前に、普段のハブと受注者のプロセスが動いていないことを確かめる（共有の設定を動いている最中に変えない。指摘06）
  if (plan.action === 'take') {
    const blocked = await workAreaMoveBlocker({
      os: env.os ?? defaultOsView(),
      probe: env.probe ?? probePort,
      workerUid: workerUidOf(ctx),
      launchedRoots: launchedRootsOf(ctx),
      ...(env.normalHubDir !== undefined ? { normalHubDir: env.normalHubDir } : {}),
    });
    if (blocked !== null) {
      throw new StopError(
        '1-2',
        `設定を書き換える前の点検に通りません（${blocked}）`,
        '理由を解いてから、1本目を流し直す',
      );
    }
  }
  const own = [cliStatusConfigLine(layout)];
  const lines = [...sudoLines(layout, plan.action === 'take', M51_ROSTER, true), ...own];
  const bad = own.flatMap((l) => shellLineProblems(l).map((p) => `${p}：${l}`));
  if (bad.length > 0) throw new StopError('1-2', `生成した行に問題があります（${bad.join('。')}）`, 'スクリプトを直す');
  io.out(
    '次の行を、別の端末で1行ずつ流してください（sudo の行は、このスクリプトは実行しません）。zsh と bash の両方で通ります。起動係の設定へ、試験用の写し・設計担当のモデル・claude の version の問合せ（cli_status。確認の後も残します）を足します。',
  );
  showSudoBlock(io, lines);
  await io.askEnter('別の端末で、上の行を上から順に1行ずつ実行する');

  const confirmed = confirmBackupAfterSudo(layout, ctx.state);
  if (!confirmed.ok) throw new StopError('1-2', confirmed.reason, backupHelp);
  const permNext = (head: string): string =>
    `${head}。控えを設定へ戻す行（${backupRestoreLine(layout)}）も流してから、1本目を流し直す`;
  for (const d of [M12.testRepo, M12.hubHome, M12.mirrorsDir]) {
    if (!existsSync(d)) throw new StopError('1-2', `${d} がありません`, permNext('上の sudo の行を流す'));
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
  if (ctx.archiveOnPersist !== null) {
    const kept = archiveState50(FILES.state, ctx.archiveOnPersist);
    io.out(`前の回（回 ${ctx.archiveOnPersist.round}）の結果ファイルを残しました：${kept}`);
    ctx.archiveOnPersist = null;
  }
  ctx.persist = true;
  writeState50(FILES.state, ctx.state);
  await inspectWorkAreaOnce(ctx, '1-2');

  let cfg: {
    write_file?: { launch_dir?: string[] };
    clis?: Record<string, { models?: string[]; allowed_tools?: string[] }>;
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
  const modelOk = missingRosterModels(cfg, M51_ROSTER).length === 0;
  const statusOk = hasCliStatusVersion(cfg);
  if (!mirrorOk || !briefOk || !modelOk || !statusOk) {
    throw new StopError(
      '1-2',
      `起動係の設定が足りません（写し=${String(mirrorOk)}、brief.json=${String(briefOk)}、モデル=${String(modelOk)}、cli_status.claude.version=${String(statusOk)}）`,
      '上の起動係の設定を直す行を流し直す',
    );
  }
  // J-04 は、cli_status に書いていない codex の問合せが precondition になることを確かめる。codex.version があると、確認が成り立たない
  if (hasCodexStatusVersion(cfg)) {
    throw new StopError(
      '1-2',
      '起動係の設定に cli_status.codex.version があります（J-04 の「書いていない CLI は precondition」を確かめられません）',
      '監督が cli_status.codex.version を設定から外し（確認の後に足し直す）、1本目を流し直す',
    );
  }
  const launcherTools = cfg.clis?.claude?.allowed_tools;
  const toolsMatch =
    Array.isArray(launcherTools) &&
    launcherTools.length === CLAUDE_ALLOWED_TOOLS.length &&
    launcherTools.every((t, i) => typeof t === 'string' && t === CLAUDE_ALLOWED_TOOLS[i]);
  if (!toolsMatch) {
    throw new StopError(
      '1-2',
      `許す一覧が合いません（起動係の設定=${Array.isArray(launcherTools) ? launcherTools.join(',') : '（なし）'}、ハブの側=${CLAUDE_ALLOWED_TOOLS.join(',')}）`,
      '上の起動係の設定を直す行を流し直す',
    );
  }
  if (!existsSync(FILES.workerHome))
    throw new StopError('1-2', '受注者のホームの控えがありません', '上の最後の行（受注者のホームを控える行）を流す');
  const workerHome = readFileSync(FILES.workerHome, 'utf8').trim();
  if (!path.isAbsolute(workerHome) || workerHome === os.homedir()) {
    throw new StopError(
      '1-2',
      '受注者のホームの控えが不正です（監督のホームと同じ、又は絶対パスでない）',
      '上の最後の行を流し直す',
    );
  }
  const workerUid = lookup(M12.workerUser);
  if (workerUid === null || uid === undefined || workerUid === uid) {
    throw new StopError(
      '1-2',
      '受注者の UID を取得できない、又は監督の UID と同じです',
      '受注者のユーザーの設置を確かめる',
    );
  }
  ctx.state.evidence.workerUid = workerUid;
  ctx.state.evidence.supervisorUid = uid;
}

// 段1-3 設置済みの起動係が新しいか（list が通るか。設定を試験用の形にした後に呼ぶ。古い形の設定では list が internal になる）。sudo -n を通す、ハブと同じ口の呼出し
async function stage13(ctx: Ctx): Promise<void> {
  const { io, layout, env } = ctx;
  const port = (env.launcherFor ?? defaultLauncherFor)(layout);
  let res: Awaited<ReturnType<LauncherPort['list']>>;
  try {
    res = await port.list({ kind: 'clones' }, { timeoutMs: 30_000 });
  } catch {
    res = { ok: false, error: { code: 'internal', message: '呼出しが例外で終わりました' } };
  }
  if (res.ok) {
    io.out(
      `起動係は新しい操作（list）を知っています（clones ${res.result.kind === 'clones' ? res.result.entries.length : 0}件）`,
    );
    return;
  }
  if (res.error.code === 'invalid_input') {
    for (const l of launcherReplaceGuide()) io.out(l);
    throw new StopError(
      '1-3',
      '設置済みの起動係が古い（list が invalid_input）',
      '上の順序で起動係を置き直してから、1本目を流し直す',
    );
  }
  if (res.error.code === 'internal' && res.error.message.includes('設定ファイルの形式が不正')) {
    throw new StopError(
      '1-3',
      `起動係の list が設定の形式の不正で失敗しました（${res.error.message}）`,
      '段1-2 で示した起動係の設定の書換えが済んだかを確かめ（設定が試験用の形か）、1本目を流し直す',
    );
  }
  throw new StopError(
    '1-3',
    `起動係の list を確かめられません（${res.error.code}：${res.error.message}）`,
    'sudo -n で起動係を呼べるか、sudoers（docs/setup/launcher-setup.md の 3節）を確かめてから、1本目を流し直す',
  );
}

// 段1-4 m51 専用のハブの領域と試験用の編成の用意
async function stage14(ctx: Ctx): Promise<void> {
  const { io, layout, env, paths } = ctx;
  const { M12, FILES } = layout;
  const t = m51Targets(layout, paths.round);
  ensureDir(paths.hubDir, 0o700);
  chmodSync(paths.hubDir, 0o700);
  ensureDir(paths.directDir, 0o700);
  // 試験用のクローンの作成に使う、setup の行の確認（表示の形）
  const bad = setupSudoLines(layout, t).flatMap((l) => shellLineProblems(l).map((p) => `${p}：${l}`));
  if (bad.length > 0) throw new StopError('1-4', `生成した行に問題があります（${bad.join('。')}）`, 'スクリプトを直す');

  const supervisor = os.userInfo().username;
  const repoGit = path.join(M12.testRepo, '.git');
  const repoExisted = existsSync(repoGit);
  const needsInit = !repoExisted;
  let needsCommit = true;
  if (repoExisted) {
    const first = runCommand('git', ['-C', M12.testRepo, 'log', '--format=%s', '-1']);
    if (first.code !== 0) {
      const head = runCommand('git', ['-C', M12.testRepo, 'rev-parse', '--verify', '-q', 'HEAD']);
      const top = runCommand('git', ['-C', M12.testRepo, 'rev-parse', '--show-toplevel']);
      const index = runCommand('git', ['-C', M12.testRepo, 'ls-files', '--cached']);
      const ownInit =
        ctx.state.repoInitPath === M12.testRepo &&
        top.code === 0 &&
        realpathSync(top.out.trim()) === realpathSync(M12.testRepo) &&
        index.code === 0 &&
        index.out.trim() === '';
      if (ctx.fresh || head.code === 0 || !ownInit) {
        throw new StopError(
          '1-4',
          '試験用のリポジトリが既にあり、この回の物と照合できません',
          '中身を確かめ、監督が移すか消してから流し直す（このスクリプトは消さない）',
        );
      }
      io.out('試験用のリポジトリは git init の後で止まっていました。初期コミットから続けます');
    } else {
      const readme = path.join(M12.testRepo, 'README.md');
      const ours =
        !ctx.fresh &&
        first.out.trim() === '初期コミット' &&
        existsSync(readme) &&
        readFileSync(readme, 'utf8').startsWith(README_FIRST_LINE);
      if (!ours) {
        throw new StopError(
          '1-4',
          '試験用のリポジトリが既にあり、この回の物と照合できません',
          '中身を確かめ、監督が移すか消してから流し直す（このスクリプトは消さない）',
        );
      }
      io.out('試験用のリポジトリは、この回で作成済みの物を照合しました。続きから流します');
      needsCommit = false;
    }
  }
  if (needsInit) {
    ctx.state.repoInitPath = M12.testRepo;
    const sp = statePathOrNull(ctx);
    if (sp !== null) writeState50(sp, ctx.state);
  }
  if (needsInit || needsCommit) {
    const cmds: string[][] = [
      ...(needsInit ? [['init', '-b', 'main']] : []),
      ['config', 'user.name', supervisor],
      ['config', 'user.email', 'supervisor@example.invalid'],
    ];
    for (const a of cmds) {
      if (runCommand('git', ['-C', M12.testRepo, ...a]).code !== 0)
        throw new StopError('1-4', `git ${a[0]} に失敗しました`, '試験用のリポジトリの場所の権限を点検する');
    }
  }
  const agents = env.agentsPath ?? path.resolve('AGENTS.md');
  if (!existsSync(agents))
    throw new StopError('1-4', 'リポジトリの根に AGENTS.md がありません', 'リポジトリの根で流す');
  if (needsCommit) {
    writeFileSync(path.join(M12.testRepo, 'AGENTS.md'), readFileSync(agents));
    writeFileSync(
      path.join(M12.testRepo, 'package.json'),
      `${JSON.stringify({ name: 'm51-sample', private: true, type: 'module' })}\n`,
    );
    writeFileSync(path.join(M12.testRepo, 'README.md'), `${README_FIRST_LINE}\n`);
    // 書込み権を外す試験（J-01）の対象にする、追跡済みのファイルとディレクトリ
    mkdirSync(path.join(M12.testRepo, 'sub'), { recursive: true });
    writeFileSync(path.join(M12.testRepo, 'sub', 'readonly.txt'), 'm51\n');
    for (const a of [
      ['add', 'AGENTS.md', 'package.json', 'README.md', 'sub/readonly.txt'],
      ['commit', '-m', '初期コミット'],
    ]) {
      if (runCommand('git', ['-C', M12.testRepo, ...a]).code !== 0)
        throw new StopError('1-4', `git ${a[0]} に失敗しました`, '試験用のリポジトリを点検する');
    }
  }
  runCommand('chmod', ['-R', 'go-rwx', M12.testRepo]);

  const workerHome = readFileSync(FILES.workerHome, 'utf8').trim();
  const node = realpathSync(process.execPath);
  const gitPath = resolveGitPath();
  if (gitPath === null) throw new StopError('1-4', 'git の場所を取れません', 'git を PATH に通して流し直す');
  const config = {
    mcp_port: M12.mcpPort,
    ui_port: M12.uiPort,
    launcher_command: M12.launcherWrapper,
    worker_user: M12.workerUser,
    launch_timeout_ms: M12.launchTimeoutMs,
    return_limit: 3,
    model_table: m12ModelTable(M51_ROSTER),
    projects: [
      {
        name: M12.projectName,
        repo_path: M12.testRepo,
        mirror_path: M12.testMirror,
        default_base_branch: 'main',
        supervisor_git: { name: supervisor, email: 'supervisor@example.invalid' },
        checks: [{ name: 'verify-tests', argv: [node, '--test', 'test/'], required: true, timeout_ms: 60000 }],
      },
    ],
    worker_runtime: {
      work_root: M12.workRoot,
      git_path: gitPath,
      worker_home: workerHome,
      path: Array.from(
        new Set([path.dirname(node), path.dirname(gitPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']),
      ),
      claude_allowed_tools: [...CLAUDE_ALLOWED_TOOLS],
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
  writeFileSync(FILES.instructions, buildM51Instructions(M12, M51_ROSTER), { mode: 0o600 });
  writeTestPassphrase(layout, env.now?.() ?? new Date());
}

type StageFn = (ctx: Ctx) => Promise<void>;

const STAGE_SUMMARY: Record<string, string> = {
  '1-1': '前提・ポート・既設の起動係を点検し、共有の作業領域の残りを確かめた',
  '1-2': '起動係の設定（試験用の写し・モデル・cli_status）と受注者の UID を確かめた',
  '1-3': '設置済みの起動係が新しい操作（list）を知っていることを確かめた',
  '1-4': 'm51 専用の領域・試験用リポジトリ・ハブの設定を用意した',
};

export async function runPrepare(env: Prepare51Env): Promise<number> {
  const { io } = env;
  const parsed = parseArgs51(env.argv);
  if ('error' in parsed) {
    io.err(parsed.error);
    return 1;
  }
  const baseLayout = env.layoutFor(1);
  const statePath = baseLayout.FILES.state;
  let existing: M51State | null = null;
  try {
    existing = readState51(statePath);
  } catch (err) {
    io.err(`止まった段：結果ファイルの読取り（${err instanceof Error ? err.message : '読めません'}）`);
    io.err('次にすること：結果ファイルを監督が確かめる（このスクリプトは消さない）');
    return 1;
  }

  let state: M51State;
  let round: number;
  let archiveOnPersist: M51State | null = null;
  if (existing === null) {
    round = 1;
    state = newState51(1, env.now?.(), { roster: M51_ROSTER });
  } else if (existing.finished || parsed.newRound) {
    if (!parsed.newRound) {
      io.out(
        '前の回は完了しています。別の試験回として流すときは、--new-round を付けて流す（node src/hubgit/verify/m51-1-prepare.ts --new-round）',
      );
      for (const l of describeStageProgress(existing, STAGE_ORDER_51, stageLabel51)) io.out(l);
      return 1;
    }
    archiveOnPersist = existing;
    io.out(`前の回（回 ${existing.round}）の結果ファイルは、この回の結果を書き始めるときに、名前を付けて残します`);
    round = existing.round + 1;
    state = newState51(round, env.now?.(), { roster: M51_ROSTER });
    state.config_before_sha256 = existing.config_before_sha256;
    state.config_after_sha256 = existing.config_after_sha256;
  } else {
    round = existing.round;
    state = existing;
    io.out(`回 ${round} の続きから流します。どこまで済んだか：`);
    for (const l of describeStageProgress(state, STAGE_ORDER_51, stageLabel51)) io.out(l);
  }

  const layout = env.layoutFor(round);
  const paths = m51Paths(layout, round);
  const fresh = existing === null || parsed.newRound;
  const ctx: Ctx = { env, layout, io, state, paths, persist: !fresh, fresh, workAreaChecked: false, archiveOnPersist };
  io.out(`のらねこ建設 Issue 51（作業クローンの作り直しと破棄）の確認　1本目：準備（回 ${round}）`);
  io.out(
    '流す順：node src/hubgit/verify/m51-1-prepare.ts、node src/hubgit/verify/m51-2-run.ts、node src/hubgit/verify/m51-3-check.ts',
  );

  const stages: Array<[string, StageFn]> = [
    ['1-1', stage11],
    ['1-2', stage12],
    ['1-3', stage13],
    ['1-4', stage14],
  ];
  for (const [id, fn] of stages) {
    if (stageDone(ctx.state, id)) {
      io.out(`== ${id}：済んでいるので飛ばします`);
      continue;
    }
    announceStage51(io, id);
    beginStage(statePathOrNull(ctx), ctx.state, id);
    try {
      await fn(ctx);
      const summary = STAGE_SUMMARY[id] ?? '済んだ';
      endStage(statePathOrNull(ctx), ctx.state, id, '合格', summary);
      announceResult(io, id, '合格', summary);
    } catch (err) {
      if (err instanceof StopError) {
        const status = err instanceof NotRunStop51 ? '未実行' : '不合格';
        endStage(statePathOrNull(ctx), ctx.state, id, status, err.message);
        announceResult(io, id, status, err.message);
        reportStop51(err, io);
        io.out(
          ctx.archiveOnPersist !== null
            ? '次にすること（流し直し）：node src/hubgit/verify/m51-1-prepare.ts --new-round（この回の結果はまだ書いていません。--new-round を付けて流し直してください）'
            : '次にすること（流し直し）：node src/hubgit/verify/m51-1-prepare.ts（済んだ段は飛ばして、この段から続けます）',
        );
        return 1;
      }
      throw err;
    }
  }
  if (ctx.persist) writeState50(layout.FILES.state, ctx.state);
  io.out('次にすること：node src/hubgit/verify/m51-2-run.ts を流す');
  return 0;
}

function announceStage51(io: M12Io, id: string): void {
  io.out(`== ${stageLabel51(id)}　開始 ${new Date().toISOString()}`);
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runPrepare({
      layoutFor: (round) => m51Layout('', M51_PORTS, round),
      argv: process.argv.slice(2),
      io: consoleIo(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '1本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
