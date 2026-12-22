const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sandbox } = require('./fixture');
const { gemini, codex, object, string } = require('../scripts/models');

function scripts(dir, ...files) {
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (const file of files) fs.copyFileSync(path.join(__dirname, '..', 'scripts', file), path.join(dir, 'scripts', file));
}

test('loadEnv 忽略空行、注释和空值，保留已有环境变量', (t) => {
  const dir = sandbox(t);
  scripts(dir, 'env.js', 'paths.js');
  const { loadEnv } = require(path.join(dir, 'scripts/env.js'));
  loadEnv();
  fs.mkdirSync(process.env.XAM_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), [
    '  # XAM_TEST_F=no', '', '  XAM_TEST_A = " a=b #c "  ', "XAM_TEST_B='value'", 'XAM_TEST_C=   ',
    'XAM_TEST_D=from-file', 'XAM_TEST_E = ""', 'XAM_TEST_G= plain ', 'XAM_TEST_H=value', 'invalid line',
  ].join('\r\n'));
  process.env.XAM_TEST_D = 'existing';
  process.env.XAM_TEST_H = '';
  loadEnv();
  assert.deepEqual(Array.from('ABCDEFGH', (key) => process.env['XAM_TEST_' + key]),
    ['a=b #c', 'value', undefined, 'existing', undefined, undefined, 'plain', '']);
});

test('send_email 使用 fetch，确认返回码，密钥不进入参数或输出', (t) => {
  const dir = sandbox(t);
  scripts(dir, 'env.js', 'paths.js', 'send_email.js');
  fs.mkdirSync(process.env.XAM_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), 'MAIL_FROM=from\nMAIL_TO=to\n');
  fs.writeFileSync(path.join(dir, 'test.pdf'), 'pdf');
  fs.writeFileSync(path.join(dir, 'fake.js'), `
    const assert = require('node:assert/strict');
    AbortSignal.timeout = (ms) => ms;
    global.setTimeout = (f) => setImmediate(f);
    global.fetch = async (url, options) => {
      assert.equal(url, 'https://api.resend.com/emails');
      assert.equal(options.headers.Authorization, 'Bearer test-secret');
      assert.equal(options.signal, 180000);
      assert.equal(JSON.parse(options.body).attachments[0].content, 'cGRm');
      assert.ok(!process.argv.join(' ').includes('test-secret'));
      if (process.env.MOCK_BUSY) return { ok: false, status: 409 };
      if (process.env.MOCK_DROP) {
        require('fs').appendFileSync('keys', options.headers['Idempotency-Key'] + options.body + '\\n');
        throw new Error('响应丢失');
      }
      return process.env.MOCK_FAIL ? { ok: false, status: 403 } : { ok: true, status: 200 };
    };
  `);
  const send = () => spawnSync(process.execPath, ['--require', './fake.js', 'scripts/send_email.js', '--subject', '标题', 'test.pdf'],
    { cwd: dir, encoding: 'utf8' });
  assert.equal(send().status, 3);
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), 'RESEND_API_KEY=test-secret\n');
  const missingTo = send();
  assert.equal(missingTo.status, 3);
  assert.match(missingTo.stderr, /MAIL_TO/);
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), 'RESEND_API_KEY=test-secret\nMAIL_TO=to\n');
  const ok = send();
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^OK: [^\n]+\n$/);
  assert.doesNotMatch(ok.stdout + ok.stderr, /test-secret/);
  process.env.MOCK_FAIL = '1';
  const failed = send();
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /403/);
  assert.doesNotMatch(failed.stdout + failed.stderr, /test-secret/);
  process.env.MOCK_BUSY = '1';
  assert.equal(send().status, 4);
  delete process.env.MOCK_BUSY;
  process.env.MOCK_DROP = '1';
  assert.equal(send().status, 4);
  const sent = fs.readFileSync(path.join(dir, 'keys'), 'utf8').trim().split('\n');
  assert.equal(sent.length, 4);
  assert.equal(new Set(sent).size, 1);
  // Killed before the result was recorded: the next run repeats the same request, whatever it was asked to send.
  const keys = () => fs.readFileSync(path.join(dir, 'keys'), 'utf8').trim().split('\n').slice(4);
  const later = (subject) => spawnSync(process.execPath, ['--require', './fake.js', 'scripts/send_email.js', '--subject', subject, 'test.pdf', '--pending', 'p.json'], { cwd: dir });
  later('第一次');
  later('重做后的第二次');
  assert.deepEqual([keys().length, new Set(keys()).size], [8, 1]);
  fs.utimesSync(path.join(dir, 'p.json'), new Date(Date.now() - 864e5), new Date(Date.now() - 864e5));
  later('过了一天');
  assert.equal(new Set(keys()).size, 2);
  // The address was changed in between: a new request to the new address, not the waiting one to the old.
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), 'RESEND_API_KEY=test-secret\nMAIL_TO=new\n');
  later('换了邮箱');
  assert.equal(new Set(keys()).size, 3);
  assert.deepEqual(JSON.parse(JSON.parse(fs.readFileSync(path.join(dir, 'p.json'), 'utf8')).body).to, ['new']);
});

