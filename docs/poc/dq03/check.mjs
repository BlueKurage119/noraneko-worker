import { DatabaseSync, backup } from 'node:sqlite';
const db = new DatabaseSync('t.db');
console.log('journal_mode', db.prepare("PRAGMA journal_mode").get());
console.log('integrity', db.prepare("PRAGMA integrity_check").get());
const bad = db.prepare("SELECT count(*) c FROM (SELECT grp FROM t GROUP BY grp HAVING count(*)<>5)").get();
const mx = db.prepare("SELECT max(grp) m, count(*) n FROM t").get();
console.log('partial groups', bad, 'max grp', mx);
console.log('backup fn', typeof backup);
if (typeof backup === 'function') { const n = await backup(db, 'bk.db'); const b = new DatabaseSync('bk.db'); console.log('backup pages', n, b.prepare("PRAGMA integrity_check").get(), b.prepare("SELECT count(*) n FROM t").get()); }
// 2接続の同時書込み
const d2 = new DatabaseSync('t.db');
db.exec("BEGIN IMMEDIATE");
try { d2.exec("BEGIN IMMEDIATE"); console.log('second writer: allowed?!'); } catch (e) { console.log('second writer rejected:', e.message); }
db.exec("ROLLBACK");
console.log('sqlite', db.prepare("SELECT sqlite_version() v").get());
