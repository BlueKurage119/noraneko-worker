import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_ALLOWED_TOOLS, hubHomeChmodLine, sudoLines } from './m12-1-prepare.ts';
import {
  backupRestoreLine,
  confirmBackupAfterSudo,
  consoleIo,
  DEFAULT_ROSTER,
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
  type VerifyRoster,
  writeTestPassphrase,
} from './m12-common.ts';
import { m28Layout } from './m28-common.ts';
import {
  announceResult,
  announceStage,
  archiveState50,
  beginStage,
  buildM50Instructions,
  codexWrapperProblem,
  codexWrapperSudoLines,
  describeProgress50,
  endStage,
  ensureDir,
  inspectWorkArea50,
  type JudgeStatus,
  M50_PORTS,
  type M50State,
  m50Layout,
  m50Paths,
  NotRunStop,
  newState50,
  readState50,
  reportStop50,
  runnerDirSudoLines,
  shellLineProblems,
  stageDone,
  workEvidenceRoot,
  writeState50,
} from './m50-common.ts';

// 1本目：準備（設計書 4.2 の段1-1・1-2）。sudo は実行しない。sudo の行は、表示だけして、監督が別の端末で流す。
// 流し直しても、以前の回の結果・台帳・領域を消さない。済んだ段は飛ばし、未完了の段から続ける

// 試験の編成：設計は Claude Code の default（Anthropic）、製造と検収は既定のまま
// 設計は Claude Code。モデルは既定に任せず、Opus 以下を明示する（監督の要望 2026-12-13。既定は高価なモデルになりうる）。
// 1本目の sudo の行が、起動係の設定の claude の models にこのモデルを足す
export const M50_DESIGN_MODEL = 'claude-opus-5-5';
export const M50_ROSTER: VerifyRoster = {
  ...DEFAULT_ROSTER,
  design: { cli: 'claude', model: M50_DESIGN_MODEL, model_vendor: 'anthropic' },
};

const README_FIRST_LINE = '# m50 の試験用のリポジトリ';

export interface Prepare50Env {
  // 回ごとの配置（既定は m50Layout('', M50_PORTS, round)）
  layoutFor: (round: number) => M12Layout;
  argv: readonly string[];
  io: M12Io;
  now?: () => Date;
  // 包みの持ち主として求める UID（既定は root の 0。試験だけが、自分の UID を渡す）
  wrapperOwnerUid?: number;
  // ポートの確かめの差し替え
  probe?: (port: number) => Promise<PortProbe>;
  // 受注者の UID を引く（既定は id -u）。引けなければ null
  lookupUid?: (user: string) => number | null;
  // 実行用コピーへ写す、実行時依存の置き場の一覧を返す（既定は npm ls）。失敗は null
  listRuntimeDeps?: () => string[] | null;
  // 写し元（リポジトリの根）。既定は、このファイルから見た根
  sourceRoot?: string;
  agentsPath?: string;
  // 起動係の道具の点検をしない（試験用ではなく、点検そのものを試験する場合は false）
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

function defaultRuntimeDeps(root: string): string[] | null {
  try {
    const out = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && l !== root);
  } catch {
    return null;
  }
}

function parseArgs50(argv: readonly string[]): { newRound: boolean } | { error: string } {
  let newRound = false;
  for (const a of argv) {
    if (a === '--new-round') newRound = true;
    else return { error: `不明な引数です：${a}（使えるのは --new-round だけです）` };
  }
  return { newRound };
}

