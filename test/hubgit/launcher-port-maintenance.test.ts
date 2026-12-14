import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LAUNCHER_TIMEOUT_MESSAGE } from '../../src/contracts/ports.ts';
import { createLauncherPort } from '../../src/hubgit/launcher-port.ts';

const FAKE = path.resolve('test/hubgit/fixtures/fake-launcher-ops.mjs');

describe('Issue 51 起動係の口：新しい4操作と応答の時間の上限（C-03 の口の部分）', () => {
  let tmp: string;
  before(() => {
    tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-port-maint-')));
  });
  after(() => {
    delete process.env.FAKE_LAUNCHER_HANG;
    delete process.env.FAKE_LAUNCHER_PID_FILE;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('C-03: 4操作の呼出しが操作名を渡し、応答が契約で検証される', async () => {
    const port = createLauncherPort({ executable: FAKE, fixedArgs: [] });
    const list = await port.list({ kind: 'clones' });
    assert.ok(list.ok);
    if (list.ok) assert.equal(list.result.kind, 'clones');
    const rebuild = await port.rebuildClone({
      clone_path: '/x/clones/a/b',
      mirror_path: '/x/mirrors/m.git',
      target_commit: 'b'.repeat(40) as never,
      work_branch: 'noraneko/NRK-0000014',
      author: { name: 'W', email: 'w@example.com' },
    });
    assert.ok(rebuild.ok);
    if (rebuild.ok) assert.equal(rebuild.result.had_untracked, true);
    const destroy = await port.destroyClone({ clone_path: '/x/clones/a/b', allow_uncommitted: false });
    assert.ok(destroy.ok);
    if (destroy.ok) assert.equal(destroy.result.outcome, 'removed');
    const status = await port.cliStatus({ cli: 'claude', query: 'version' });
    assert.ok(status.ok);
    // 要求の形が不正なら起動せず invalid_input
    const bad = await port.list({ kind: 'launches' } as never);
    assert.ok(!bad.ok);
    if (!bad.ok) assert.equal(bad.error.code, 'invalid_input');
  });

  it('C-05: 古い起動係の応答（clone-status に untracked がない、新しい操作名は invalid_input）が、実際の口を通ってそのままの形でハブへ届く', async () => {
    process.env.FAKE_LAUNCHER_OLD = '1';
    try {
      const port = createLauncherPort({ executable: FAKE, fixedArgs: [] });
      const status = await port.cloneStatus({ clone_path: '/x/clones/a/b' });
      assert.ok(status.ok);
      if (status.ok) {
        assert.equal(status.result.untracked, undefined);
        assert.equal(status.result.dirty_tracked, false);
      }
      const destroy = await port.destroyClone({ clone_path: '/x/clones/a/b', allow_uncommitted: false });
      assert.ok(!destroy.ok);
      if (!destroy.ok) assert.equal(destroy.error.code, 'invalid_input');
      const rebuild = await port.rebuildClone({
        clone_path: '/x/clones/a/b',
        mirror_path: '/x/mirrors/m.git',
        target_commit: 'b'.repeat(40) as never,
        work_branch: 'noraneko/NRK-0000014',
        author: { name: 'W', email: 'w@example.com' },
      });
      assert.ok(!rebuild.ok);
      if (!rebuild.ok) assert.equal(rebuild.error.code, 'invalid_input');
    } finally {
      delete process.env.FAKE_LAUNCHER_OLD;
    }
  });

  it('C-03（a）: 時間の上限を過ぎたら子を終わらせ、時間切れの結果を返す。上限を省くと待つ', async () => {
    const pidFile = path.join(tmp, 'pid.txt');
    process.env.FAKE_LAUNCHER_HANG = '1';
    process.env.FAKE_LAUNCHER_PID_FILE = pidFile;
    const port = createLauncherPort({ executable: FAKE, fixedArgs: [] });
    const started = Date.now();
    const res = await port.list({ kind: 'clones' }, { timeoutMs: 500 });
    const elapsed = Date.now() - started;
    assert.ok(!res.ok);
    if (!res.ok) {
      assert.equal(res.error.code, 'internal');
      assert.equal(res.error.message, LAUNCHER_TIMEOUT_MESSAGE);
    }
    assert.ok(elapsed >= 450 && elapsed < 5000, `経過 ${elapsed}ms`);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    // SIGTERM で終わる（猶予は2秒）
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    // 上限を渡さない呼出しは、今までどおり待つ（ここでは一定時間待っても戻らないことだけ確かめ、子を片付ける）
    const pidFile2 = path.join(tmp, 'pid2.txt');
    process.env.FAKE_LAUNCHER_PID_FILE = pidFile2;
    let settled = false;
    const pending = port.list({ kind: 'clones' }).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.equal(settled, false);
    process.kill(Number(readFileSync(pidFile2, 'utf8')), 'SIGKILL');
    await pending;
    assert.equal(settled, true);
  });
});
