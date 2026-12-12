import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  backupTakeLine,
  buildOrchestratorInstructions,
  buildTryReport,
  CHECK_LOGIN_PARENT,
  CHECK_LOGIN_PHRASES,
  type CheckLoginReport,
  checkHubStopped,
  claudeLoginAgainLine,
  claudeStartCheckLine,
  confirmBackupAfterSudo,
  consoleIo,
  createCheckLoginDir,
  credentialsFileCheckLine,
  DEFAULT_ROSTER,
  decideStart,
  formatOutput,
  HUB_RUNNING_NEXT,
  HUB_RUNNING_NOTE,
  homeRelative,
  type ItemRecord,
  isShellSafeValue,
  type M12Io,
  type M12Layout,
  type M12State,
  m12Layout,
  m12ModelTable,
  missingRosterModels,
  oldBackupRestoreLine,
  type PortProbe,
  parsePrepareArgs,
  planConfigBackup,
  readBootTime,
  readState,
  readTryRecord,
  recordStage,
  removeResetArtifacts,
  reportStop,
  resolvePrepareRoster,
  rosterModelsToAdd,
  rosterOf,
  runCommand,
  StopError,
  showSudoBlock,
  stageLabel,
  stopOptions,
  supervisorHome,
  type TryReport,
  tally,
  tallyLine,
  type VerifyRoster,
  WORK_AREA_NOTE,
  workAreaEraseLine,
  workAreaViewLine,
  writeCheckLoginReport,
  writeState,
  writeTestPassphrase,
} from './m12-common.ts';

// 1本目：準備（設計書 3.5.1 の段1-1〜1-5）。sudo は実行しない。sudo の行は、表示だけして、監督が別の端末で流す。

// 受注者の claude に許す一覧（設計書 3.4.3）。段1-3 のハブの設定と、段1-2 の起動係の設定の点検が、同じ定数を使う
export const CLAUDE_ALLOWED_TOOLS: readonly string[] = ['Read', 'Edit', 'Write', 'Bash', 'mcp__hub'];

// ハブの領域を 0700 にする行（ハブは、既にある領域が 0700 でないと起動で止まる）
export function hubHomeChmodLine(layout: M12Layout): string {
  return `sudo chmod 0700 ${layout.M12.hubHome}`;
}