// 別の確認（m12・m28）の領域・ポートと重ならないこと
export function areaOverlapProblems(layout: M12Layout): string[] {
  const problems: string[] = [];
  for (const other of [m12Layout(), m28Layout()]) {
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
  env: Prepare50Env;
  layout: M12Layout;
  io: M12Io;
  state: M50State;
  paths: ReturnType<typeof m50Paths>;
  // 基の領域ができるまで、結果ファイルを書かない
  persist: boolean;
  // この回の領域がまだ無いはずの回（初回又は --new-round）か
  fresh: boolean;
  // この流しで、共有の作業領域の残りを確かめ終えたか
  workAreaChecked: boolean;
  // --new-round のとき、前の回の結果ファイル。この回の結果を初めて書く直前に名前を付けて残す（それより前に止まっても、
  // 前の回の結果ファイルがそのまま残り、--new-round を付けて流し直せば同じ番号の新しい回になる）
  archiveOnPersist: M50State | null;
}

function statePathOrNull(ctx: Ctx): string | null {
  return ctx.persist && existsSync(ctx.layout.M12.hubHome) ? ctx.layout.FILES.state : null;
}

// 段1-1 点検
async function stage11(ctx: Ctx): Promise<void> {
  const { io, layout, env } = ctx;
  const { M12 } = layout;
  const major = env.nodeVersionOverride ?? Number(process.versions.node.split('.')[0]);
  if (!(major >= 24)) throw new StopError('1-1', `Node.js の版が24未満です（${major}）`, 'Node.js 24 以上で流し直す');
  const git = runCommand('git', ['--version']);
  if (git.code !== 0) throw new StopError('1-1', 'git を実行できません', 'git を使える状態にして流し直す');
  io.out(`Node.js ${major}／${git.out.trim()}`);

  const overlap = areaOverlapProblems(layout);
  if (overlap.length > 0) {
    throw new StopError('1-1', `m50 の領域・ポートが他の確認と重なります（${overlap.join('。')}）`, 'm50 の配置を直す');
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
  // 既存の領域：前の回の物を黙って使い回さない（結果ファイルのない回の領域は、誰のものか分からない）
  if (ctx.fresh) {
    if (existsSync(ctx.paths.hubDir) && readdirSync(ctx.paths.hubDir).length > 0) {
      throw new StopError(
        '1-1',
        `この回のハブ領域（${ctx.paths.hubDir}）に、結果ファイルのない既存のファイルがあります`,
        '中身を確かめ、監督が別の回の番号へ移すか消してから流し直す（このスクリプトは消さない）',
      );
    }
  }

  // 既設の起動係。無い・読めない・足りないときは、未実行の理由を出して止まる
  if (!existsSync(M12.launcherWrapper)) {
    throw new NotRunStop(
      '1-1',
      '既設の起動係（launcher-wrapper）が見つかりません',
      'docs/setup/launcher-setup.md の手順で、監督が起動係を設置してから流し直す',
    );
  }
  let cfg: { clis?: Record<string, { executable?: string }> };
  try {
    cfg = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as typeof cfg;
  } catch {
    throw new NotRunStop(
      '1-1',
      '起動係の設定（launcher-config.json）を読めません',
      '起動係の設定を点検してから流し直す',
    );
  }
  for (const cli of new Set(['claude', 'codex', 'copilot'])) {
    const exe = cfg.clis?.[cli]?.executable;
    if (typeof exe !== 'string' || exe.length === 0) {
      throw new NotRunStop(
        '1-1',
        `起動係の設定に ${cli} の実行ファイルがありません（既設の道具・認証がそろっていません）`,
        '起動係の設定を直してから流し直す',
      );
    }
    io.out(`${cli}：起動係の設定にあります`);
  }
  const indep = rosterIndependenceProblems(M50_ROSTER);
  if (indep.length > 0) throw new StopError('1-1', `編成の独立性（${indep.join('。')}）`, 'm50 の編成を直す');
  for (const d of ['', 'clones', 'launches', 'checks', 'mirrors']) {
    const p = path.join(M12.workRoot, d);
    if (!existsSync(p)) {
      throw new NotRunStop(
        '1-1',
        `作業の根の下に ${d === '' ? '作業の根' : d} がありません`,
        'docs/setup/launcher-setup.md の手順で作業の根を用意してから流し直す',
      );
    }
  }
  // 共有の作業領域の残り（監督の判断 2026-12-13、案A）。一覧は基の領域に書くので、基の領域が無い初めての回は、段1-2 で
  // 基の領域を作り、この回の結果を書き始めた後に確かめる
  if (existsSync(M12.hubHome)) await inspectWorkAreaOnce(ctx, '1-1');
}

// 共有の作業領域の残りを確かめる（1回の流しで1回だけ）。残りは消さず、見つけた時刻の名前の証拠の置き場へ移す行を示して止まる
async function inspectWorkAreaOnce(ctx: Ctx, stage: string): Promise<void> {
  if (ctx.workAreaChecked) return;
  const found = (ctx.env.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  await inspectWorkArea50(ctx.io, ctx.layout, stage, path.join(workEvidenceRoot(ctx.layout), `m50-found-${found}`));
  ctx.workAreaChecked = true;
}

function whichGit(): string {
  const r = runCommand('which', ['git']);
  const p = r.out.trim();
  if (r.code !== 0 || !path.isAbsolute(p))
    throw new StopError('1-2', 'git の場所を取れません', 'git を PATH に通して流し直す');
  return p;
}

// 段1-2 m50 専用の領域と試験用の編成の用意
async function stage12(ctx: Ctx): Promise<void> {
  const { io, layout, env, paths } = ctx;
  const { M12, FILES } = layout;
  const uid = process.getuid?.();
  const lookup = env.lookupUid ?? defaultLookupUid;

  // 控えの確かめ（読むだけ）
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

  // 試験の間だけ codex の実行口を包みに替える行（監督の判断 2026-12-13、案1）は、控えを取る行と設定を書き換える行の後に置く
  const own = [...codexWrapperSudoLines(layout, paths), ...runnerDirSudoLines(paths)];
  const lines = [...sudoLines(layout, plan.action === 'take', M50_ROSTER, true), ...own];
  const bad = own.flatMap((l) => shellLineProblems(l).map((p) => `${p}：${l}`));
  if (bad.length > 0) throw new StopError('1-2', `生成した行に問題があります（${bad.join('。')}）`, 'スクリプトを直す');
  io.out(
    '次の行を、別の端末で1行ずつ流してください（sudo の行は、このスクリプトは実行しません）。zsh と bash の両方で通ります。',
  );
  io.out(
    `この中の2行は、試験の間だけ、起動係の codex の実行口を包み（${paths.codexWrapper}）に替えます。包みは、製造の起動ごとに試験用の子を起こしてから codex を動かします。3本目が、設定を元へ戻す行と、包みを消す行を示します。`,
  );
  showSudoBlock(io, lines);
  await io.askEnter('別の端末で、上の行を上から順に1行ずつ実行する');

  const confirmed = confirmBackupAfterSudo(layout, ctx.state);
  if (!confirmed.ok) throw new StopError('1-2', confirmed.reason, backupHelp);
  const permNext = (head: string): string =>
    `${head}。控えを設定へ戻す行（${backupRestoreLine(layout)}）も流してから、1本目を流し直す`;
  for (const d of [M12.testRepo, M12.hubHome, M12.mirrorsDir, paths.runnerDir]) {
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
  const wrapperProblem = codexWrapperProblem(layout, paths, env.wrapperOwnerUid ?? 0);
  if (wrapperProblem !== null) {
    throw new StopError('1-2', wrapperProblem, permNext('上の包みを置く行と、設定を包みへ向ける行を流す'));
  }
  ctx.state.config_after_sha256 = confirmed.after;
  if (ctx.archiveOnPersist !== null) {
    // 以前の結果を上書きしない：名前を付けて残してから、この回の結果を書き始める
    const kept = archiveState50(FILES.state, ctx.archiveOnPersist);
    io.out(`前の回（回 ${ctx.archiveOnPersist.round}）の結果ファイルを残しました：${kept}`);
    ctx.archiveOnPersist = null;
  }
  ctx.persist = true;
  // 前の回の結果に名前を付けた直後に、この回の結果を書く（この後で止まっても、回の番号を失わない）
  writeState50(FILES.state, ctx.state);
  // 基の領域ができたので、段1-1 で確かめていなければ、ここで共有の作業領域の残りを確かめる（止まっても、この回の続きから流し直せる）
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
  const modelOk = missingRosterModels(cfg, M50_ROSTER).length === 0;
  if (!mirrorOk || !briefOk || !modelOk) {
    throw new StopError(
      '1-2',
      `起動係の設定が足りません（写し=${String(mirrorOk)}、brief.json=${String(briefOk)}、モデル=${String(modelOk)}）`,
      '上の起動係の設定を直す行を流し直す',
    );
  }
  // 起動係は、担当の claude の許す一覧を固定の引数として順序込みで照合する。ハブの設定の一覧と同じでないと起動が拒否される
  const launcherTools = cfg.clis?.claude?.allowed_tools;
  const toolsMatch =
    Array.isArray(launcherTools) &&
    launcherTools.length === CLAUDE_ALLOWED_TOOLS.length &&
    launcherTools.every((t, i) => typeof t === 'string' && t === CLAUDE_ALLOWED_TOOLS[i]);
  if (!toolsMatch) {
    const shown = Array.isArray(launcherTools) ? launcherTools.map(String).join(',') : '（なし）';
    throw new StopError(
      '1-2',
      `許す一覧が合いません（起動係の設定=${shown}、ハブの側=${CLAUDE_ALLOWED_TOOLS.join(',')}）`,
      '上の起動係の設定を直す行を流し直す。それでも合わなければ、起動係の設定の claude の allowed_tools を監督が確かめる',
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

  // この回の領域（0700）と、受注者の拒否の出力の置き場
  ensureDir(paths.hubDir, 0o700);
  chmodSync(paths.hubDir, 0o700);
  ensureDir(paths.negativeDir, 0o700);

  // 試験用のリポジトリ（回ごとに別の場所）。同じ回の流し直しでは、作成済みの物を照合して続ける。
  // 結果ファイルのない回に既にある物は、誰のものか分からないので止まる
  const supervisor = os.userInfo().username;
  const repoGit = path.join(M12.testRepo, '.git');
  const repoExisted = existsSync(repoGit);
  // git init の後、初期コミットの前に中断した回：コミットがまだ無い、この回の物は、続きから作る
  let needsInit = !repoExisted;
  let needsCommit = true;
  if (repoExisted) {
    const first = runCommand('git', ['-C', M12.testRepo, 'log', '--format=%s', '-1']);
    if (first.code !== 0) {
      const head = runCommand('git', ['-C', M12.testRepo, 'rev-parse', '--verify', '-q', 'HEAD']);
      // この回が git init の直前に記録した場所で、根がその場所で、索引が空のときだけ続ける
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
          '1-2',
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
          '1-2',
          '試験用のリポジトリが既にあり、この回の物と照合できません',
          '中身を確かめ、監督が移すか消してから流し直す（このスクリプトは消さない）',
        );
      }
      io.out('試験用のリポジトリは、この回で作成済みの物を照合しました。続きから流します');
      needsCommit = false;
    }
  }
  if (needsInit) {
    // git init の前に、この回で作る場所を結果ファイルへ残す（init の直後に中断しても、同じ回で続けられるように）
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
        throw new StopError('1-2', `git ${a[0]} に失敗しました`, '試験用のリポジトリの場所の権限を点検する');
    }
    needsInit = false;
  }
  const agents = env.agentsPath ?? path.resolve('AGENTS.md');
  if (!existsSync(agents))
    throw new StopError('1-2', 'リポジトリの根に AGENTS.md がありません', 'リポジトリの根で流す');
  if (needsCommit) {
    writeFileSync(path.join(M12.testRepo, 'AGENTS.md'), readFileSync(agents));
    writeFileSync(
      path.join(M12.testRepo, 'package.json'),
      `${JSON.stringify({ name: 'm50-sample', private: true, type: 'module' })}\n`,
    );
    writeFileSync(path.join(M12.testRepo, 'README.md'), `${README_FIRST_LINE}\n`);
    for (const a of [
      ['add', 'AGENTS.md', 'package.json', 'README.md'],
      ['commit', '-m', '初期コミット'],
    ]) {
      if (runCommand('git', ['-C', M12.testRepo, ...a]).code !== 0)
        throw new StopError('1-2', `git ${a[0]} に失敗しました`, '試験用のリポジトリを点検する');
    }
  }
  runCommand('chmod', ['-R', 'go-rwx', M12.testRepo]);

  const node = realpathSync(process.execPath);
  const git = whichGit();
  const config = {
    mcp_port: M12.mcpPort,
    ui_port: M12.uiPort,
    launcher_command: M12.launcherWrapper,
    worker_user: M12.workerUser,
    launch_timeout_ms: M12.launchTimeoutMs,
    return_limit: 3,
    model_table: m12ModelTable(M50_ROSTER),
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
      git_path: git,
      worker_home: workerHome,
      path: Array.from(
        new Set([path.dirname(node), path.dirname(git), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']),
      ),
      // 担当の claude は、許す一覧に mcp__hub が無いとハブの道具を使えない（#45 の m12 と同じ扱い）。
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
  writeFileSync(FILES.instructions, buildM50Instructions(M12, M50_ROSTER), { mode: 0o600 });
  writeTestPassphrase(layout, env.now?.() ?? new Date());

  // 受注者が読める、試験専用の実行用コピー（ソースと実行時依存だけ。台帳・設定・認証情報を含めない）
  const root = env.sourceRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const deps = (env.listRuntimeDeps ?? (() => defaultRuntimeDeps(root)))();
  if (deps === null)
    throw new StopError('1-2', '実行時依存の一覧を取れません（npm ls が失敗しました）', '依存を導入してから流し直す');
  cpSync(path.join(root, 'src'), path.join(paths.runnerDir, 'src'), { recursive: true });
  cpSync(path.join(root, 'package.json'), path.join(paths.runnerDir, 'package.json'));
  for (const dep of deps) {
    const rel = path.relative(root, dep);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    cpSync(dep, path.join(paths.runnerDir, rel), { recursive: true });
  }
  runCommand('chmod', ['-R', 'go+rX', paths.runnerDir]);
  for (const forbidden of ['ledger.db', 'hub-config.json', 'orchestrator-token', 'passphrase']) {
    if (existsSync(path.join(paths.runnerDir, forbidden))) {
      throw new StopError('1-2', `実行用コピーに ${forbidden} が入っています`, '実行用コピーを点検する');
    }
  }
}

type StageFn = (ctx: Ctx) => Promise<void>;

export async function runPrepare(env: Prepare50Env): Promise<number> {
  const { io } = env;
  const parsed = parseArgs50(env.argv);
  if ('error' in parsed) {
    io.err(parsed.error);
    return 1;
  }
  const baseLayout = env.layoutFor(1);
  const statePath = baseLayout.FILES.state;
  let existing: M50State | null = null;
  try {
    existing = readState50(statePath);
  } catch (err) {
    io.err(`止まった段：結果ファイルの読取り（${err instanceof Error ? err.message : '読めません'}）`);
    io.err('次にすること：結果ファイルを監督が確かめる（このスクリプトは消さない）');
    return 1;
  }

  let state: M50State;
  let round: number;
  let archiveOnPersist: M50State | null = null;
  if (existing === null) {
    round = 1;
    state = newState50(1, env.now?.(), { roster: M50_ROSTER });
  } else if (existing.finished || parsed.newRound) {
    if (!parsed.newRound) {
      io.out(
        '前の回は完了しています。別の試験回として流すときは、--new-round を付けて流す（node src/hubgit/verify/m50-1-prepare.ts --new-round）',
      );
      for (const l of describeProgress50(existing)) io.out(l);
      return 1;
    }
    // 以前の結果は上書きしない。名前を付けて残すのは、この回の結果を初めて書く直前（段1-2）にする
    archiveOnPersist = existing;
    io.out(`前の回（回 ${existing.round}）の結果ファイルは、この回の結果を書き始めるときに、名前を付けて残します`);
    round = existing.round + 1;
    state = newState50(round, env.now?.(), { roster: M50_ROSTER });
    state.config_before_sha256 = existing.config_before_sha256;
    state.config_after_sha256 = existing.config_after_sha256;
  } else {
    round = existing.round;
    state = existing;
    io.out(`回 ${round} の続きから流します。どこまで済んだか：`);
    for (const l of describeProgress50(state)) io.out(l);
  }

  const layout = env.layoutFor(round);
  const paths = m50Paths(layout, round);
  const fresh = existing === null || parsed.newRound;
  const ctx: Ctx = { env, layout, io, state, paths, persist: !fresh, fresh, workAreaChecked: false, archiveOnPersist };
  io.out(`のらねこ建設 Issue 50（再起動からの回復と計画停止）の確認　1本目：準備（回 ${round}）`);
  io.out(
    '流す順：node src/hubgit/verify/m50-1-prepare.ts、node src/hubgit/verify/m50-2-run.ts、node src/hubgit/verify/m50-3-check.ts',
  );

  const stages: Array<[string, StageFn]> = [
    ['1-1', stage11],
    ['1-2', stage12],
  ];
  for (const [id, fn] of stages) {
    if (stageDone(ctx.state, id)) {
      io.out(`== ${id}：済んでいるので飛ばします`);
      continue;
    }
    announceStage(io, id);
    beginStage(statePathOrNull(ctx), ctx.state, id);
    try {
      await fn(ctx);
      const summary =
        id === '1-1'
          ? '前提・領域・ポート・既設の起動係（基の領域があれば共有の作業領域の残りも）を点検した'
          : 'm50 専用の領域・試験用リポジトリ・設定・実行用コピーを用意し、共有の作業領域に残りがないことを確かめた';
      endStage(statePathOrNull(ctx), ctx.state, id, '合格', summary);
      announceResult(io, id, '合格', summary);
    } catch (err) {
      if (err instanceof StopError) {
        const status: JudgeStatus = err instanceof NotRunStop ? '未実行' : '不合格';
        endStage(statePathOrNull(ctx), ctx.state, id, status, err.message);
        announceResult(io, id, status, err.message);
        reportStop50(err, io);
        // この回の結果をまだ書いていない --new-round の流しは、もう一度 --new-round を付けて流す（付けないと前の回の続きになる）
        io.out(
          ctx.archiveOnPersist !== null
            ? '次にすること（流し直し）：node src/hubgit/verify/m50-1-prepare.ts --new-round（この回の結果はまだ書いていません。--new-round を付けて流し直してください）'
            : '次にすること（流し直し）：node src/hubgit/verify/m50-1-prepare.ts（済んだ段は飛ばして、この段から続けます）',
        );
        return 1;
      }
      throw err;
    }
  }
  if (ctx.persist) writeState50(layout.FILES.state, ctx.state);
  io.out('次にすること：node src/hubgit/verify/m50-2-run.ts を流す');
  return 0;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runPrepare({
      layoutFor: (round) => m50Layout('', M50_PORTS, round),
      argv: process.argv.slice(2),
      io: consoleIo(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '1本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
