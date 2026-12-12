import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RelPath } from '../../contracts/launcher.ts';

// Issue 18：統括が成果物を道具で読んでから承認依頼を出したことの判定 J-09（設計書 6.1）と、
// 同じ版・同じパスを Git の口でも読めることの判定 J-10（6.2）。
// J-09 は、台帳（operation_log と approval_requests）だけから機械的に出す純関数（台帳は読むだけ）。
// 示すのは「承認依頼が受理される前に、その承認依頼と同じ版・同じパスの本文の全体を、ハブが read_deliverable の応答に載せる処理を行い、
// 台帳に記録した」ことまで。応答が統括に届いたこと、統括が読んだこと、要点が本文にもとづくことは示さない（検収担当の O-1 で見る）。

export type ArtifactStatus = '合格' | '不合格' | '未検証';

// 承認依頼ごとの結果
export type ArtifactRequestResult = '載せた' | '切られた' | '道具では読めていない' | '道具を使っていない';

// 印の行（read_deliverable が成立し、同じ版・同じパスで、承認依頼の受理より前に記録されたもの）
export interface ArtifactMark {
  logId: number;
  commit: string;
  path: string;
  sha256: string | null;
  truncated: boolean | null;
}

export interface ArtifactRequestJudgement {
  workNo: string;
  requestId: number;
  designCommit: string;
  designDocPath: string;
  result: ArtifactRequestResult;
  marks: ArtifactMark[];
  attempts: number;
}

export interface ArtifactReadJudgement {
  status: ArtifactStatus;
  requests: ArtifactRequestJudgement[];
  // 承認依頼の記録を結べなかったチケットの作業番号
  unlinked: string[];
  ticketCount: number;
  summary: string;
  lines: string[];
}

interface LogRow {
  id: number;
  target: string | null;
  result: string;
  detail: string | null;
}

