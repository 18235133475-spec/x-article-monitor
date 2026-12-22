const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { sandbox } = require('./fixture');

const script = (name) => path.join(__dirname, '../scripts', name);
const ref = 'refs/heads/state-backup';

// Two computers sharing one backup repository. No Git identity is configured anywhere.
function setup(t) {
  const dir = sandbox(t);
  const remote = path.join(dir, 'remote.git');
  const base = { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  execFileSync('git', ['init', '--bare', '-q', remote], { env: base });
  const bare = (...args) => execFileSync('git', ['--git-dir', remote, ...args], { env: base, encoding: 'utf8' }).trim();
  const computer = (name) => {
    const home = path.join(dir, name), file = path.join(home, 'state/authors.json');
    const env = { ...base, XAM_HOME: home, XAM_BACKUP_REPO: remote };
    const run = (file, ...args) => spawnSync(process.execPath, [script(file), ...args], { env, encoding: 'utf8' });
    const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
    return { home, file, env, run, ok,
      write: (text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); },
      authors: () => JSON.parse(fs.readFileSync(file, 'utf8')).authors };
  };
  return { bare, computer, saved: () => JSON.parse(bare('show', `${ref}:state/authors.json`)).authors };
}

test('未设置备份仓库时跳过', (t) => {
  const { computer } = setup(t);
  const a = computer('a');
  delete a.env.XAM_BACKUP_REPO;
  assert.match(a.ok('backup.js'), /跳过备份/);
  assert.equal(a.run('backup.js', 'restore').status, 1);
});

test('只在记录有变化时追加备份，主动移除的作者照样同步', (t) => {
  const { bare, computer, saved } = setup(t);
  const a = computer('a');
  assert.equal(a.run('backup.js', 'restore').status, 2); // no backup yet
  a.write('{"authors":{}}');
  a.ok('state.js', 'add', 'alice', '1');
  a.ok('backup.js');
  const first = bare('rev-parse', ref);
  assert.match(a.ok('backup.js'), /未变化/);
  assert.equal(bare('rev-parse', ref), first);
  a.ok('state.js', 'remove', 'alice');
  a.ok('backup.js');
  assert.deepEqual(saved(), {});
  assert.equal(bare('rev-parse', ref + '^'), first);
});

test('新电脑先加了作者再填备份地址，两边的作者和已发文章都留着', (t) => {
  const { computer, saved } = setup(t);
  const a = computer('a'), b = computer('b');
  a.write('{"authors":{}}');
  a.ok('state.js', 'add', 'alice', '1', '2');
  a.ok('state.js', 'add', 'bob', 'b1');
  a.ok('backup.js');
  b.write('{"authors":{}}');
  b.ok('state.js', 'add', 'alice', '2', '3');
  b.ok('state.js', 'add', 'carol', 'c1');
  b.ok('backup.js');
  for (const authors of [b.authors(), saved()]) {
    assert.deepEqual(Object.keys(authors).sort(), ['alice', 'bob', 'carol']);
    assert.deepEqual(authors.alice.delivered.sort(), ['1', '2', '3']);
  }
  // The first computer has not seen that version yet, so it merges too instead of overwriting it.
  a.ok('state.js', 'mark', 'bob', 'b2');
  a.ok('backup.js');
  assert.deepEqual(Object.keys(saved()).sort(), ['alice', 'bob', 'carol']);
  assert.deepEqual(saved().bob.delivered.sort(), ['b1', 'b2']);
});

test('一台电脑取消关注后，另一台不会把作者加回来，已发记录照样合并', (t) => {
  const { computer, saved } = setup(t);
  const a = computer('a'), b = computer('b');
  a.write('{"authors":{"alice":{"delivered":["1"]},"bob":{"delivered":[]}}}');
  a.ok('backup.js');
  b.write('{"authors":{}}');
  b.ok('backup.js');
  a.ok('state.js', 'remove', 'alice');
  a.ok('state.js', 'mark', 'bob', 'b1');
  a.ok('backup.js');
  b.ok('state.js', 'mark', 'alice', '2');
  b.ok('state.js', 'mark', 'bob', 'b2');
  b.ok('backup.js');
  a.ok('backup.js');
  for (const authors of [a.authors(), b.authors(), saved()]) {
    assert.deepEqual(Object.keys(authors), ['bob']);
    assert.deepEqual([...authors.bob.delivered].sort(), ['b1', 'b2']);
  }
});

test('记录丢失或损坏时不备份，恢复后损坏的文件另存', (t) => {
  const { bare, computer } = setup(t);
  const a = computer('a');
  a.write('{"authors":{"alice":{"delivered":["1"]}}}');
  a.ok('backup.js');
  const head = bare('rev-parse', ref);
  for (const bad of ['{"authors":', '{"authors":null}', '{"authors":{"alice":{}}}']) {
    a.write(bad);
    assert.equal(a.run('backup.js').status, 1);
    assert.equal(a.run('state.js', 'add', 'x').status, 1);
    assert.equal(fs.readFileSync(a.file, 'utf8'), bad);
    a.ok('backup.js', 'restore');
    assert.deepEqual(a.authors().alice.delivered, ['1']);
  }
  assert.equal(fs.readdirSync(path.dirname(a.file)).filter((f) => f.includes('.broken-')).length, 3);
  fs.rmSync(a.file);
  assert.equal(a.run('backup.js').status, 1);
  a.ok('backup.js', 'restore');
  assert.deepEqual(a.authors().alice.delivered, ['1']);
  assert.equal(bare('rev-parse', ref), head);
});

test('恢复会等正在写记录的程序，写回时不覆盖它刚加的作者', async (t) => {
  const { computer } = setup(t);
  const a = computer('a'), b = computer('b');
  a.write('{"authors":{"alice":{"delivered":["1"]}}}');
  a.ok('backup.js');
  b.write('{"authors":{}}');
  const lock = b.file + '.lock';
  fs.mkdirSync(lock);
  const child = require('child_process').spawn(process.execPath, [script('backup.js'), 'restore'], { env: b.env });
  const done = new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  b.write('{"authors":{"dave":{"delivered":["d1"]}}}');
  fs.rmdirSync(lock);
  assert.equal(await done, 0);
  assert.deepEqual(Object.keys(b.authors()).sort(), ['alice', 'dave']);
});