test('模型进程在空目录执行，隔离密钥、提示词、输入和结果', async (t) => {
  const dir = sandbox(t);
  // The programs live outside HOME here because HOME is what the models must not read.
  const fake = path.join(dir, 'model');
  process.env.HOME = path.join(dir, 'home');
  fs.mkdirSync(process.env.HOME);
  fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const after = (k) => args[args.indexOf(k) + 1];
const info = {
  args, cwd: process.cwd(), files: fs.readdirSync('.'), stdin: fs.readFileSync(0, 'utf8'),
  secrets: ['X_AUTH_TOKEN', 'X_CT0', 'RESEND_API_KEY'].some((k) => k in process.env),
};
if (args[0] === 'exec') {
  info.spec = JSON.parse(fs.readFileSync(after('--output-schema')));
  fs.writeFileSync(after('-o'), JSON.stringify({ answer: '复查' }));
} else {
  console.log(process.env.MODEL_RESULT || JSON.stringify({ status: 'SUCCESS', structured_output: { answer: '译文' } }));
}
fs.writeFileSync(${JSON.stringify(path.join(dir, 'record'))}, JSON.stringify(info));
`, { mode: 0o755 });
  Object.assign(process.env, { AGY_BIN: fake, CODEX_BIN: fake, X_AUTH_TOKEN: 'x', X_CT0: 'y', RESEND_API_KEY: 'z' });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'record')));
  const schema = object({ answer: string });
  assert.deepEqual(await gemini('原文', schema), { answer: '译文' });
  const a = read();
  assert.deepEqual(a.args, ['--model', 'gemini-4-carbon-high', '--mode', 'plan', '--sandbox', '--print-timeout', '3500s',
    '--output-format', 'json', '--json-schema', JSON.stringify(schema), '-p', '原文']);
  assert.equal(a.stdin, '');
  const images = ['一.png', '二.png'].map((s) => path.join(dir, s));
  assert.deepEqual(await codex('核对', schema, { images }), { answer: '复查' });
  const b = read();
  assert.equal(b.stdin, '核对');
  assert.deepEqual(b.spec, schema);
  assert.deepEqual(b.args.slice(0, 8), ['exec', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort=max',
    '--sandbox', 'read-only', '--skip-git-repo-check']);
  assert.match(b.args.join(' '), /--ignore-user-config .*--disable shell_tool/);
  assert.deepEqual(b.args.slice(-6), ['-i', images[0], '-i', images[1], '--', '-']);
  // The system, not the prompt, keeps the models away from the key file.
  const copy = sandbox(t);
  process.env.HOME = path.join(copy, 'home');
  process.env.XAM_HOME = path.join(process.env.HOME, '.x-article-monitor'); // the default place, inside HOME
  fs.mkdirSync(process.env.XAM_HOME, { recursive: true });
  const repo = path.join(process.env.HOME, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  scripts(repo, 'env.js', 'paths.js', 'cli.js', 'models.js');
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), 'RESEND_API_KEY=test-secret\n');
  fs.writeFileSync(path.join(copy, 'peek'), `#!/bin/sh
if out=$(cat "${process.env.XAM_HOME}/.env" 2>/dev/null); then :; else out=blocked; fi
printf '{"status":"SUCCESS","structured_output":{"answer":"%s"}}' "$out"
`, { mode: 0o755 });
  process.env.AGY_BIN = path.join(copy, 'peek');
  assert.deepEqual(await require(path.join(repo, 'scripts/models.js')).gemini('x', schema), { answer: 'blocked' });
  process.env.AGY_BIN = fake;
  for (const record of [a, b]) {
    assert.equal(record.secrets, false);
    assert.deepEqual(record.files, []);
    assert.equal(fs.existsSync(record.cwd), false);
  }
  for (const response of ['{"status":"ERROR","structured_output":{}}', '{"status":"SUCCESS"}', '原文不是 JSON']) {
    process.env.MODEL_RESULT = response;
    await assert.rejects(gemini('原文', schema), (e) => /Gemini/.test(e.message) && !e.message.includes('原文'));
  }
});
