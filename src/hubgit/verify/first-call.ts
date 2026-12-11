import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// Issue 17：道具の「最初の呼出し」の判定 J-07a（設計書 4.5.2）。台帳の operation_log だけから、機械的に出す。
// 台帳の接続を受け取る純関数（台帳は読むだけ）。ハブに届かなかった誤りは、台帳に残らないので拾えない。

export type FirstCallStatus = '合格' | '不合格' | '未検証';

export interface FirstCallGroup {
  // 起動記録の id（operation_log の caller_ref）
  launchId: string;
  cli: string;
  purpose: string;
  tool: string;
  result: string;
  category: string | null;
  condition: string | null;
  // 組の最初の行が拒否のとき true（誤り）
  isError: boolean;
  // 最初の行が ticket_locked で、同じ組に後の accepted の行がある（順序の入れ替わりの疑い）
  reorderSuspect: boolean;
}

export interface FirstCallJudgement {
  status: FirstCallStatus;
  groups: FirstCallGroup[];
  errors: FirstCallGroup[];
  // 充てた CLI のうち、組が1つも無いもの
  missingClis: string[];
  // 目的が answer の起動に、組が少なくとも1つあるか
  answerCovered: boolean;
  // 通しが最後まで進んだか。false のときは、誤りが無くても未検証とする
  completed: boolean;
  summary: string;
  // 表示用の行（組の表、順序の入れ替わりの疑い、限界の注記）
  lines: string[];
}

interface LogRow {
  id: number;
  caller_ref: string;
  operation: string;
  result: string;
  reject_category: string | null;
  detail: string | null;
  cli: string | null;
  purpose: string | null;
}

function conditionOf(detail: string | null): string | null {
  if (detail === null) return null;
  try {
    const c = (JSON.parse(detail) as { condition?: unknown }).condition;
    return typeof c === 'string' ? c : null;
  } catch {
    return null;
  }
}

export const FIRST_CALL_LIMIT_NOTE =
  '注記：ハブに届かなかった誤り（CLI の側で呼出しを組み立てられなかったもの）は、台帳に残らないので、この判定では拾えません';

