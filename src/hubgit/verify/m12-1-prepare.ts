import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  askEnter,
  buildOrchestratorInstructions,
  decideStart,
  emit,
  formatOutput,
  type ItemRecord,
  M12,
  M12_FILES,
  M12_RESET_FILES,
  type M12State,
  parseM12Args,
  readState,
  recordStage,
  reportStop,
  runCommand,
  StopError,
  stageLabel,
  tally,
  tallyLine,
  writeState,
} from './m12-common.ts';

// 1本目：準備（設計書 3.5.1 の段1-1〜1-4）。sudo は実行しない。sudo の行は、表示だけして、監督が別の端末で流す。

// 監督が別の端末で1行ずつ流す、sudo の要る行（実行するのは監督。このスクリプトは実行しない）
export function sudoLines(): string[] {
  const editConfig =
    'const fs=require("node:fs");const [f,model,node,mirror,repo]=process.argv.slice(1);const c=JSON.parse(fs.readFileSync(f,"utf8"));const add=(a,v)=>{if(!a.includes(v))a.push(v);};add(c.write_file.launch_dir,"brief.json");add(c.clis.copilot.models,model);add(c.check_executables,node);delete c.repositories;if(!Array.isArray(c.mirrors))c.mirrors=[];if(!c.mirrors.some((m)=>m.mirror_path===mirror&&m.source_repo_path===repo))c.mirrors.push({mirror_path:mirror,source_repo_path:repo});fs.writeFileSync(f,JSON.stringify(c,null,2)+"\\n");';
  return [
    `sudo mkdir -p ${M12.testRepo} ${M12.hubHome} ${M12.mirrorsDir}`,
    `sudo chown "$(id -un):staff" ${M12.testRepo} ${M12.hubHome} ${M12.mirrorsDir}`,
    `sudo chmod 0755 ${M12.mirrorsDir}`,
    `sudo cp -p ${M12.launcherConfig} ${M12.launcherConfig}.bak-m12`,
    `sudo "$(command -v node)" -e '${editConfig}' ${M12.launcherConfig} ${M12.copilotModel} "$(node -e 'process.stdout.write(require("node:fs").realpathSync(process.execPath))')" ${M12.testMirror} ${M12.testRepo}`,
    `sudo -H -u ${M12.workerUser} /bin/zsh -lc 'printf "%s" "$HOME"' > ${M12_FILES.workerHome}`,
  ];
}

interface Ctx {
  state: M12State;
  items: Record<string, ItemRecord>;
}

function saveState(ctx: Ctx): void {
  // ハブの領域が（監督の sudo の後に）できるまでは、結果ファイルを書けない
  if (existsSync(M12.hubHome)) {
    writeState(M12_FILES.state, ctx.state);
  }
}

function markStage(ctx: Ctx, id: string, status: '完了' | '止まった', note?: string): void {
  if (existsSync(M12.hubHome)) {
    recordStage(M12_FILES.state, ctx.state, id, status, note);
  } else {
    ctx.state.stages[id] = { status, at: new Date().toISOString(), ...(note !== undefined ? { note } : {}) };
  }
}

function setItem(ctx: Ctx, id: string, status: ItemRecord['status'], summary: string): void {
  ctx.items[id] = { status, summary };
  ctx.state.items[id] = { status, summary };
  emit(`${id}\t${status}\t${summary}`);
}

// 段1-1 前提の点検
function stage11(ctx: Ctx): void {
  emit(`== ${stageLabel('1-1')}`);
  const major = Number(process.versions.node.split('.')[0]);
  if (!(major >= 24)) {
    throw new StopError('1-1', `Node.js の版が24未満です（${process.versions.node}）`, 'Node.js 24 以上で流し直す');
  }
  const git = runCommand('git', ['--version']);
  if (git.code !== 0) {
    throw new StopError('1-1', 'git を実行できません', 'git を使える状態にして流し直す');
  }
  emit(`Node.js ${process.versions.node}／${git.out.trim()}`);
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
    emit(`${cli}：起動係の設定にあります`);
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
    emit(`作業の根/${d}：権限 ${(statSync(p).mode & 0o777).toString(8)}`);
  }
  setItem(ctx, 'S-01', '合格', '前提（Node.js・git・起動係・作業の根）を点検した');
}