function parseDetail(detail: string | null): Record<string, unknown> {
  if (detail === null) return {};
  try {
    const v = JSON.parse(detail) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export const ARTIFACT_LIMIT_NOTE =
  '注記：J-09 は、ハブが承認依頼の前に、同じ版・同じパスの本文の全体を応答に載せて台帳に記録したことまでを示します。応答が統括に届いたこと・統括が読んだことは示しません。承認依頼が本文にもとづくかは、検収担当が控えを読んで O-1 で判定します（合否を付けます）';

// 台帳から J-09 を判定する。台帳は読むだけ。1つの読取りのトランザクションの中で取る（別々の時点の行を突き合わせない）
export function judgeArtifactRead(db: DatabaseSync): ArtifactReadJudgement {
  db.exec('BEGIN');
  try {
    return judgeInside(db);
  } finally {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 読取りだけなので、閉じられなくても害は無い
    }
  }
}

function judgeInside(db: DatabaseSync): ArtifactReadJudgement {
  const tickets = db.prepare('SELECT id, work_no FROM tickets ORDER BY id').all() as unknown as Array<{
    id: number;
    work_no: string;
  }>;
  const requests: ArtifactRequestJudgement[] = [];
  const unlinked: string[] = [];

  for (const t of tickets) {
    const approvals = db
      .prepare('SELECT id, design_commit, design_doc_path FROM approval_requests WHERE ticket_id = ? ORDER BY id')
      .all(t.id) as unknown as Array<{ id: number; design_commit: string; design_doc_path: string }>;
    // 初回の受理の行（detail が NULL 又は detail.cached が true でない行）
    const accepted = (
      db
        .prepare(
          `SELECT id, target, result, detail FROM operation_log
           WHERE operation = 'submit_approval_request' AND target = ? AND result = 'accepted' ORDER BY id`,
        )
        .all(t.work_no) as unknown as LogRow[]
    ).filter((r) => parseDetail(r.detail).cached !== true);
    if (approvals.length !== accepted.length) {
      unlinked.push(t.work_no);
      continue;
    }
    const reads = (
      db
        .prepare(
          `SELECT id, target, result, detail FROM operation_log
           WHERE operation = 'read_deliverable' AND caller_kind = 'orchestrator' AND (target = ? OR target IS NULL)
           ORDER BY id`,
        )
        .all(t.work_no) as unknown as LogRow[]
    ).map((r) => ({ ...r, d: parseDetail(r.detail) }));

    approvals.forEach((a, i) => {
      const acceptId = (accepted[i] as LogRow).id;
      const prevId = i === 0 ? 0 : (accepted[i - 1] as LogRow).id;
      const marks: ArtifactMark[] = reads
        .filter(
          (r) =>
            r.target === t.work_no &&
            r.result === 'unchanged' &&
            r.id < acceptId &&
            r.d.commit === a.design_commit &&
            r.d.path === a.design_doc_path,
        )
        .map((r) => ({
          logId: r.id,
          commit: a.design_commit,
          path: a.design_doc_path,
          sha256: typeof r.d.sha256 === 'string' ? r.d.sha256 : null,
          truncated: typeof r.d.truncated === 'boolean' ? r.d.truncated : null,
        }));
      const attempts = reads.filter((r) => r.id < acceptId && r.id > prevId).length;
      let result: ArtifactRequestResult;
      if (marks.some((m) => m.truncated === false)) result = '載せた';
      else if (marks.some((m) => m.truncated === true)) result = '切られた';
      else if (attempts > 0) result = '道具では読めていない';
      else result = '道具を使っていない';
      requests.push({
        workNo: t.work_no,
        requestId: a.id,
        designCommit: a.design_commit,
        designDocPath: a.design_doc_path,
        result,
        marks,
        attempts,
      });
    });
  }

  const count = (r: ArtifactRequestResult) => requests.filter((x) => x.result === r).length;
  // 次の順に当てはめ、最初に当たったものを結果とする（設計書 6.1）
  let status: ArtifactStatus;
  let reason: string;
  if (tickets.length >= 2) {
    status = '未検証';
    reason = '台帳にチケットが2件以上あり、作業番号の無い試みの行をチケットに結べません';
  } else if (count('道具を使っていない') > 0) {
    status = '不合格';
    reason = '承認依頼の前に、道具で読んだ記録の無いものがあります';
  } else if (unlinked.length > 0) {
    status = '未検証';
    reason = '承認依頼の記録を結べませんでした';
  } else if (count('切られた') > 0 || count('道具では読めていない') > 0) {
    status = '未検証';
    reason = '道具では全体を読めていないものがあります（Git の口で読んだかは、台帳からは分かりません）';
  } else if (requests.length === 0) {
    status = '未検証';
    reason = '受理された承認依頼がありません';
  } else {
    status = '合格';
    reason = '';
  }

  const tail = `承認依頼 ${requests.length} 件のうち、載せた ${count('載せた')}／切られた ${count('切られた')}／道具では読めていない ${count('道具では読めていない')}／道具を使っていない ${count('道具を使っていない')}`;
  const summary =
    status === '合格' ? tail : status === '不合格' ? `${tail}。${reason}` : `未検証（理由：${reason}）。${tail}`;
  const lines: string[] = ['J-09 の承認依頼ごとの結果（作業番号／承認依頼／道具の試み／結果）：'];
  if (requests.length === 0) lines.push('（受理された承認依頼がありません）');
  for (const r of requests) {
    lines.push(`${r.workNo}\t承認依頼${r.requestId}\t試み${r.attempts}件・印${r.marks.length}件\t${r.result}`);
  }
  for (const w of unlinked) lines.push(`${w}\t承認依頼の記録を結べません`);
  lines.push(ARTIFACT_LIMIT_NOTE);
  return { status, requests, unlinked, ticketCount: tickets.length, summary, lines };
}

// ---- J-10 ----

export type ArtifactGitRowResult = '一致' | '読めない' | '違う' | '統括の Git の口では読めないパス';

export interface ArtifactGitRow {
  workNo: string;
  requestId: number;
  commit: string;
  path: string;
  truncated: boolean | null;
  result: ArtifactGitRowResult;
}

// Git で読めた本文（証拠の控えに写す）
export interface ArtifactGitBody {
  commit: string;
  path: string;
  bytes: Buffer;
}

export interface ArtifactGitJudgement {
  status: ArtifactStatus;
  rows: ArtifactGitRow[];
  bodies: ArtifactGitBody[];
  summary: string;
  lines: string[];
}

// 統括の指示文が Git の口に許す文字（英数字・ピリオド・アンダースコア・ハイフンと、区切りの /）
const GIT_MOUTH_PATH = /^[A-Za-z0-9._\-/]+$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

// Git の読取り（コミットとパスから blob のバイト列を返す。読めなければ例外）。試験が差し替える
export type ReadBlob = (commit: string, path: string) => Buffer;

// 試験用本線で、git -C <本線> cat-file blob '<commit>:<path>' に当たる読取りを行う（引数は配列で渡し、シェルを通さない）
export function gitCatFileReader(repoPath: string): ReadBlob {
  return (commit, path) =>
    execFileSync('git', ['-C', repoPath, 'cat-file', 'blob', `${commit}:${path}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
}

// J-09 の印の行ごとに、同じ版・同じパスを Git の口で読み、全体の SHA-256 を台帳の記録と比べる
export function judgeArtifactGit(j09: ArtifactReadJudgement, readBlob: ReadBlob): ArtifactGitJudgement {
  const rows: ArtifactGitRow[] = [];
  const bodies: ArtifactGitBody[] = [];
  for (const req of j09.requests) {
    for (const m of req.marks) {
      const base = {
        workNo: req.workNo,
        requestId: req.requestId,
        commit: m.commit,
        path: m.path,
        truncated: m.truncated,
      };
      // 1. 版とパスの形
      if (!COMMIT_RE.test(m.commit) || !RelPath.safeParse(m.path).success) {
        rows.push({ ...base, result: '読めない' });
        continue;
      }
      // 2. 統括の Git の口が許す文字
      if (!GIT_MOUTH_PATH.test(m.path)) {
        rows.push({ ...base, result: '統括の Git の口では読めないパス' });
        continue;
      }
      // 3. 読んで、全体の SHA-256 を比べる
      let bytes: Buffer;
      try {
        bytes = readBlob(m.commit, m.path);
      } catch {
        rows.push({ ...base, result: '読めない' });
        continue;
      }
      const same = m.sha256 !== null && createHash('sha256').update(bytes).digest('hex') === m.sha256;
      rows.push({ ...base, result: same ? '一致' : '違う' });
      if (!bodies.some((b) => b.commit === m.commit && b.path === m.path)) {
        bodies.push({ commit: m.commit, path: m.path, bytes });
      }
    }
  }

  const count = (r: ArtifactGitRowResult) => rows.filter((x) => x.result === r).length;
  let status: ArtifactStatus;
  let reason: string;
  if (count('読めない') > 0 || count('違う') > 0) {
    status = '不合格';
    reason = 'Git の口で読めない、又は SHA-256 が道具の記録と違う行があります';
  } else if (count('統括の Git の口では読めないパス') > 0) {
    status = '未検証';
    reason =
      '統括の Git の口が許す文字のほかを含むパスがあります（指示文は、そのパスでは止まって監督に知らせるよう求めています）';
  } else if (rows.length === 0) {
    status = '未検証';
    reason = '比べる行がありません（J-09 に印の行がありません）';
  } else {
    status = '合格';
    reason = '';
  }
  const tail = `印の行 ${rows.length} 件のうち、一致 ${count('一致')}／読めない ${count('読めない')}／違う ${count('違う')}／統括の Git の口では読めないパス ${count('統括の Git の口では読めないパス')}`;
  const summary =
    status === '合格' ? tail : status === '不合格' ? `${tail}。${reason}` : `未検証（理由：${reason}）。${tail}`;
  const lines: string[] = ['J-10 の印の行ごとの結果（作業番号／承認依頼／道具が切ったか／結果）：'];
  if (rows.length === 0) lines.push('（印の行がありません）');
  for (const r of rows) {
    const cut = r.truncated === null ? '不明' : r.truncated ? '切った' : '全文';
    lines.push(`${r.workNo}\t承認依頼${r.requestId}\t${cut}\t${r.result}`);
  }
  lines.push(
    '注記：J-10 は、本線で同じ版・同じパスを Git で読め、全体の SHA-256 が道具の記録と等しいことまでを示します。統括が Git の口を実際に使ったことは示しません',
  );
  return { status, rows, bodies, summary, lines };
}
