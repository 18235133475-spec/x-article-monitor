const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./fixture');
const { runDaily, startedAt } = require('../scripts/daily');

const result = (code = 0, out = '') => ({ code, stdout: typeof out === 'string' ? out : JSON.stringify(out) });
const item = (id) => ({
  id, tweet_id: 't' + id, title: 'Title ' + id, published_at: '2026-12-18T19:30:00.000Z',
  author_name: '作者', url: 'https://x.com/test/article/t' + id,
});

const BLANK = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]>>endobj\ntrailer<</Root 1 0 R>>';

function scenario(t, options = {}) {
  const root = sandbox(t);
  process.env.XAM_ENGINE = 'cli';
  fs.mkdirSync(path.join(root, 'state'));
  fs.writeFileSync(path.join(root, 'state', 'authors.json'), '{"authors":{}}');
  const logs = [], calls = [], mails = [], waits = [], marks = [], checks = [], builds = [];
  const logDir = path.join(root, 'logs');
  const run = async (script, args) => {
    calls.push([script, ...args]);
    if (script === 'state.js') {
      if (args[0] === 'authors') return result(0, options.authors || ['alice']);
      if (args[0] === 'new') return result(0, options.fresh || JSON.parse(fs.readFileSync(args[2])));
      marks.push(...args.slice(2));
      return result(options.markCode);
    }
    if (script === 'fetch.js') {
      if (args[0] === 'list') return options.list?.(args[1]) || result(0, options.items || [item('1')]);
      const [, , tweet, dir] = args;
      const failure = options.fetch?.(tweet);
      if (failure) return failure;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'article.json'), JSON.stringify(item(tweet.slice(1))));
      return result(0, { image_failures: 0, warnings: [] });
    }
    if (script === 'build_pdf.js') {
      builds.push(args);
      return result(0, { pdf: args[1] });
    }
    if (script === 'send_email.js') {
      mails.push({ subject: args[1], text: args[3], pdf: args[4] });
      const pending = args.indexOf('--pending');
      if (pending > 0 && options.send?.code === 4) fs.writeFileSync(args[pending + 1], '');
      if (args[4] && options.send) return options.send;
      return result(0, 'OK: 已发送');
    }
    if (script === 'backup.js') return result(options.backupCode);
    throw new Error(script);
  };
  const check = (pdf) => {
    checks.push(pdf);
    return { problems: options.problems || [] };
  };
  const translate = options.translate || (() => ({
    title_zh: '翻/译:标题?',
  }));
  const daily = (extra) => runDaily({
    home: root, root, run, translate, check, wait: (ms) => waits.push(ms),
    now: () => new Date(2026, 11, 19, 9), print: (s) => logs.push(s), ...extra,
  });
  const backups = () => calls.filter(([script]) => script === 'backup.js').length;
  return { root, daily, builds, calls, logs, mails, waits, marks, checks, backups, logDir };
}

for (const [name, send] of [['退出码非零', result(2, 'OK: 误导')], ['缺少成功标记', result(0, '请求失败')]]) {
  test('发信' + name + '时不记录，下次运行继续尝试', async (t) => {
    const options = { send };
    const s = scenario(t, options);
    assert.equal(await s.daily(), 1);
    assert.deepEqual(s.marks, []);
    assert.equal(s.mails[1].subject, '[X 文章监测] 今天有 1 处没完成');
    assert.match(s.mails[1].text, /@alice《Title 1》.*下次运行会自动重试/);
    delete options.send;
    assert.equal(await s.daily(), 0);
    assert.deepEqual(s.marks, ['1']);
    assert.equal(s.backups(), 4); // before checking and at the end of each run
  });
}

test('收到成功回执才记录，使用文章 id，发信附北京日期和链接', async (t) => {
  const s = scenario(t);
  assert.equal(await s.daily(), 0);
  assert.deepEqual(s.calls.map(([script]) => script), [
    'backup.js', 'state.js', 'fetch.js', 'state.js', 'fetch.js', 'build_pdf.js', 'state.js', 'send_email.js', 'state.js', 'backup.js',
  ]);
  assert.deepEqual(s.waits, [5000]);
  assert.deepEqual(s.calls[4].slice(1, 4), ['article', 'alice', 't1']);
  assert.deepEqual(s.calls[8], ['state.js', 'mark', 'alice', '1']);
  const [mail] = s.mails;
  assert.equal(mail.subject, '[X 文章] @alice：翻/译:标题?');
  assert.match(mail.text, /作者 @alice\n\n翻\/译:标题\?\n原文标题：Title 1/);
  assert.match(mail.text, /北京时间.*2026-12-19 03:30:00/);
  assert.ok(mail.text.includes(item('1').url));
  assert.equal(mail.pdf, path.join(s.root, 'work/alice/1/2026-12-19-翻译标题.pdf'));
  assert.deepEqual(s.checks, [mail.pdf]);
  assert.equal(fs.readFileSync(path.join(s.logDir, '2026-12-19.log'), 'utf8'), s.logs.join('\n') + '\n');
});