// 監督が別の端末で1行ずつ流す、sudo の要る行（実行するのは監督。このスクリプトは実行しない）。
// 控えを取る行は、控えを取り直さないとき（withBackup が false）は出さない
// claudeHubTool が true のとき、書き換える行は claude の許す一覧に mcp__hub も足す（m12 の1本目。設計書 3.4.3）。
// m28 の1本目もこの関数を呼ぶが、m28 のハブの設定は4つのままなので、既定は false（m28 の行は変えない。AC-7）
export function sudoLines(
  layout: M12Layout,
  withBackup = true,
  roster: VerifyRoster = DEFAULT_ROSTER,
  claudeHubTool = false,
): string[] {
  const { M12, FILES } = layout;
  // 編成に出るモデル（default 以外）。既定の編成（Copilot の試験用モデル1つ）のときは、モデルを引数に埋め込む形の行を出す
  const models = rosterModelsToAdd(roster);
  const hubTool = claudeHubTool ? 'add(c.clis.claude.allowed_tools,"mcp__hub");' : '';
  const isDefaultModels = models.length === 1 && models[0]?.cli === 'copilot' && models[0].model === M12.copilotModel;
  const editConfig = isDefaultModels
    ? 'const fs=require("node:fs");const [f,model,node,mirror,repo]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(f,"utf8"));const add=(a,v)=>{if(!a.includes(v))a.push(v);};add(c.write_file.launch_dir,"brief.json");' +
      hubTool +
      'add(c.clis.copilot.models,model);add(c.check_executables,node);delete c.repositories;if(!Array.isArray(c.mirrors))c.mirrors=[];if(!c.mirrors.some((m)=>m.mirror_path===mirror&&m.source_repo_path===repo))c.mirrors.push({mirror_path:mirror,source_repo_path:repo});fs.writeFileSync(f,JSON.stringify(c,null,2)+"\\n");'
    : 'const fs=require("node:fs");const [f,node,mirror,repo,...models]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(f,"utf8"));const add=(a,v)=>{if(!a.includes(v))a.push(v);};add(c.write_file.launch_dir,"brief.json");' +
      hubTool +
      'for(const p of models){const i=p.indexOf(":");add(c.clis[p.slice(0,i)].models,p.slice(i+1));}add(c.check_executables,node);delete c.repositories;if(!Array.isArray(c.mirrors))c.mirrors=[];if(!c.mirrors.some((m)=>m.mirror_path===mirror&&m.source_repo_path===repo))c.mirrors.push({mirror_path:mirror,source_repo_path:repo});fs.writeFileSync(f,JSON.stringify(c,null,2)+"\\n");';
  // 編成を替えたときだけ、cli:model の形の引数を末尾に足す（モデル名は英数字と / . _ - だけ。シェルの文には埋め込まない）
  const modelArgs = isDefaultModels ? '' : models.map((r) => ` ${r.cli}:${r.model}`).join('');
  const nodeArg = `"$(node -e 'process.stdout.write(require("node:fs").realpathSync(process.execPath))')"`;
  const editArgs = isDefaultModels
    ? `${M12.launcherConfig} ${M12.copilotModel} ${nodeArg} ${M12.testMirror} ${M12.testRepo}`
    : `${M12.launcherConfig} ${nodeArg} ${M12.testMirror} ${M12.testRepo}${modelArgs}`;
  return [
    `sudo mkdir -p ${M12.testRepo} ${M12.hubHome} ${M12.mirrorsDir}`,
    `sudo chown "$(id -un):staff" ${M12.testRepo} ${M12.hubHome} ${M12.mirrorsDir}`,
    `sudo chmod 0755 ${M12.mirrorsDir}`,
    hubHomeChmodLine(layout),
    ...(withBackup ? [backupTakeLine(layout)] : []),
    `sudo "$(command -v node)" -e '${editConfig}' ${editArgs}`,
    `sudo -H -u ${M12.workerUser} /bin/zsh -lc 'printf "%s" "$HOME"' > ${FILES.workerHome}`,
  ];
}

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
  // --check-login の結果を置く監督のホーム（既定は os.userInfo().homedir。試験が一時フォルダーを渡す）
  home?: string;
  // --check-login に残す機械の起動時刻の取り方（試験が差し替える）
  bootTime?: () => string;
}

interface Ctx {
  env: PrepareEnv;
  layout: M12Layout;
  io: M12Io;
  state: M12State;
  items: Record<string, ItemRecord>;
}

function saveState(ctx: Ctx): void {
  // ハブの領域が（監督の sudo の後に）できるまでは、結果ファイルを書けない
  if (existsSync(ctx.layout.M12.hubHome)) {
    writeState(ctx.layout.FILES.state, ctx.state);
  }
}