// 段1-2 sudo の行の表示と、監督の実行の確かめ
async function stage12(ctx: Ctx): Promise<void> {
  emit(`== ${stageLabel('1-2')}`);
  emit(
    '次の行を、別の端末で1行ずつ流してください（sudo の行は、このスクリプトは実行しません）。zsh と bash の両方で通ります。',
  );
  for (const line of sudoLines()) {
    emit(`  ${line}`);
  }
  await askEnter('別の端末で、上の行を上から順に1行ずつ実行する');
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
  let cfg: {
    write_file?: { launch_dir?: string[] };
    clis?: { copilot?: { models?: string[] } };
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
  const modelOk = cfg.clis?.copilot?.models?.includes(M12.copilotModel) === true;
  if (!mirrorOk || !briefOk || !modelOk) {
    throw new StopError(
      '1-2',
      `起動係の設定が足りません（写し=${String(mirrorOk)}、brief.json=${String(briefOk)}、モデル=${String(modelOk)}）`,
      '上の起動係の設定を直す行（5本目）を流し直す',
    );
  }
  if (!existsSync(M12_FILES.workerHome)) {
    throw new StopError('1-2', '受注者のホームの控えがありません', '上の最後の行（受注者のホームを控える行）を流す');
  }
  const workerHome = readFileSync(M12_FILES.workerHome, 'utf8').trim();
  if (!path.isAbsolute(workerHome) || workerHome === os.homedir()) {
    throw new StopError(
      '1-2',
      '受注者のホームの控えが不正です（監督のホームと同じ、又は絶対パスでない）',
      '上の最後の行を流し直す',
    );
  }
  setItem(ctx, 'S-02', '合格', 'sudo の行の結果（場所の持ち主・起動係の設定・受注者のホーム）を点検した');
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
  emit(`== ${stageLabel('1-3')}`);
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
  const agents = path.resolve('AGENTS.md');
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

  const workerHome = readFileSync(M12_FILES.workerHome, 'utf8').trim();
  const node = nodeReal();
  const git = whichGit();
  const config = {
    mcp_port: M12.mcpPort,
    ui_port: M12.uiPort,
    launcher_command: M12.launcherWrapper,
    worker_user: M12.workerUser,
    launch_timeout_ms: M12.launchTimeoutMs,
    return_limit: 3,
    model_table: [
      { cli: 'codex', model: 'default', model_vendor: 'openai' },
      { cli: 'agy', model: 'default', model_vendor: 'google' },
      { cli: 'copilot', model: M12.copilotModel, model_vendor: 'anthropic' },
    ],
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
      claude_allowed_tools: ['Read', 'Edit', 'Write', 'Bash'],
      agy_skip_permissions: true,
    },
  };
  writeFileSync(M12_FILES.config, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(M12_FILES.config, 0o600);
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
  writeFileSync(M12_FILES.orchestratorMcp, `${JSON.stringify(mcp)}\n`, { mode: 0o600 });
  chmodSync(M12_FILES.orchestratorMcp, 0o600);
  writeFileSync(M12_FILES.instructions, buildOrchestratorInstructions(), { mode: 0o600 });
  setItem(
    ctx,
    'S-03',
    '合格',
    '試験用のリポジトリ・ハブの設定・統括の接続設定・指示文を作った（認証の中身は書き出していない）',
  );
}

// 段1-4 単体の確かめ
function stage14(ctx: Ctx): void {
  emit(`== ${stageLabel('1-4')}`);
  const r = runCommand('npm', ['run', 'check']);
  ctx.state.prepareExitCode = r.code;
  const tail = r.out.trim().split('\n').slice(-6).join('\n');
  emit(tail);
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

// --reset：このスクリプトが作った、試験用の領域の中の、sudo の要らないものを消す
function resetArtifacts(): void {
  for (const f of M12_RESET_FILES) {
    if (existsSync(f)) rmSync(f, { force: true });
  }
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
  emit(
    '試験用の領域の中の、このスクリプトが作ったものを消しました（sudo の要るもの――受注者のクローンなど――は、3本目の片付けの行で示します）。',
  );
}

async function main(): Promise<number> {
  const { reset } = parseM12Args(process.argv.slice(2));
  if (reset) {
    resetArtifacts();
  }
  const decision = decideStart(readState(M12_FILES.state), { reset });
  if (decision.action === 'stop') {
    for (const l of decision.lines) emit(l);
    return decision.exitCode;
  }
  const ctx: Ctx = { state: decision.state, items: {} };
  emit('のらねこ建設 M1-2 の確認　1本目：準備');
  emit(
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
  } catch (err) {
    if (err instanceof StopError) {
      markStage(ctx, err.stage, '止まった', err.message);
      reportStop(err);
      emit(tallyLine(ctx.items));
      return 1;
    }
    throw err;
  }
  emit(tallyLine(ctx.items));
  emit('次にすること：node src/hubgit/verify/m12-2-run.ts を流す');
  return tally(ctx.items).fail > 0 ? 1 : 0;
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '1本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