for (const code of [3, 4]) {
  test(`登录异常 ${code} 立即停止整轮，只发提醒`, async (t) => {
    const fail = () => result(code, '不能出现在日志里的正文');
    const s = scenario(t, { authors: ['alice', 'bob'], [code === 3 ? 'list' : 'fetch']: fail });
    assert.equal(await s.daily(), 1);
    assert.equal(s.calls.filter(([script]) => script === 'fetch.js').length, code === 3 ? 1 : 2);
    assert.equal(s.mails.length, 1);
    assert.match(s.mails[0].text, /@alice.*更新 X 登录信息/);
    assert.doesNotMatch(s.logs.join(''), /正文|bob/);
    assert.deepEqual(s.marks, []);
  });
}

test('dry-run 检查 PDF，打印拟发邮件，不发正文或汇总、不记录、不备份', async (t) => {
  const s = scenario(t, { authors: ['alice', 'bob'], list: (h) => h === 'bob' ? result(0, []) : null });
  assert.equal(await s.daily({ dryRun: true }), 1);
  assert.equal(s.checks.length, 1);
  assert.match(s.logs.at(-3), /主题：\[X 文章\] @alice：翻\/译:标题\?[\s\S]*PDF：.*\.pdf/);
  assert.match(s.logs.at(-2), /主题：\[X 文章监测\] 今天有 1 处没完成\n@bob/);
  assert.deepEqual(s.mails, []);
  assert.deepEqual(s.marks, []);
  assert.equal(s.backups(), 0);
  assert.ok(!fs.existsSync(path.join(s.logDir, 'last_success')));
});

test('单篇不完整只重试一次，继续下一篇中文文章', async (t) => {
  const s = scenario(t, {
    items: [item('1'), item('2')], translate: () => ({ skipped: true }),
    fetch: (tweet) => tweet === 't1' ? result(0, { warnings: ['不完整'], image_failures: 1 }) : null,
  });
  assert.equal(await s.daily(), 1);
  assert.deepEqual(s.waits, [5000, 5000, 5000]);
  assert.deepEqual(s.marks, ['2']);
  assert.equal(s.backups(), 2);
  assert.equal(s.mails[0].subject, '[X 文章] @alice：Title 2');
  assert.match(s.mails[1].text, /Title 1.*自动重试/);
});

test('空列表与版面异常均列入汇总，不发有问题的 PDF', async (t) => {
  const s = scenario(t, {
    authors: ['alice', 'bob'], list: (h) => h === 'alice' ? result(0, []) : null,
    problems: [{ page: 4, problem: '方块字' }],
  });
  assert.equal(await s.daily(), 1);
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].subject, /2 处/);
  assert.match(s.mails[0].text, /@alice.*列表为空[\s\S]*@bob《Title 1》.*第 4 页/);
  assert.deepEqual(s.marks, []);
});

test('邮件发出后记录失败，立即停止且明确提示可能重复', async (t) => {
  const s = scenario(t, { authors: ['alice', 'bob'], items: [item('1'), item('2')], markCode: 1 });
  assert.equal(await s.daily(), 1);
  assert.deepEqual(s.marks, ['1', '2']);
  assert.equal(s.mails.length, 2);
  assert.match(s.mails[1].text, /@alice 的 2 篇新文章.*已发出.*可能重复/);
  assert.doesNotMatch(s.logs.join(''), /bob/);
});

test('备份失败保留已发记录并汇总，不写成功标记', async (t) => {
  const s = scenario(t, { backupCode: 1 });
  assert.equal(await s.daily(), 1);
  assert.deepEqual(s.marks, ['1']);
  assert.match(s.mails[1].text, /备份失败/);
  assert.ok(!fs.existsSync(path.join(s.logDir, 'last_success')));
});

test('正常完整运行才阻止同一北京时间日期的计划任务重复执行', async (t) => {
  const s = scenario(t, { fresh: [] });
  const scheduled = { scheduled: true, now: () => new Date(2026, 11, 19, 8, 47) };
  assert.equal(await s.daily({ dryRun: true }), 0);
  assert.equal(await s.daily(scheduled), 0);
  assert.equal(s.calls.length, 8);
  assert.equal(await s.daily(scheduled), 0);
  assert.equal(s.calls.length, 8);
  assert.equal(await s.daily(), 0);
  assert.equal(s.calls.length, 13);
  assert.equal(s.mails.length, 0);
});

