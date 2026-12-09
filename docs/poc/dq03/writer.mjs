import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
db.exec("CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, grp INTEGER, v TEXT)");
const ins = db.prepare("INSERT INTO t(grp,v) VALUES(?,?)");
let g = Number(db.prepare("SELECT coalesce(max(grp),0) m FROM t").get().m);
for (;;) {
  g++;
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < 5; i++) ins.run(g, 'x'.repeat(200));
  db.exec("COMMIT");
  process.stdout.write(g + "\n");
}
