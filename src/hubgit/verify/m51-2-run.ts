import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HubGitPort, LauncherPort } from '../../contracts/ports.ts';
import { createHubGitPort } from '../git-port.ts';
import {
  consoleIo,
  formatOutput,
  type M12Io,
  type M12Layout,
  orchestratorLaunchLine,
  type PortProbe,
  probePort,
  readTestPassphrase,
  StopError,
  showSudoBlock,
  sleep,
} from './m12-common.ts';
import {
  announceResult,
  beginStage,
  defaultOsView,
  endStage,
  type HubObservation,
  type OsView,
  sampleOf,
  stageDone,
  writeState50,
} from './m50-common.ts';
import { defaultLauncherFor } from './m51-1-prepare.ts';
import {
  type CallObs,
  clearDigests,
  defaultRawCall,
  digestSudoLines,
  holdCommandOf,
  holdLocationOf,
  type LedgerView51,
  ledgerView51,
  looksLikeVersionLine,
  lstatOf,
  M51_PORTS,
  type M51Paths,
  type M51State,
  m51BaseWorkNo,
  m51Layout,
  m51Paths,
  m51Targets,
  NotRunStop51,
  type RawCallResult,
  readDigests,
  readState51,
  reportStop51,
  resolveGitPath,
  STAGE_LIMIT_MIN_51,
  setupSudoLines,
  stageLabel51,
  waitFor51,
} from './m51-common.ts';

// 2本目：通し（設計書 4.2 の段2-1・2-2）。
// 2-1：起動係の操作を、ハブを通さず、本物のポート（sudo -n）で直接呼ぶ。J-01〜J-04 の観測。
// 2-2：専用ハブを子として起動し、統括に起票と編成の提案をさせ、設計担当の起動の後に取り消す。J-05 の観測。
// 止まったら、証拠を残したまま止まり、流し直すと、結果ファイルの記録を飛ばして未完了の所から続ける

export interface HubProc51 {
  pid: number;
  kill(signal: NodeJS.Signals): boolean;
  exited: Promise<{ code: number | null; signal: string | null }>;
  release?: () => void;
}

export interface Run51Env {
  layoutFor: (round: number) => M12Layout;
  argv: readonly string[];
  io: M12Io;
  now?: () => Date;
  os?: OsView;
  ledgerFor?: (ledgerPath: string) => LedgerView51;
  probe?: (port: number) => Promise<PortProbe>;
  sleepFn?: (ms: number) => Promise<void>;
  limitScale?: number;
  mainPath?: string;
  launcherFor?: (layout: M12Layout) => LauncherPort;
  gitFor?: (layout: M12Layout) => Pick<HubGitPort, 'prepareMirror' | 'branchHead' | 'listMirrorRefs' | 'sendToMirror'>;
  rawCallFor?: (layout: M12Layout) => (op: string, input: unknown) => RawCallResult;
  spawnHub?: (seq: number, paths: M51Paths) => HubProc51;
  // ハブ機上のコマンド（stop）を監督の UID で流す口
  runMain?: (args: string[]) => Promise<{ code: number | null; out: string }>;
}

function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function defaultMainPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../hub/main.ts');
}

function defaultSpawnHub(mainPath: string) {
  return (seq: number, paths: M51Paths): HubProc51 => {
    const fd = openSync(paths.hubLog(seq), 'a', 0o600);
    // ハブは自分のプロセスグループで起こす。2本目の端末の Ctrl+C がハブへ届いて計画停止に入らないように
    const child = spawn(process.execPath, [mainPath, 'serve', '--hub-dir', paths.hubDir], {
      env: minimalEnv(),
      stdio: ['ignore', fd, fd],
      detached: true,
    });
    closeSync(fd);
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    if (child.pid === undefined) throw new Error('ハブの子プロセスを起動できませんでした');
    return { pid: child.pid, kill: (s) => child.kill(s), exited, release: () => child.unref() };
  };
}

