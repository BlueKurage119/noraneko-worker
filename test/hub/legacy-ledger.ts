import { LEDGER_DDL } from '../../src/contracts/ledger-schema.ts';

// 版1〜3の台帳の表の定義（移行の試験で旧版の台帳を作るための物。LEDGER_DDL は今の版4）

// 版3までの clones（枠ごとに1行。slot_id が UNIQUE）
export const CLONES_V3_DDL = `CREATE TABLE clones (
  id           INTEGER PRIMARY KEY,
  slot_id      INTEGER NOT NULL UNIQUE REFERENCES roster_slots(id),
  path         TEXT NOT NULL UNIQUE,
  owner_user   TEXT NOT NULL,
  base_commit  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  discarded_at TEXT
) STRICT;`;

// 版3の台帳の定義
export function ledgerDdlV3(): string[] {
  return LEDGER_DDL.filter((d) => !d.startsWith('CREATE UNIQUE INDEX clones_one_active')).map((d) =>
    d.startsWith('CREATE TABLE clones ') ? CLONES_V3_DDL : d,
  );
}

// 版2の台帳の定義（Issue 50 で足した表と check_runs の列がない）
export function ledgerDdlV2(): string[] {
  return ledgerDdlV3()
    .filter(
      (d) => !d.includes('launch_reservations') && !d.includes('launch_end_unconfirmed') && !d.includes('hub_runs'),
    )
    .map((d) => d.replace(/,\n {2}delivery_id[\s\S]*?STRICT;/, '\n) STRICT;'));
}

// 版1の台帳の定義（Issue 16 で足した表と列がない）
export function ledgerDdlV1(): string[] {
  return ledgerDdlV2()
    .filter((d) => !d.includes('wake_requests'))
    .map((d) => d.replace(/\n {2}purpose .*?,\n/, '\n'))
    .map((d) => d.replace('\n  reply_to_post_id INTEGER,', ''));
}