function markStage(ctx: Ctx, id: string, status: '完了' | '止まった', note?: string): void {
  if (existsSync(ctx.layout.M12.hubHome)) {
    recordStage(ctx.layout.FILES.state, ctx.state, id, status, note);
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
  io.out(`== ${stageLabel('1-1')}`);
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
  for (const cli of ['claude', 'codex', 'copilot', 'agy']) {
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
  io.out(`== ${stageLabel('1-2')}`);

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
  showSudoBlock(io, sudoLines(layout, plan.action === 'take', rosterOf(ctx.state), true));
  await io.askEnter('別の端末で、上の行を上から順に1行ずつ実行する');
  // 控えの照合と、書換え後の値の記録は、場所・持ち主・権限の点検より先に行う（点検で止まっても、値が残るように）
  const confirmed = confirmBackupAfterSudo(layout, ctx.state);
  if (!confirmed.ok) {
    throw new StopError('1-2', confirmed.reason, backupHelp);
  }
  ctx.state.config_after_sha256 = confirmed.after;
  // 結果ファイルは、ハブの領域ができていれば書く（なければ、後の点検で止まる）
  saveState(ctx);
  const uid = process.getuid?.();
  for (const d of [M12.testRepo, M12.hubHome, M12.mirrorsDir]) {
    if (!existsSync(d)) {
      throw new StopError('1-2', `${d} がありません`, '上の sudo の行を流してから、もう一度1本目を流す');
    }
    if (uid !== undefined && statSync(d).uid !== uid) {
      throw new StopError(
        '1-2',
        `${d} の持ち主が監督のユーザーではありません`,
        '上の chown の行を流してから、もう一度1本目を流す',
      );
    }
  }
  const hubMode = statSync(M12.hubHome).mode & 0o777;
  if (hubMode !== 0o700) {
    throw new StopError(
      '1-2',
      `${M12.hubHome} の権限が 0700 ではありません（${hubMode.toString(8)}）`,
      `次の行を流してから、もう一度1本目を流す：${hubHomeChmodLine(layout)}`,
    );
  }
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
  const modelOk = missingRosterModels(cfg, rosterOf(ctx.state)).length === 0;
  if (!mirrorOk || !briefOk || !modelOk) {
    throw new StopError(
      '1-2',
      `起動係の設定が足りません（写し=${String(mirrorOk)}、brief.json=${String(briefOk)}、モデル=${String(modelOk)}）`,
      '上の起動係の設定を直す行を流し直す',
    );
  }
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
  setItem(
    ctx,
    'S-02',
    '合格',
    'sudo の行の結果（場所の持ち主・権限・起動係の設定と控え・許す一覧・受注者のホーム）を点検した',
  );
}

function nodeReal(): string {
  return realpathSync(process.execPath);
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
  io.out(`== ${stageLabel('1-3')}`);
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
  writeFileSync(path.join(M12.testRepo, 'package.json'), `${JSON.stringify({ name: 'm12-sample', private: true })}\n`);
  for (const a of [
    ['add', 'AGENTS.md', 'package.json'],
    ['commit', '-m', '初期コミット'],
  ]) {
    const r = runCommand('git', ['-C', M12.testRepo, ...a]);
    if (r.code !== 0) throw new StopError('1-3', `git ${a[0]} に失敗しました`, '試験用のリポジトリを点検する');
  }
  runCommand('chmod', ['-R', 'go-rwx', M12.testRepo]);

  const workerHome = readFileSync(FILES.workerHome, 'utf8').trim();
  const node = nodeReal();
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
            argv: [node, '-e', 'if(!require("node:fs").existsSync("src/hello.js"))process.exit(1);'],
            required: true,
            timeout_ms: 10000,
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
  writeFileSync(FILES.instructions, buildOrchestratorInstructions(M12, rosterOf(ctx.state)), { mode: 0o600 });
  // 試験用の合言葉（試験のためにわざと弱くした固定の値。ハブが起動のときに読む。設計書 2.5）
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
  io.out(`== ${stageLabel('1-4')}`);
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

// 段1-5 共有の作業領域の点検（設計書 2.1.3）。残りは、スクリプトは読めない（受注者だけが読める）ので、監督が見て答える
async function stage15(ctx: Ctx): Promise<void> {
  const { io, layout } = ctx;
  io.out(`== ${stageLabel('1-5')}`);
  io.out('共有の作業領域に、前の試行や普段のハブの残りがないかを確かめます。次の1行を、別の端末で流してください。');
  showSudoBlock(io, [workAreaViewLine(layout)]);
  await io.askEnter('別の端末で上の1行を流す');
  const remains = await io.askYesNo('上の行で、名前が1つでも表示されましたか');
  if (!remains) {
    setItem(ctx, 'S-05', '合格', '共有の作業領域に残りがない（監督の申告）');
    return;
  }
  io.out('残りがあります。中身を確かめてから、次の行で全部を消してください。');
  showSudoBlock(io, [WORK_AREA_NOTE, workAreaEraseLine(layout)]);
  setItem(ctx, 'S-05', '不合格', '共有の作業領域に残りがある（監督の申告）');
  throw new StopError(
    '1-5',
    '共有の作業領域に残りがあります',
    '中身を確かめ、全部を消す行を流してから、1本目を --reset を付けてもう一度流す（node src/hubgit/verify/m12-1-prepare.ts --reset）',
  );
}

// --reset：このスクリプトが作った、試験用の領域の中の、sudo の要らないものを消す
function resetArtifacts(layout: M12Layout, io: M12Io): void {
  const { M12 } = layout;
  removeResetArtifacts(layout);
  if (existsSync(path.join(M12.testRepo, '.git'))) {
    runCommand('chmod', ['-R', 'u+rwX', M12.testRepo]);
    rmSync(path.join(M12.testRepo, '.git'), { recursive: true, force: true });
    for (const f of ['AGENTS.md', 'package.json']) {
      rmSync(path.join(M12.testRepo, f), { force: true });
    }
  }
  if (existsSync(M12.testMirror)) {
    rmSync(M12.testMirror, { recursive: true, force: true });
  }
  io.out(
    '試験用の領域の中の、このスクリプトが作ったものを消しました（sudo の要るもの――受注者のクローンなど――は、3本目の片付けの行で示します）。',
  );
}

// --check-login：受注者として claude を起こせるかを確かめる（Issue 17。Issue 45 で、結果を残す形にした。設計書 3.3）。
// 流すたびに新しい試行のフォルダーを作り、sudo の行（監督が別の端末で流す）が記録を書く。合否は記録のファイルからだけ決める。
// スクリプトは sudo を実行しない。認証の中身を読まない。生の記録（.stderr・.ls）の本文は報告に写さない。
// 結果ファイル（verify-m12-state.json）は読まず、作らない。編成も取り込まない。通しの準備の前に流す
async function runCheckLogin(env: PrepareEnv): Promise<number> {
  const { layout, io } = env;
  const { M12 } = layout;
  const worker = M12.workerUser;
  // L-1：起動係の設定の claude の実行ファイル（実在は確かめない。切れたリンクでも、行を出して記録に残す）
  let exe: unknown;
  try {
    const cfg = JSON.parse(readFileSync(M12.launcherConfig, 'utf8')) as {
      clis?: { claude?: { executable?: unknown } };
    };
    exe = cfg.clis?.claude?.executable;
  } catch {
    io.out('L-1\t起動係の設定の claude の実行ファイル\t不合格');
    io.err('止まった段：起動係の設定（launcher-config.json）を読めません');
    io.err('次にすること：起動係の設定を点検する（docs/setup/launcher-setup.md）');
    return 1;
  }
  if (typeof exe !== 'string' || exe.length === 0) {
    io.out('L-1\t起動係の設定の claude の実行ファイル\t不合格');
    io.err('止まった段：起動係の設定に claude の実行ファイルがありません');
    io.err('次にすること：起動係の設定を直す');
    return 1;
  }
  if (!isShellSafeValue(exe)) {
    io.out('L-1\t起動係の設定の claude の実行ファイル\t不合格');
    io.err('止まった段：claude の実行ファイルのパスに単一引用符・改行・制御文字があるので、確かめの行を作れません');
    io.err('次にすること：起動係の設定の実行ファイルのパスを、これらを含まないものにする');
    return 1;
  }
  const home = env.home ?? supervisorHome();
  // 結果の場所（監督のホームの下）のパスの検査は、フォルダーを作る前に行う
  if (!isShellSafeValue(path.join(home, CHECK_LOGIN_PARENT))) {
    io.out('L-1\t起動係の設定の claude の実行ファイル\t不合格');
    io.err('止まった段：結果の場所のパスに単一引用符・改行・制御文字があるので、確かめの行を作れません');
    io.err('次にすること：監督のホームのパスを確かめる');
    return 1;
  }
  const tryDir = createCheckLoginDir(home, env.now?.() ?? new Date());
  if (claudeStartCheckLine(worker, exe, tryDir, 1) === null) {
    io.out('L-1\t起動係の設定の claude の実行ファイル\t不合格');
    io.err('止まった段：試行のフォルダーのパスに単一引用符・改行・制御文字があるので、確かめの行を作れません');
    io.err('次にすること：監督のホームのパスを確かめる');
    return 1;
  }
  // 監督がコピーして流す行（実行ファイルと結果の場所のパスが入る）は、伏せ字を通さずに出す
  const rawIo: M12Io = { ...io, out: io.outRaw ?? io.out };
  const folder = path.basename(tryDir);
  const shown = (n: number, ext: string): string => homeRelative(path.join(tryDir, `try-${n}.${ext}`), home);
  io.out('のらねこ建設 Issue 45 の確認：受注者が claude を起こせるかの確かめ（結果ファイルは作りません）');
  io.out(`試行のフォルダー：${folder}（流すたびに新しいフォルダーで始まります。前の記録には触れません）`);

  const tries: TryReport[] = [];
  let missing = false;
  let lastCode: number | null = null;
  for (const n of [1, 2]) {
    const line = claudeStartCheckLine(worker, exe, tryDir, n);
    if (line === null) throw new Error('確かめの行を作れません');
    io.out(
      n === 1
        ? '次の1行を、別の端末で流してください（このスクリプトは実行しません）。zsh と bash の両方で通ります。終了コード・時刻・標準エラーの末尾を、試行のフォルダーに残します。認証の中身は読みません。'
        : '1回目が0ではなかったので、次に表示する2回目の行を、別の端末で流してください（1回目の行とは書く先が違います。初回は未ログイン扱いになることがあります。docs/setup/launcher-setup.md 1.3 節）。',
    );
    showSudoBlock(rawIo, [line]);
    await io.askEnter(`${n}回目の行を流す`);
    const record = readTryRecord(tryDir, n);
    if (record === null) {
      missing = true;
      break;
    }
    lastCode = record.exitCode;
    tries.push(buildTryReport(tryDir, n, record));
    if (record.exitCode === 0) break;
  }

  // 段の合否
  const stages: CheckLoginReport['stages'] = {
    'L-1': { status: '合格' },
    'L-2': { status: '未実行' },
    'L-3': { status: '未実行' },
  };
  const t1 = tries[0];
  const t2 = tries[1];
  if (t1 === undefined) {
    stages['L-2'] = { status: '未実行', note: '記録が無い又は形が違う' };
    stages['L-3'] = { status: '未実行', note: '1回目の記録が無い' };
  } else {
    stages['L-2'] = { status: t1.exitCode === 0 ? '合格' : '不合格' };
    if (t1.exitCode === 0) stages['L-3'] = { status: '未実行', note: '不要' };
    else if (t2 === undefined) stages['L-3'] = { status: '未実行', note: '記録が無い又は形が違う' };
    else stages['L-3'] = { status: t2.exitCode === 0 ? '合格' : '不合格' };
  }
  const report: CheckLoginReport = {
    version: 1,
    tryFolder: folder,
    machineBootTime: (env.bootTime ?? readBootTime)(),
    stages,
    tries,
  };
  writeCheckLoginReport(tryDir, report);

  // 報告（許可リストの項目だけ）
  io.out('--- 報告（担当に渡してよいのは、この表と check-login.json だけです） ---');
  io.out(`試行のフォルダー：${folder}`);
  io.out(`機械の起動時刻：${report.machineBootTime}`);
  const desc: Record<'L-1' | 'L-2' | 'L-3', string> = {
    'L-1': '起動係の設定の claude の実行ファイル',
    'L-2': '1回目の起動',
    'L-3': '2回目の起動',
  };
  for (const id of ['L-1', 'L-2', 'L-3'] as const) {
    const st = stages[id];
    io.out(`${id}\t${desc[id]}\t${st.status}${st.note !== undefined ? `（${st.note}）` : ''}`);
  }
  for (const t of tries) {
    const phrases = CHECK_LOGIN_PHRASES.map((p) => `${p}=${t.phrases[p]}`).join('、');
    io.out(
      `試行${t.tryNo}\t終了コード=${t.exitCode}（分類：${t.classification}）\t時刻=${t.at}\tリンクの先=${t.linkTarget}\t標準エラー=${t.stderrLines}行\t${phrases}`,
    );
  }
  io.out(`監督は ${shown(1, 'stderr')} と ${shown(1, 'ls')} などを自分で開いて見られます（担当には渡しません）。`);

  if (lastCode === null || missing) {
    io.out(
      '上の行を流してから、--check-login をもう一度流してください（新しいフォルダーで始まります）。記録が無い又は形が違う試行は、未実行として扱いました。',
    );
  } else if (lastCode !== 0) {
    io.out('claude を起こせなかった（原因は未特定。未ログインとは断定しない）。');
    io.out(
      '値の手がかり：127 は「実行ファイルが見つからない」形、126 は「実行できない」形、1 は未ログインなどで claude が終わった形です。',
    );
    const again = claudeLoginAgainLine(worker, exe);
    if (again !== null) {
      io.out(
        '認証の操作は監督が行います。ログインし直すときは次の1行を流し、claude が開いたら /login を打ってサインインし、済んだら claude を閉じて --check-login を流し直してください。',
      );
      showSudoBlock(rawIo, [again]);
    }
  } else {
    io.out('受注者として claude を起こし、1回応答させられました。');
  }
  // どの場合も、最後に、認証ファイルの有無だけを見る行を出す（中身は読まない。結果は受け取らない。記録は監督の申告による）
  io.out('受注者の認証ファイルの有無だけを見る行です（中身は読みません）。結果は監督の申告で記録します。');
  showSudoBlock(rawIo, [credentialsFileCheckLine(worker)]);
  return lastCode === 0 ? 0 : 1;
}

export async function runPrepare(env: PrepareEnv): Promise<number> {
  const { layout, io } = env;
  if (parsePrepareArgs(env.argv).checkLogin) return await runCheckLogin(env);
  const resolved = resolvePrepareRoster(env.argv);
  if (!resolved.ok) {
    // sudo の行を出す前に止まる
    for (const l of resolved.lines) io.err(l);
    return 1;
  }
  const { reset, roster } = resolved;
  let existing: M12State | null = null;
  try {
    existing = readState(layout.FILES.state);
  } catch (err) {
    // 版が合わない結果ファイルは、--reset のときだけ捨てる
    if (!reset) throw err;
  }
  if (reset) {
    // ハブが動いているかもしれないときは、何も消さずに止まる（設計書 2.1.6）
    const stopped = await checkHubStopped(layout, stopOptions(env));
    if (!stopped.ok) {
      io.err(`止まった段：--reset の前のハブの停止の確かめ（${HUB_RUNNING_NOTE}${stopped.reason}）`);
      io.err(`次にすること：${HUB_RUNNING_NEXT}`);
      return 1;
    }
    resetArtifacts(layout, io);
  }
  const now = env.now?.();
  const decision = decideStart(existing, { reset, ...(now !== undefined ? { now } : {}) });
  if (decision.action === 'stop') {
    for (const l of decision.lines) io.out(l);
    return decision.exitCode;
  }
  decision.state.roster = roster;
  const ctx: Ctx = { env, layout, io, state: decision.state, items: {} };
  // 控えとの照合の値を、初めからにした結果ファイルへ、すぐ書き戻す
  if (reset) saveState(ctx);
  io.out('のらねこ建設 M1-2 の確認　1本目：準備');
  io.out(
    `流す順：node src/hubgit/verify/m12-1-prepare.ts、node src/hubgit/verify/m12-2-run.ts、node src/hubgit/verify/m12-3-check.ts`,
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
      reportStop(err, io);
      io.out(tallyLine(ctx.items));
      return 1;
    }
    throw err;
  }
  io.out(tallyLine(ctx.items));
  io.out('次にすること：node src/hubgit/verify/m12-2-run.ts を流す');
  return tally(ctx.items).fail > 0 ? 1 : 0;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runPrepare({ layout: m12Layout(), argv: process.argv.slice(2), io: consoleIo() });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '1本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