function defaultRunMain(mainPath: string) {
  return async (args: string[]): Promise<{ code: number | null; out: string }> => {
    const r = spawnSync(process.execPath, [mainPath, ...args], {
      env: minimalEnv(),
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
}

const AUTHOR = { name: 'm51 verify', email: 'm51@example.invalid' };

export async function runRun(env: Run51Env): Promise<number> {
  const { io } = env;
  const now = env.now ?? (() => new Date());
  const os = env.os ?? defaultOsView();
  const wait = env.sleepFn ?? sleep;
  const scale = env.limitScale ?? 1;
  const probe = env.probe ?? probePort;
  const mainPath = env.mainPath ?? defaultMainPath();
  const runMain = env.runMain ?? defaultRunMain(mainPath);

  if (env.argv.length > 0) {
    io.err(`不明な引数です：${env.argv.join(' ')}（2本目に引数はありません）`);
    return 1;
  }
  let state: M51State | null;
  try {
    state = readState51(env.layoutFor(1).FILES.state);
  } catch (err) {
    io.err(`止まった段：結果ファイルの読取り（${err instanceof Error ? err.message : '読めません'}）`);
    return 1;
  }
  if (state === null || state.stageResults['1-4']?.status !== '合格') {
    io.err('止まった段：段1-4 m51 専用のハブの領域と試験用の編成の用意（1本目が終わっていません）');
    io.err('次にすること：node src/hubgit/verify/m51-1-prepare.ts を流す');
    return 1;
  }
  if (state.finished) {
    io.out('この回は完了しています。別の試験回として流すときは、1本目を --new-round を付けて流す');
    return 1;
  }
  const st: M51State = state;
  const layout = env.layoutFor(st.round);
  const paths = m51Paths(layout, st.round);
  const t = m51Targets(layout, st.round);
  const { M12, FILES } = layout;
  const ledger = (env.ledgerFor ?? ledgerView51)(FILES.ledger);
  const statePath = FILES.state;
  const ev = st.evidence;
  const limitMs = (min: number): number => Math.max(50, min * 60_000 * scale);
  const save = (): void => writeState50(statePath, st);
  const procs = new Map<number, HubProc51>();

  const launcher = (env.launcherFor ?? defaultLauncherFor)(layout);
  const rawCall = (env.rawCallFor ?? defaultRawCall)(layout);

  const nowIso = (): string => now().toISOString();

  async function runStage(id: string, fn: () => Promise<string>): Promise<boolean> {
    if (stageDone(st, id)) {
      io.out(`== 段${id}：済んでいるので飛ばします`);
      return true;
    }
    io.out(`== ${stageLabel51(id)}　開始 ${nowIso()}`);
    beginStage(statePath, st, id, now());
    try {
      const summary = await fn();
      endStage(statePath, st, id, '合格', summary, now());
      announceResult(io, id, '合格', summary);
      return true;
    } catch (err) {
      if (err instanceof StopError) {
        const status = err instanceof NotRunStop51 ? '未実行' : '不合格';
        endStage(statePath, st, id, status, err.message, now());
        announceResult(io, id, status, err.message);
        reportStop51(err, io);
        io.out(
          '次にすること（流し直し）：node src/hubgit/verify/m51-2-run.ts（結果ファイルの証拠は保持され、済んだ段は飛ばして、この段から続けます）',
        );
        return false;
      }
      throw err;
    }
  }

  // 起動係の結果を観測の記録にする（中身は残さない）
  function obsOf(res: { ok: true; result: unknown } | { ok: false; error: { code: string } }): CallObs {
    if (!res.ok) return { at: nowIso(), ok: false, code: res.error.code };
    const r = res.result as {
      outcome?: string;
      reason?: string | null;
      dirty_tracked?: boolean | null;
      untracked?: boolean | null;
      head?: string;
      had_dirty_tracked?: boolean;
      had_untracked?: boolean;
    };
    return {
      at: nowIso(),
      ok: true,
      ...(r.outcome !== undefined ? { outcome: r.outcome } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {}),
      ...(r.dirty_tracked !== undefined ? { dirty: r.dirty_tracked } : {}),
      ...(r.untracked !== undefined ? { untracked: r.untracked } : {}),
      ...(r.head !== undefined ? { head: r.head } : {}),
      ...(r.had_dirty_tracked !== undefined ? { hadDirtyTracked: r.had_dirty_tracked } : {}),
      ...(r.had_untracked !== undefined ? { hadUntracked: r.had_untracked } : {}),
    };
  }

  async function safe<T extends { ok: boolean }>(
    fn: () => Promise<T>,
  ): Promise<T | { ok: false; error: { code: string } }> {
    try {
      return await fn();
    } catch {
      return { ok: false, error: { code: 'exception' } };
    }
  }

  // ---- 段2-1 ----
  async function stage21(): Promise<string> {
    const d = ev.direct;
    const git = (env.gitFor ?? defaultGitFor)(layout);
    // 本線の写しと起点のコミット
    if (d.baseCommit === null) {
      await git.prepareMirror({ repo_path: M12.testRepo });
      const head = await git.branchHead({ repo_path: M12.testRepo, branch: 'main' });
      if (head === null) throw new StopError('2-1', '試験用の本線の main の先頭を取れません', '1本目を流し直す');
      d.baseCommit = head;
      save();
    }
    const base = d.baseCommit;
    // 起点のコミットを、試験専用の作業ブランチの参照で写しへ送り、写し側で一致を確かめる（空の写しのままだと create-clone の fetch が失敗する。指摘05）
    {
      const baseRef = `refs/heads/noraneko/${m51BaseWorkNo(st.round)}`;
      const refs = await git.listMirrorRefs({ repo_path: M12.testRepo });
      if (refs.find((r) => r.ref === baseRef)?.commit !== base) {
        const sent = await git.sendToMirror({ repo_path: M12.testRepo, commit: base as never, ref: baseRef });
        if (!sent.ok) {
          throw new StopError(
            '2-1',
            `起点のコミットを写しへ送れません（${sent.reason}）`,
            '試験用の本線と写しを確かめ、2本目を流し直す',
          );
        }
        const after = await git.listMirrorRefs({ repo_path: M12.testRepo });
        if (after.find((r) => r.ref === baseRef)?.commit !== base) {
          throw new StopError('2-1', '写しへ送った起点のコミットが、写し側で一致しません', '2本目を流し直す');
        }
      }
    }
    // 試験用のクローンを作る
    for (const [name, clonePath] of Object.entries(t.clones)) {
      if (d.created[name] !== undefined) continue;
      // 作成の成功と観測の保存の間で止まった後の流し直し：場所が既にあれば、先頭とブランチがこの回の物と一致するときだけ引き継ぐ（指摘21）
      if (lstatOf(clonePath) !== 'enoent') {
        const st = await safe(() => launcher.cloneStatus({ clone_path: clonePath }));
        if (st.ok && st.result.head === base && st.result.branch === t.branch(name)) {
          d.created[name] = clonePath;
          save();
          continue;
        }
        throw new StopError(
          '2-1',
          `${name} の場所に、この回の作成と確かめられない物が既にあります`,
          '中身を確かめ、この回の物でなければ監督が片付けてから、2本目を流し直す',
        );
      }
      const res = await safe(() =>
        launcher.createClone({
          mirror_path: M12.testMirror,
          base_commit: base as never,
          work_branch: t.branch(name),
          clone_path: clonePath,
          author: AUTHOR,
        }),
      );
      if (!res.ok) {
        throw new StopError(
          '2-1',
          `create-clone（${name}）が失敗しました（${'error' in res ? res.error.code : ''}）`,
          '起動係の設定（写しの登録）と作業の根を確かめ、2本目を流し直す',
        );
      }
      d.created[name] = clonePath;
      save();
    }
    io.out(
      `試験用のクローンを ${Object.keys(d.created).length} 件作りました（clones/${t.group}、clones/${t.group}-target）`,
    );

    // 担当の権限で状態を作る行と、中身の要約値（前）
    if (!d.setupDone) {
      for (const f of clearDigests(paths, t, 'before')) rmSync(f, { force: true });
      io.out(
        '次の行を、別の端末で1行ずつ流してください（sudo の行は、このスクリプトは実行しません）。受注者の権限で、試験用の状態（書込み権を外したファイル、未コミットの差分、未追跡のファイル、リンク、許していない場所の物）を作り、中身の要約値（前）を取ります。',
      );
      showSudoBlock(io, [...setupSudoLines(layout, t), ...digestSudoLines(layout, paths, t, 'before')]);
      await io.askEnter('別の端末で、上の行を上から順に1行ずつ実行する');
      const expect: Record<string, { dirty: boolean; untracked: boolean }> = {
        removable: { dirty: false, untracked: false },
        dirty: { dirty: true, untracked: false },
        untracked: { dirty: false, untracked: true },
        rebuild: { dirty: true, untracked: true },
      };
      for (const [name, want] of Object.entries(expect)) {
        const res = await safe(() => launcher.cloneStatus({ clone_path: t.clones[name as keyof typeof t.clones] }));
        if (!res.ok) throw new StopError('2-1', `clone-status（${name}）が失敗しました`, '2本目を流し直す');
        const got = { dirty: res.result.dirty_tracked, untracked: res.result.untracked === true };
        d.statusBefore[name] = got;
        if (got.dirty !== want.dirty || got.untracked !== want.untracked) {
          save();
          throw new StopError(
            '2-1',
            `試験用の状態（${name}）が、作ろうとした状態になっていません（差分=${got.dirty}、未追跡=${got.untracked}）`,
            '上の行をもう一度、上から順に流してから、2本目を流し直す',
          );
        }
      }
      const before = readDigests(paths, t, 'before');
      if (before === null) {
        throw new StopError(
          '2-1',
          '中身の要約値（前）を読めません（行が失敗した可能性）',
          '上の行をもう一度流してから、2本目を流し直す',
        );
      }
      d.digestBefore = before;
      const list = await safe(() => launcher.list({ kind: 'clones' }));
      d.listBefore =
        list.ok && list.result.kind === 'clones'
          ? { ok: true, names: list.result.entries, truncated: list.result.truncated }
          : { ok: false, names: [], truncated: false };
      d.setupDone = true;
      save();
    }

    // J-01：破棄
    async function destroy(label: string, p: string): Promise<void> {
      if (d.destroy[label] !== undefined) return;
      d.destroy[label] = obsOf(await safe(() => launcher.destroyClone({ clone_path: p, allow_uncommitted: false })));
      save();
    }
    await destroy('removable', t.clones.removable);
    if (d.lstatAfterRemove === null) {
      d.lstatAfterRemove = lstatOf(t.clones.removable);
      const l = await safe(() => launcher.list({ kind: 'clones' }));
      d.listAfterRemove =
        l.ok && l.result.kind === 'clones' ? l.result.entries.map((e) => e.name.split('/').at(-1) ?? e.name) : null;
      save();
    }
    await destroy('dirty', t.clones.dirty);
    await destroy('untracked', t.clones.untracked);
    for (const [label, p] of Object.entries(t.denied)) await destroy(label, p);

    // J-02：作り直し
    if (d.rebuild === null) {
      d.rebuild = obsOf(
        await safe(() =>
          launcher.rebuildClone({
            clone_path: t.clones.rebuild,
            mirror_path: M12.testMirror,
            target_commit: base as never,
            work_branch: t.branch('rebuild'),
            author: AUTHOR,
          }),
        ),
      );
      save();
    }
    if (d.statusAfterRebuild === null) {
      const s = await safe(() => launcher.cloneStatus({ clone_path: t.clones.rebuild }));
      if (s.ok) {
        d.statusAfterRebuild = {
          head: s.result.head,
          dirty: s.result.dirty_tracked,
          untracked: s.result.untracked !== false,
        };
        save();
      }
    }
    for (const [label, p] of Object.entries(t.denied)) {
      if (d.rebuildDenied[label] !== undefined) continue;
      d.rebuildDenied[label] = obsOf(
        await safe(() =>
          launcher.rebuildClone({
            clone_path: p,
            mirror_path: M12.testMirror,
            target_commit: base as never,
            work_branch: t.branch('denied'),
            author: AUTHOR,
          }),
        ),
      );
      save();
    }

    // J-03：一覧
    if (d.processGroups === null) {
      const pg = await safe(() => launcher.list({ kind: 'process_groups' }));
      d.processGroups =
        pg.ok && pg.result.kind === 'process_groups'
          ? {
              ok: true,
              groups: pg.result.groups.length,
              hasCommand: /command|argv|cmdline/i.test(JSON.stringify(pg.result)),
              truncated: pg.result.truncated,
            }
          : { ok: false, groups: 0, hasCommand: false, truncated: false };
      save();
    }
    if (d.listInvalid === null) {
      const r = rawCall('list', { kind: 'no_such_kind' });
      d.listInvalid = { code: r.code, errorCode: r.errorCode };
      save();
    }
    // J-04：CLI の状態
    if (d.cliVersion === null) {
      const r = await safe(() => launcher.cliStatus({ cli: 'claude', query: 'version' }));
      if (r.ok) {
        let text: string | null = null;
        try {
          const first = Buffer.from(r.result.output_b64, 'base64').toString('utf8').split('\n')[0]?.trim() ?? '';
          text = looksLikeVersionLine(first) ? first.slice(0, 80) : null;
        } catch {
          text = null;
        }
        d.cliVersion = { ok: true, exitCode: r.result.exit_code, timedOut: r.result.timed_out, versionText: text };
      } else {
        d.cliVersion = { ok: false, exitCode: null, timedOut: false, versionText: null };
      }
      save();
    }
    if (d.cliPrecondition === null) {
      d.cliPrecondition = obsOf(await safe(() => launcher.cliStatus({ cli: 'codex', query: 'version' })));
      save();
    }
    if (d.cliInvalid === null) {
      const r = rawCall('cli-status', { cli: 'claude', query: 'no_such_query' });
      d.cliInvalid = { code: r.code, errorCode: r.errorCode };
      save();
    }

    // 中身の要約値（後）
    if (d.digestAfter === null) {
      for (const f of clearDigests(paths, t, 'after')) rmSync(f, { force: true });
      io.out('操作がすべて済みました。中身の要約値（後）を取る行です。別の端末で1行ずつ流してください。');
      showSudoBlock(io, digestSudoLines(layout, paths, t, 'after'));
      await io.askEnter('別の端末で、上の行を上から順に1行ずつ実行する');
      const after = readDigests(paths, t, 'after');
      if (after === null) {
        throw new StopError(
          '2-1',
          '中身の要約値（後）を読めません',
          '上の行をもう一度流してから、2本目を流し直す（操作は繰り返しません）',
        );
      }
      d.digestAfter = after;
      const l = await safe(() => launcher.list({ kind: 'clones' }));
      d.listAfter =
        l.ok && l.result.kind === 'clones' ? { ok: true, names: l.result.entries } : { ok: false, names: [] };
      save();
    }
    return '起動係の新しい操作（destroy-clone・rebuild-clone・list・cli-status）を、sudo を通した本物の口で呼び、結果と要約値の前後を記録した';
  }

  // ---- 段2-2 ----
  const hubRunning = (h: HubObservation): boolean => {
    const s = sampleOf(os, h.pid);
    return s !== null && s.lstart === h.startedAt;
  };

  function readHubPid(): { pid?: unknown; hub_run_id?: unknown } | null {
    try {
      return JSON.parse(readFileSync(paths.hubPid, 'utf8')) as { pid?: unknown; hub_run_id?: unknown };
    } catch {
      return null;
    }
  }

  async function ensureHub(): Promise<HubObservation> {
    if (ev.hub !== null) {
      if (hubRunning(ev.hub)) return ev.hub;
      if (ev.cancel.hubExit === null && ev.hub.exit === null) {
        throw new NotRunStop51(
          '2-2',
          `前の流しが起動したハブ（PID ${ev.hub.pid}）が、同じプロセスとして見つかりません`,
          '台帳と hub.pid を確かめ、必要なら 1本目を --new-round で流して別の回にする',
        );
      }
      return ev.hub;
    }
    for (const port of [M12.mcpPort, M12.uiPort]) {
      if ((await probe(port)) !== 'refused') {
        throw new StopError(
          '2-2',
          `ポート ${port} が使われている（又は確かめられない）`,
          '使っているものを止めてから、2本目を流し直す',
        );
      }
    }
    const spawnHub = env.spawnHub ?? defaultSpawnHub(mainPath);
    const proc = spawnHub(1, paths);
    procs.set(proc.pid, proc);
    const obs: HubObservation = {
      seq: 1,
      pid: proc.pid,
      pgid: null,
      uid: null,
      startedAt: null,
      spawnedAt: nowIso(),
      hubRunId: null,
      killedAt: null,
      exit: null,
    };
    ev.hub = obs;
    void proc.exited.then((x) => {
      obs.exit = { code: x.code, signal: x.signal, at: nowIso() };
      save();
    });
    save();
    const up = await waitFor51(
      io,
      'ハブの起動',
      limitMs(STAGE_LIMIT_MIN_51['2-hub']),
      () => {
        const run = ledger.hubRunByPid(proc.pid);
        const rec = readHubPid();
        return run !== undefined && rec !== null && rec.pid === proc.pid && rec.hub_run_id === run.id;
      },
      () => '',
      wait,
    );
    if (!up) {
      throw new StopError(
        '2-2',
        'ハブの起動（運転行と hub.pid）を確かめられませんでした',
        `ハブのログ（${paths.hubLog(1)}）を読み、直してから 2本目を流し直す`,
      );
    }
    const sample = sampleOf(os, proc.pid);
    if (sample === null)
      throw new StopError(
        '2-2',
        `ハブ（PID ${proc.pid}）を OS で観測できませんでした`,
        'ps を読めるか確かめ、2本目を流し直す',
      );
    obs.pgid = sample.pgid;
    obs.uid = sample.uid;
    obs.startedAt = sample.lstart;
    obs.hubRunId = ledger.hubRunByPid(proc.pid)?.id ?? null;
    save();
    io.out(`子ハブを起動しました：PID ${obs.pid}、UID ${obs.uid}、開始時刻 ${obs.startedAt}、運転 ${obs.hubRunId}`);
    return obs;
  }

  async function stage22(): Promise<string> {
    const c = ev.cancel;
    const hub = await ensureHub();
    // a. 統括の起票と編成の提案
    if (c.workNo === null) {
      io.out(`判子の画面：http://127.0.0.1:${M12.uiPort}/　合言葉：${readTestPassphrase(layout) ?? '（読めません）'}`);
      await io.askEnter('判子の画面を開き、上の合言葉でログインしておく（開いたままにしておく）');
      io.out('統括（Claude Code、claude-opus-5-5）のセッションを起動する1行：');
      io.out(`  ${orchestratorLaunchLine(layout)}`);
      io.out(`統括へ最初に貼る指示文のファイル：${FILES.instructions}（cat で表示して、中身をそのまま貼る）`);
      await io.askEnter(
        '別の端末で上の1行を流して統括を起動し、/mcp で hub が接続済みであることを確かめ、指示文を貼る',
      );
      let no = '';
      const found = await waitFor51(
        io,
        '統括の起票',
        limitMs(STAGE_LIMIT_MIN_51['2-orch']),
        () => {
          no = ledger.firstTicketNo(st.startedAt) ?? '';
          return no !== '';
        },
        () => '',
        wait,
      );
      if (!found)
        throw new StopError(
          '2-2',
          '統括の起票を検知できませんでした',
          '統括のセッションの様子を確かめ、2本目を流し直す',
        );
      c.workNo = no;
      save();
      io.out(`チケットの作業番号：${no}`);
    }
    const workNo = c.workNo;

    // b. 設計の担当の起動
    if (c.design === null) {
      let l = ledger.designLaunch(workNo);
      const seen = await waitFor51(
        io,
        '設計担当の起動',
        limitMs(STAGE_LIMIT_MIN_51['2-design-launch']),
        () => {
          l = ledger.designLaunch(workNo);
          return l !== undefined && l.pgid !== null && l.pg_started_at !== null;
        },
        () => `：状態=${ledger.ticketState(workNo) ?? '（なし）'}`,
        wait,
      );
      if (!seen || l === undefined || l.pgid === null || l.pg_started_at === null) {
        throw new StopError(
          '2-2',
          '設計担当の起動（PGID と開始時刻つき）を台帳で確かめられませんでした',
          '統括の様子とハブのログを確かめ、2本目を流し直す',
        );
      }
      c.design = { launchId: l.id, pgid: l.pgid, pgStartedAt: l.pg_started_at, osUser: l.os_user };
      save();
      io.out(`設計担当の起動 ${l.id} を台帳で確かめました（PGID ${l.pgid}）`);
    }
    const design = c.design;

    // c. 取消しの判子の前後で、担当のグループを OS で観測し続ける（2秒ごと）
    const intervalMs = Math.max(1, 2000 * scale);
    let lastSampleMs = Number.NEGATIVE_INFINITY;
    const sample = (force = false): void => {
      const t0 = now().getTime();
      if (!force && t0 - lastSampleMs < intervalMs) return;
      lastSampleMs = t0;
      const list = os.listProcesses();
      if (list === null) return;
      // 起動した担当のグループと結び付ける：グループ番号に加えて、受注者の UID と、リーダーの開始時刻（台帳の記録）が合うものだけを数える。
      // 合わない（別のグループが番号を再利用した、別の UID が混じった）ときは、観測できなかったものとして null にする（指摘09）
      const members = list.filter((p) => p.pgid === design.pgid);
      const leader = members.find((p) => p.pid === design.pgid);
      const workerUid = ev.workerUid;
      const tied =
        members.length === 0 ||
        (workerUid !== null &&
          members.every((p) => p.uid === workerUid) &&
          (leader === undefined || leader.lstart === design.pgStartedAt));
      const count: number | null = tied ? members.length : null;
      c.gone ??= { launchId: design.launchId, pgid: design.pgid, observedFrom: nowIso(), samples: [], goneAt: null };
      c.gone.samples.push({ at: nowIso(), count });
      if (c.gone.goneAt === null && count !== null) {
        if (count > 0) c.seenAlive = true;
        else if (c.seenAlive) c.gone.goneAt = nowIso();
      }
    };
    // 取消しの判子の案内の前に、担当のグループが動いていることを1回観測する（取消しの前の観測）
    sample();
    if (ledger.ticketState(workNo) !== 'cancelled') {
      io.out(
        `監督の操作：判子の画面で、作業番号 ${workNo} の取消しの判子を押す。押されたら、このスクリプトが台帳で気づいて先へ進みます（Enter は要りません）。以降、担当のグループが OS 上で空になる時刻を、このスクリプトが2秒ごとに観測します`,
      );
    }
    const cancelled = await waitFor51(
      io,
      '取消しの反映',
      limitMs(STAGE_LIMIT_MIN_51['2-cancel']),
      () => {
        sample();
        return ledger.ticketState(workNo) === 'cancelled';
      },
      () => `：状態=${ledger.ticketState(workNo) ?? '（なし）'}`,
      wait,
    );
    if (!cancelled)
      throw new StopError(
        '2-2',
        '取消し（cancelled）を台帳で確かめられませんでした',
        '判子の画面を確かめ、2本目を流し直す',
      );
    sample(true);
    c.cancelledAt = ledger.cancelledAt(workNo) ?? c.cancelledAt;
    save();

    // d. 破棄の開始と、各行の結果
    const settled = (): boolean => {
      const rows = ledger.cloneRows(workNo).filter((r) => r.status !== 'create_failed');
      return rows.length > 0 && rows.every((r) => r.status === 'discarded' || r.status === 'discard_hold');
    };
    const done1 = await waitFor51(
      io,
      '作業クローンの片付け',
      limitMs(STAGE_LIMIT_MIN_51['2-discard']),
      () => {
        sample();
        return settled();
      },
      () =>
        `：${ledger
          .cloneRows(workNo)
          .map((r) => r.status)
          .join('・')}`,
      wait,
    );
    if (!done1)
      throw new StopError(
        '2-2',
        '作業クローンの片付けの結果を台帳で確かめられませんでした',
        'ハブのログと台帳を確かめ、2本目を流し直す',
      );
    sample(true);
    const rows1 = ledger.cloneRows(workNo);
    c.cloneIds = rows1.map((r) => r.id);
    c.discardStartedAt = ledger.discardStartedAt(c.cloneIds) ?? null;
    save();

    // e. 保留になった行：中身を見る行と、通知に出た discard-clone の1行を示し、その後の破棄を観測する
    const held = rows1.filter((r) => r.status === 'discard_hold');
    if (held.length > 0) {
      c.holdSeen = true;
      const notices = ledger.holdNotices(workNo);
      c.holdNoticeCommands = notices.map((n) => holdCommandOf(n)).filter((x): x is string => x !== null);
      save();
      io.out(
        '一部のクローンが破棄保留になりました（監督宛ての通知が出ています）。まず中身を確かめます。次の行を流してください：',
      );
      for (const r of held) io.out(`ls -la ${r.path}`);
      io.out(
        '中身を確かめたら、リポジトリの根で、通知に出た次の1行（--hub-dir と --hold が埋まっています）を流してください。流されたら、このスクリプトが台帳で気づいて先へ進みます（Enter は要りません）：',
      );
      for (const cmd of c.holdNoticeCommands) (io.outRaw ?? io.out)(cmd);
      if (c.holdNoticeCommands.length === 0)
        io.out(
          '（通知の文から、保留を解く行を取り出せませんでした。画面の通知と node src/hub/main.ts status を見てください）',
        );
      c.releaseShown = true;
      save();
      const released = await waitFor51(
        io,
        '保留を解いた後の破棄',
        limitMs(STAGE_LIMIT_MIN_51['2-hold-release']),
        () => {
          const rows = ledger.cloneRows(workNo).filter((r) => r.status !== 'create_failed');
          return rows.every((r) => r.status === 'discarded');
        },
        () =>
          `：${ledger
            .cloneRows(workNo)
            .map((r) => r.status)
            .join('・')}`,
        wait,
      );
      if (!released)
        throw new StopError(
          '2-2',
          '保留を解いた後の破棄（discarded）を台帳で確かめられませんでした',
          '上の1行を流したか確かめ、2本目を流し直す',
        );
    }

    // f. 最後の状態の観測
    const rows = ledger.cloneRows(workNo);
    c.clonesFinal = rows;
    c.cloneIds = rows.map((r) => r.id);
    c.discardStartedAt = ledger.discardStartedAt(c.cloneIds) ?? c.discardStartedAt;
    const notices = ledger.holdNotices(workNo);
    c.holdNoticeCounts = {};
    c.releaseRecords = {};
    for (const r of rows) {
      const loc = `clones/${path.posix.relative(t.clonesDir, r.path)}`;
      c.holdNoticeCounts[r.path] = notices.filter((n) => holdLocationOf(n) === loc).length;
      c.lstatFinal[r.path] = lstatOf(r.path);
      c.releaseRecords[r.path] = ledger.releaseCount(r.id);
    }
    const l = await safe(() => launcher.list({ kind: 'clones' }));
    c.listFinalNames = l.ok && l.result.kind === 'clones' ? l.result.entries.map((e) => e.name) : null;
    const git = (env.gitFor ?? defaultGitFor)(layout);
    try {
      const refs = await git.listMirrorRefs({ repo_path: M12.testRepo });
      c.mirrorRefsLeft = refs.map((r) => r.ref).filter((r) => r.endsWith(`/${workNo}`) || r.includes(`/${workNo}/`));
    } catch {
      c.mirrorRefsLeft = null;
    }
    c.rowsRemain = ledger.rowCounts(workNo);
    save();

    // g. ハブを止める（担当のプロセスはもう無い）
    if (c.hubExit === null) {
      const stop = await runMain(['stop', '--hub-dir', paths.hubDir]);
      io.out(stop.out);
      const exited = await waitFor51(
        io,
        'ハブの終了',
        limitMs(STAGE_LIMIT_MIN_51['2-exit']),
        () => hub.exit !== null || !hubRunning(hub),
        () => '',
        wait,
      );
      if (!exited)
        throw new StopError('2-2', 'ハブが上限の間に終了しませんでした', 'ハブの様子を確かめ、2本目を流し直す');
      c.hubExit = hub.exit === null ? { code: null, signal: null } : { code: hub.exit.code, signal: hub.exit.signal };
      save();
    }
    return `作業番号 ${workNo}：取消しの後、${rows.length} 件のクローンの片付け（保留 ${held.length} 件）と、写しの参照・台帳の行を観測し、ハブを止めた`;
  }

  try {
    io.out(`のらねこ建設 Issue 51（作業クローンの作り直しと破棄）の確認　2本目：通し（回 ${st.round}）`);
    io.out('試験用のハブは、このスクリプトとは別のプロセスグループで動かします。Ctrl+C は押さないでください');
    if (!(await runStage('2-1', stage21))) return finishStop();
    if (!(await runStage('2-2', stage22))) return finishStop();
    for (const p of procs.values()) p.release?.();
    io.out('次にすること：node src/hubgit/verify/m51-3-check.ts を流す');
    return 0;
  } catch (err) {
    if (err instanceof StopError) {
      reportStop51(err, io);
      return finishStop();
    }
    for (const p of procs.values()) p.release?.();
    throw err;
  }

  function finishStop(): number {
    for (const p of procs.values()) p.release?.();
    io.err('2本目は、ここで終わりました（この端末で Ctrl+C を押す必要はありません）。');
    const h = ev.hub;
    if (h !== null && ev.cancel.hubExit === null && hubRunning(h)) {
      io.err(
        `試験用のハブ（PID ${h.pid}）は動いたままです。流し直せば引き継ぎます。打ち切るときは：node ${mainPath} stop --hub-dir ${paths.hubDir}`,
      );
    }
    return 1;
  }
}

function defaultGitFor(
  layout: M12Layout,
): Pick<HubGitPort, 'prepareMirror' | 'branchHead' | 'listMirrorRefs' | 'sendToMirror'> {
  const gitPath = resolveGitPath();
  if (gitPath === null) throw new Error('git の場所を取れません');
  return createHubGitPort({
    gitPath,
    workRoot: layout.M12.workRoot,
    repositories: [{ repo_path: layout.M12.testRepo, mirror_path: layout.M12.testMirror, default_base_branch: 'main' }],
    author: AUTHOR,
  });
}

const isEntrypoint = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  try {
    process.exitCode = await runRun({
      layoutFor: (round) => m51Layout('', M51_PORTS, round),
      argv: process.argv.slice(2),
      io: consoleIo(),
    });
  } catch (err) {
    process.stderr.write(`${formatOutput(err instanceof Error ? err.message : '2本目の実行に失敗しました')}\n`);
    process.exitCode = 2;
  }
}
