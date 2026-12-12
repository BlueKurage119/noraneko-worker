import type { DatabaseSync } from 'node:sqlite';

// Issue 40：依頼票を道具の応答に載せたことの判定 J-08（設計書 6.1）と、4つの CLI の全体の判定 J-08x（6.1b）。
// 台帳の operation_log だけから機械的に出す純関数（台帳は読むだけ）。
// 示すのは「ハブが、その起動の道具の応答に依頼票を載せる処理を行い、台帳に記録した」ことまで。
// CLI が受け取ったこと、モデルが読んだことは示さない（検収担当の所見で見る）。

export type BriefReadStatus = '合格' | '不合格' | '未検証';

// 起動ごとの結果。載せた／載せそこね（受理されたのに印が無い）／覆えない（該当の呼出しが受理されていない）
export type BriefLaunchResult = '載せた' | '載せそこね' | '覆えない';

export interface BriefLaunchJudgement {
  launchId: number;
  cli: string;
  purpose: string;
  operation: 'claim_contract' | 'get_board';
  result: BriefLaunchResult;
}

export interface BriefReadJudgement {
  status: BriefReadStatus;
  launches: BriefLaunchJudgement[];
  // 載せそこねの起動
  missed: BriefLaunchJudgement[];
  // 充てた CLI のうち、載せた起動が1件も無いもの
  missingClis: string[];
  // 目的が answer の起動に、載せたものが1件以上あるか
  answerCovered: boolean;
  summary: string;
  lines: string[];
}

interface Row {
  caller_ref: string;
  operation: string;
  result: string;
  detail: string | null;
}

interface Detail {
  brief_attached?: unknown;
  revoked_lookup?: unknown;
  brief_omitted?: unknown;
}

function parseDetail(detail: string | null): Detail {
  if (detail === null) return {};
  try {
    const v = JSON.parse(detail) as unknown;
    return typeof v === 'object' && v !== null ? (v as Detail) : {};
  } catch {
    return {};
  }
}

// 台帳から J-08 を判定する。assignedClis は、その通しで担当に充てた CLI
export function judgeBriefRead(db: DatabaseSync, assignedClis: readonly string[]): BriefReadJudgement {
  const launches = db.prepare('SELECT id, cli, purpose FROM launches ORDER BY id ASC').all() as unknown as Array<{
    id: number;
    cli: string;
    purpose: string;
  }>;
  const rows = db
    .prepare(
      `SELECT caller_ref, operation, result, detail FROM operation_log
       WHERE caller_kind = 'launch' AND result IN ('accepted', 'unchanged')
       ORDER BY id ASC`,
    )
    .all() as unknown as Row[];

  const judged: BriefLaunchJudgement[] = launches.map((l) => {
    const operation = l.purpose === 'answer' ? 'get_board' : 'claim_contract';
    // 失効した識別子の記録済みの返し直し（4.4 の⑤）は、載せそこねに数えない
    // 作業の起動の claim_contract は、失効の返し直しを除く受理の行をすべて数える（印が無ければ載せそこね）。
    // 回答の起動の get_board は scope=my_queue など対象でない行があるので、印（brief_attached 又は brief_omitted）を持つ行だけを数える
    const mine = rows.filter((r) => {
      const d = parseDetail(r.detail);
      if (r.caller_ref !== String(l.id) || r.operation !== operation || d.revoked_lookup === true) return false;
      return operation === 'claim_contract' || d.brief_attached !== undefined || d.brief_omitted !== undefined;
    });
    const attached = mine.some((r) => {
      const n = parseDetail(r.detail).brief_attached;
      return typeof n === 'number' && n > 0;
    });
    const result: BriefLaunchResult = attached ? '載せた' : mine.length > 0 ? '載せそこね' : '覆えない';
    return { launchId: l.id, cli: l.cli, purpose: l.purpose, operation, result };
  });

  const missed = judged.filter((j) => j.result === '載せそこね');
  const missingClis = [...new Set(assignedClis)].filter(
    (cli) => !judged.some((j) => j.cli === cli && j.result === '載せた'),
  );
  const answerCovered = judged.some((j) => j.purpose === 'answer' && j.result === '載せた');

  let status: BriefReadStatus;
  if (missed.length > 0) status = '不合格';
  else if (missingClis.length > 0 || !answerCovered) status = '未検証';
  else status = '合格';

  const coverage =
    `覆い：載せた起動の無い CLI=${missingClis.length === 0 ? 'なし' : missingClis.join('、')}、` +
    `回答の起動で載せたもの=${answerCovered ? 'あり' : 'なし'}`;
  const count = (r: BriefLaunchResult) => judged.filter((j) => j.result === r).length;
  const summary = `起動 ${judged.length} 件のうち、載せた ${count('載せた')}／載せそこね ${count('載せそこね')}／覆えない ${count('覆えない')}。${coverage}`;

  const lines: string[] = ['J-08 の起動ごとの結果（CLI／起動の目的／道具／結果）：'];
  if (judged.length === 0) lines.push('（起動がありません）');
  for (const j of judged) {
    lines.push(`起動${j.launchId}\t${j.cli}\t${j.purpose}\t${j.operation}\t${j.result}`);
  }
  lines.push(coverage);
  lines.push(
    '注記：J-08 は、ハブが依頼票を応答に載せて台帳に記録したことまでを示します。CLI が受け取ったこと・モデルが読んだことは、検収担当の所見で見ます',
  );
  return { status, launches: judged, missed, missingClis, answerCovered, summary, lines };
}

export const BRIEF_CLIS = ['claude', 'codex', 'copilot', 'agy'] as const;

// J-08x：4つの CLI の全体。スクリプトは所見を受け取らないので、常に「未検証」を返す（合格を返す道は無い）。
// CLI ごとの J-08 の結果の一覧を添える。合格にできるのは、4つの CLI の証拠がそろった後の、監督の判断だけ
export function judgeBriefReadAll(j: BriefReadJudgement | null): {
  status: '未検証';
  summary: string;
  lines: string[];
} {
  const lines: string[] = [];
  const parts: string[] = [];
  for (const cli of BRIEF_CLIS) {
    let label: string;
    if (j === null) label = '台帳を読めない';
    else {
      const mine = j.launches.filter((x) => x.cli === cli);
      if (mine.length === 0) label = '起動なし';
      else if (mine.some((x) => x.result === '載せそこね')) label = '載せそこね';
      else if (mine.some((x) => x.result === '載せた')) label = '載せた';
      else label = '覆えない';
    }
    parts.push(`${cli}=${label}`);
    lines.push(`J-08x の CLI ごとの J-08：${cli}\t${label}`);
  }
  return {
    status: '未検証',
    summary: `未検証（理由：受け取った証拠の所見と、AGY を含む4つの CLI の証拠がそろっていません。合格にできるのは監督の判断だけです）。CLI ごとの J-08：${parts.join('、')}`,
    lines,
  };
}
