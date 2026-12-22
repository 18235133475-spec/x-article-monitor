const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { sandbox } = require('./fixture');

test('同时登记和标记，谁的记录都不丢', async (t) => {
  const dir = sandbox(t);
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const file of ['state.js', 'record.js', 'env.js', 'paths.js']) fs.copyFileSync(path.join(__dirname, '../scripts', file), path.join(dir, 'scripts', file));
  const state = (...args) => new Promise((resolve) => spawn(process.execPath, [path.join(dir, 'scripts/state.js'), ...args]).on('close', resolve));
  fs.mkdirSync(path.join(process.env.XAM_HOME, 'state'), { recursive: true });
  fs.writeFileSync(path.join(process.env.XAM_HOME, 'state', 'authors.json'), '{"authors":{}}');
  assert.equal(await state('add', 'alice', 'old'), 0);
  const ids = Array.from({ length: 8 }, (_, i) => 'n' + i);
  const codes = await Promise.all([...ids.map((id) => state('mark', 'alice', id)), state('add', 'bob', 'b1')]);
  assert.ok(codes.every((c) => c === 0));
  const { authors } = JSON.parse(fs.readFileSync(path.join(process.env.XAM_HOME, 'state', 'authors.json')));
  assert.deepEqual(authors.alice.delivered.sort(), [...ids, 'old'].sort());
  assert.deepEqual(authors.bob.delivered, ['b1']);
  // A lock left by a shutdown does not block later runs.
  const lock = path.join(process.env.XAM_HOME, 'state', 'authors.json.lock');
  fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  assert.equal(await state('mark', 'bob', 'b2'), 0);
  assert.deepEqual(fs.readdirSync(path.join(process.env.XAM_HOME, 'state')), ['authors.json']);
});

test('缺少记录时报错，不自动建空记录', async (t) => {
  const dir = sandbox(t);
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const file of ['state.js', 'record.js', 'env.js', 'paths.js']) fs.copyFileSync(path.join(__dirname, '../scripts', file), path.join(dir, 'scripts', file));
  const state = await new Promise((resolve) => spawn(process.execPath, [path.join(dir, 'scripts/state.js'), 'authors']).on('close', resolve));
  assert.equal(state, 1);
  assert.equal(fs.existsSync(path.join(process.env.XAM_HOME, 'state', 'authors.json')), false);
});