test('活跃锁阻止重入，失效锁可接管，状态缺失时停止', async (t) => {
  const s = scenario(t);
  const lock = path.join(s.logDir, 'daily.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, String(process.pid)), startedAt(process.pid));
  assert.equal(await s.daily(), 0);
  assert.equal(s.calls.length, 0);
  fs.writeFileSync(path.join(lock, String(process.pid)), '同一个编号，另一个进程');
  fs.unlinkSync(path.join(s.root, 'state', 'authors.json'));
  assert.equal(await s.daily(), 1);
  assert.deepEqual(s.calls.map(([script]) => script), ['send_email.js']);
  assert.match(s.mails[0].text, /缺少监测记录/);
  assert.ok(!fs.existsSync(path.join(s.root, 'state', 'authors.json')));
  assert.ok(!fs.existsSync(lock));
});

test('真实 state 和 PDF 脚本子进程读写临时目录，第二次运行不重发', async (t) => {
  const root = sandbox(t);
  process.env.XAM_ENGINE = 'cli';
  const scripts = path.join(root, 'scripts'), state = path.join(root, 'state', 'authors.json');
  fs.mkdirSync(scripts);
  fs.mkdirSync(path.dirname(state));
  fs.writeFileSync(state, JSON.stringify({ authors: { alice: { delivered: [] } } }));
  fs.copyFileSync(path.join(__dirname, '../scripts/state.js'), path.join(scripts, 'state.js'));
  fs.copyFileSync(path.join(__dirname, '../scripts/env.js'), path.join(scripts, 'env.js'));
  fs.copyFileSync(path.join(__dirname, '../scripts/record.js'), path.join(scripts, 'record.js'));
  fs.copyFileSync(path.join(__dirname, '../scripts/paths.js'), path.join(scripts, 'paths.js'));
  const fake = (name, source) => fs.writeFileSync(path.join(scripts, name), source, { mode: 0o755 });
  const article = { ...item('1'), handle: 'alice', blocks: [{ id: 'b1', type: 'p', html: 'Original paragraph' }] };
  fake('fetch.js', `
    const fs = require('fs');
    const art = ${JSON.stringify(article)};
    if (process.argv[2] === 'list') console.log(JSON.stringify([art]));
    else {
      const dir = process.argv[5];
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dir + '/article.json', JSON.stringify(art));
      console.log(JSON.stringify({ image_failures: 0, warnings: [] }));
    }
  `);
  // Use the real translation checks and HTML renderer without starting Chromium.
  fake('build_pdf.js', `
    const BLANK = ${JSON.stringify(BLANK)};
    require('playwright').chromium.launch = async () => ({
      newPage: async () => ({ goto: async () => {}, evaluate: async () => [],
        pdf: async ({ path }) => require('fs').writeFileSync(path, BLANK) }),
      close: async () => {},
    });
    require(${JSON.stringify(require.resolve('../scripts/build_pdf'))});
  `);
  fake('send_email.js', "require('fs').appendFileSync('events', 'mail\\n'); console.log('OK: 已发');");
  fake('backup.js', "require('fs').appendFileSync('events', 'backup\\n');");
  const { translateArticle } = require('../scripts/translate');
  const translate = (dir) => translateArticle(dir, {
    codex: () => ({ title_zh: '文章', blocks: [{ id: 'b1', zh: '译文段落', rows: [] }], glossary: [] }),
    gemini: () => ({ title_zh: '文章', blocks: [], glossary: [], summary: '无需修改' }),
  });
  const check = (pdf) => {
    const html = fs.readFileSync(pdf.replace(/\.pdf$/, '.html'), 'utf8').split('<body>')[1];
    assert.match(html, /译文段落/);
    assert.doesNotMatch(html, /Original paragraph/);
    return { problems: [] };
  };
  const options = { root, home: root, translate, check, wait: () => {}, print: () => {} };
  assert.equal(await runDaily(options), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(state)).authors.alice.delivered, ['1']);
  assert.equal(await runDaily(options), 0);
  assert.equal(fs.readFileSync(path.join(root, 'events'), 'utf8'), 'backup\nmail\nbackup\nbackup\nbackup\n');
});

test('发信结果不明时不记录，汇总里说明可能收到两封', async (t) => {
  const s = scenario(t, { send: result(4) });
  assert.equal(await s.daily(), 1);
  assert.deepEqual(s.marks, []);
  assert.match(s.mails[1].text, /可能已经收到.*再发一次/);
});

test('没有新文章时也补上次失败的备份', async (t) => {
  const s = scenario(t, { fresh: [] });
  assert.equal(await s.daily(), 0);
  assert.equal(s.backups(), 2);
});