// 台帳から J-07a を判定する。assignedClis は、その通しで担当に充てた CLI。
// completed が false（2本目が途中で止まった）のとき、誤りがあれば不合格、無ければ未検証とする
export function judgeFirstCall(
  db: DatabaseSync,
  assignedClis: readonly string[],
  options: { completed: boolean } = { completed: true },
): FirstCallJudgement {
  // caller_kind が launch の行（in_progress は呼出しの成否ではないので除く）。未知の道具名の行も含む
  const rows = db
    .prepare(
      `SELECT o.id AS id, o.caller_ref AS caller_ref, o.operation AS operation, o.result AS result,
              o.reject_category AS reject_category, o.detail AS detail, l.cli AS cli, l.purpose AS purpose
       FROM operation_log o
       LEFT JOIN launches l ON CAST(l.id AS TEXT) = o.caller_ref
       WHERE o.caller_kind = 'launch' AND o.result <> 'in_progress'
       ORDER BY o.id ASC`,
    )
    .all() as unknown as LogRow[];

  const byKey = new Map<string, LogRow[]>();
  for (const r of rows) {
    const k = `${r.caller_ref}\u0000${r.operation}`;
    const list = byKey.get(k);
    if (list === undefined) byKey.set(k, [r]);
    else list.push(r);
  }

  const groups: FirstCallGroup[] = [];
  for (const list of byKey.values()) {
    const first = list[0];
    if (first === undefined) continue;
    const condition = conditionOf(first.detail);
    const isError = first.result === 'rejected';
    groups.push({
      launchId: first.caller_ref,
      cli: first.cli ?? '不明',
      purpose: first.purpose ?? '不明',
      tool: first.operation,
      result: first.result,
      category: first.reject_category,
      condition,
      isError,
      reorderSuspect: isError && condition === 'ticket_locked' && list.slice(1).some((r) => r.result === 'accepted'),
    });
  }
  groups.sort((a, b) => Number(a.launchId) - Number(b.launchId) || a.tool.localeCompare(b.tool));

  const errors = groups.filter((g) => g.isError);
  const missingClis = [...new Set(assignedClis)].filter((cli) => !groups.some((g) => g.cli === cli));
  const answerCovered = groups.some((g) => g.purpose === 'answer');

  let status: FirstCallStatus;
  if (errors.length > 0) status = '不合格';
  else if (!options.completed || missingClis.length > 0 || !answerCovered) status = '未検証';
  else status = '合格';

  const coverageNote =
    `覆い：CLI の欠け=${missingClis.length === 0 ? 'なし' : missingClis.join('、')}、` +
    `回答の起動の組=${answerCovered ? 'あり' : 'なし'}`;
  const summary =
    `最初の呼出し ${groups.length} 組のうち誤り ${errors.length} 件。${coverageNote}` +
    (options.completed ? '' : '。2本目が最後まで進んでいないので、覆いを確かめきれない');

  const lines: string[] = ['J-07a の組（CLI／起動の目的／道具／結果／区分／条件）：'];
  if (groups.length === 0) lines.push('（組がありません）');
  for (const g of groups) {
    lines.push(
      `起動${g.launchId}\t${g.cli}\t${g.purpose}\t${g.tool}\t${g.result}\t${g.category ?? '-'}\t${g.condition ?? '-'}${g.isError ? '\t誤り' : ''}`,
    );
  }
  for (const g of groups.filter((x) => x.reorderSuspect)) {
    lines.push(
      `順序の入れ替わりの疑い：起動${g.launchId} の ${g.tool} は、最初の行が ticket_locked で、同じ組に後の accepted の行があります（扱いは監督が決める）`,
    );
  }
  lines.push(coverageNote);
  lines.push(FIRST_CALL_LIMIT_NOTE);

  return { status, groups, errors, missingClis, answerCovered, completed: options.completed, summary, lines };
}

// ---- J-07b の材料（起動ごとの出力の有無・省略の行の有無・保存の失敗の有無） ----

export interface LaunchOutputMaterial {
  launchId: number;
  cli: string;
  purpose: string;
  outputExists: boolean;
  omissionLine: boolean;
  saveFailed: boolean;
}

const OMISSION_LINE = /… \d+ バイト省略 …/;
const SAVE_FAILED_LINE = /起動 (\d+) の出力の保存に失敗しました/;

// 控えの場所（evidenceDir）の launch-output/ と hub.log から、起動ごとの材料を並べる。中身は読み取るだけで、写さない
export function launchOutputMaterials(
  launches: ReadonlyArray<{ id: number; cli: string; purpose: string }>,
  evidenceDir: string,
): LaunchOutputMaterial[] {
  const failed = new Set<number>();
  const hubLog = path.join(evidenceDir, 'hub.log');
  if (existsSync(hubLog)) {
    for (const line of readFileSync(hubLog, 'utf8').split('\n')) {
      const m = SAVE_FAILED_LINE.exec(line);
      if (m?.[1] !== undefined) failed.add(Number(m[1]));
    }
  }
  return launches.map((l) => {
    const file = path.join(evidenceDir, 'launch-output', `${l.id}.log`);
    const exists = existsSync(file);
    return {
      launchId: l.id,
      cli: l.cli,
      purpose: l.purpose,
      outputExists: exists,
      omissionLine: exists && OMISSION_LINE.test(readFileSync(file, 'utf8')),
      saveFailed: failed.has(l.id),
    };
  });
}

export function materialLines(material: readonly LaunchOutputMaterial[]): string[] {
  const yn = (b: boolean) => (b ? 'あり' : 'なし');
  return material.map(
    (m) =>
      `起動${m.launchId}\t${m.cli}\t${m.purpose}\t出力=${yn(m.outputExists)}\t省略の行=${yn(m.omissionLine)}\t保存の失敗=${yn(m.saveFailed)}`,
  );
}