test('Agent 引擎拒绝无人值守每日监测且不抓取文章', async (t) => {
  const s = scenario(t);
  process.env.XAM_ENGINE = 'agent';
  assert.equal(await s.daily(), 1);
  assert.equal(s.calls.filter(([script]) => script === 'fetch.js').length, 0);
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].text, /每日自动监测需要 Codex 和 Gemini 命令行/);
});

test('定时任务遇到手动运行时等锁释放再跑，不跳过当天', async (t) => {
  const s = scenario(t, { fresh: [] });
  const lock = path.join(s.logDir, 'daily.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, String(process.pid)), startedAt(process.pid));
  let waited = 0;
  const wait = () => { if (!waited++) fs.rmSync(lock, { recursive: true }); };
  assert.equal(await s.daily({ scheduled: true, wait }), 0);
  assert.equal(waited, 1);
  assert.ok(s.calls.length > 0);
});

test('8:47 前手动跑过不算当天已完成', async (t) => {
  const s = scenario(t, { fresh: [] });
  assert.equal(await s.daily({ now: () => new Date(2026, 11, 19, 7) }), 0);
  const n = s.calls.length;
  assert.equal(await s.daily({ scheduled: true }), 0);
  assert.ok(s.calls.length > n);
});

test('昨天错过的检查，今天 8:47 前登录也会补跑，补跑后 8:47 照常再查', async (t) => {
  const s = scenario(t, { fresh: [] });
  const at = (h, m) => ({ scheduled: true, now: () => new Date(2026, 11, 19, h, m) });
  for (const [h, m, ran] of [[7, 0, true], [7, 30, false], [8, 47, true], [10, 0, false]]) {
    const n = s.calls.length;
    assert.equal(await s.daily(at(h, m)), 0);
    assert.equal(s.calls.length > n, ran, `${h}:${m}`);
  }
});

test('翻译期间取消监测或已手动交付的文章不再发送', async (t) => {
  const options = {};
  const s = scenario(t, options);
  options.translate = null;
  const translate = () => { options.fresh = []; return { skipped: true }; };
  assert.equal(await s.daily({ translate }), 0);
  assert.deepEqual([s.mails, s.marks], [[], []]);
});

test('PDF 超过上限时说明原因，不当成可重试的故障', async (t) => {
  const s = scenario(t, { send: result(5) });
  assert.equal(await s.daily(), 1);
  assert.match(s.mails[1].text, /28 MB.*拆开发送/);
  assert.doesNotMatch(s.mails[1].text, /下次运行会自动重试/);
  assert.equal(await s.daily(), 0);
  assert.equal(s.mails.length, 2);
});

test('同一作者的几篇新文章从新到旧合成一个 PDF、一封邮件，一次记录', async (t) => {
  const s = scenario(t, { items: [{ ...item('2'), published_at: '2026-12-17T00:00:00.000Z' }, item('1')] });
  assert.equal(await s.daily(), 0);
  assert.equal(s.builds.length, 1);
  assert.deepEqual(s.builds[0].slice(-2), ['1', '2'].map((id) => path.join(s.root, 'work/alice', id)));
  assert.equal(s.mails.length, 1);
  assert.equal(s.mails[0].subject, '[X 文章] @alice：2 篇新文章');
  assert.match(s.mails[0].text, /1\. [\s\S]*article\/t1\n\n2\. [\s\S]*article\/t2/);
  assert.equal(path.basename(s.mails[0].pdf), '2026-12-19-作者 2 篇新文章.pdf');
  assert.deepEqual(s.marks, ['1', '2']);
});

test('发信结果不明后又有新文章：先原样重发那一封，新文章另发，不漏记', async (t) => {
  const options = { send: result(4) };
  const s = scenario(t, options);
  assert.equal(await s.daily(), 1);
  delete options.send;
  options.items = [item('1'), item('2')];
  const before = s.mails.length;
  assert.equal(await s.daily(), 0);
  assert.deepEqual(s.builds.slice(1).map((b) => b.slice(4).map((d) => path.basename(d))), [['1'], ['2']]);
  assert.equal(s.mails.length - before, 2);
  assert.deepEqual(s.marks, ['1', '2']);
});

test('合并发送前有一篇已手动交付：去掉它重新生成，其余照发', async (t) => {
  const options = { items: [item('1'), item('2')] };
  const s = scenario(t, options);
  let n = 0;
  assert.equal(await s.daily({ translate: () => { if (++n === 2) options.fresh = [item('2')]; return { skipped: true }; } }), 0);
  assert.deepEqual(s.builds.map((b) => b.slice(4).length), [2, 1]);
  assert.equal(s.mails.length, 1);
  assert.deepEqual(s.marks, ['2']);
});
