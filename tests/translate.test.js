const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { sandbox, promptData } = require('./fixture');
const { translateArticle, agentTranslate, validateBlocks } = require('../scripts/translate');

const html = '<a href="https://example.org?a=1&amp;b=2"><b>Use</b></a><br><code>hello()</code>';
const block = { id: 'b1', type: 'p', html };
const table = { id: 'b2', type: 'table', rows: [['Name', 'Code'], ['Alex', '<code>x</code>']] };
const translated = (id, zh) => ({ id, zh, rows: [] });
const p = translated('b1', html.replace('Use', '使用'));
const tbl = { id: 'b2', zh: '', rows: [['姓名', '代码'], ['Alex', '<code>x</code>']] };
const term = { term: 'Code', zh: '代码', note: '执行指令的文字。' };
const save = (dir, data) => fs.writeFileSync(path.join(dir, 'article.json'), JSON.stringify(data));
const translation = (dir) => path.join(dir, 'translation.json');

test('校验段落 id、标签、属性、链接、代码和表格每一格', () => {
  const validate = (list) => validateBlocks([block, table], list);
  assert.equal(validate([p, tbl]).size, 0);
  assert.match(validate([p]).get('b2'), /缺少/);
  assert.match(validate([p, tbl, translated('x', '多余')]).get('x'), /多余/);
  assert.match(validate([p, p, tbl]).get('b1'), /重复/);
  for (const bad of [
    '', '   ', html + '<br onclick="run()">', html + '<img src="x">', html + '<script>x</script>',
    html + '<i class="x"></i>', html + '</b>', html + '<b><i></b></i>', html + '<b',
    html.replace('href', 'title'), html.replace('href', 'onclick="a" href'), html.replace('href', 'href="x" href'),
    html.replace('org', 'com'), html.replace(/<a .*?>|<\/a>/g, ''), html.replace('hello', 'bye'),
    html.replace(/<\/?code>/g, ''), html + '<code>extra</code>', html.replace('<br>', ''), html.replace(/<\/?b>/g, ''), html + '<i>x</i>', html + '<a href="x">新</a>',
  ]) assert.ok(validate([translated('b1', bad), tbl]).has('b1'), bad);
  assert.ok(validate([{ ...p, rows: [['不该出现']] }, tbl]).has('b1'));
  for (const rows of [[], [['x'], ['y']], [['x', 'y'], ['a']], [['x', 'y'], ['', '<code>x</code>']],
    [['x', 'y'], ['a', 'x']], [['x', '<img>'], ['a', '<code>x</code>']]]) {
    assert.ok(validate([p, { ...tbl, rows }]).has('b2'));
  }
  assert.ok(validate([p, { ...tbl, zh: '多余' }]).has('b2'));
  const gap = { id: 'b3', type: 'table', rows: [['A', '']] };
  const cells = (...row) => validateBlocks([gap], [{ id: 'b3', zh: '', rows: [row] }]).size;
  assert.deepEqual([cells('甲', ''), cells('', ''), cells('甲', '无')], [0, 1, 1]);
  const code = { id: 'b5', type: 'table', rows: [['<code> </code>']] };
  assert.equal(validateBlocks([code], [{ id: 'b5', zh: '', rows: [['<code> </code>']] }]).size, 0);
  const paras = { id: 'b6', type: 'p', html: 'a<br><br>b<br>c' };
  assert.deepEqual(['甲<br><br>乙<br>丙', '甲<br>乙<br><br>丙', '甲<br>乙<br>丙<br>', '甲 <br> <br> 乙<br>丙'].map((zh) =>
    validateBlocks([paras], [translated('b6', zh)]).size), [0, 1, 1, 0]);
  const styled = { id: 'b4', type: 'p', html: '<s>a</s> and <s>b</s>' };
  const style = (zh) => validateBlocks([styled], [translated('b4', zh)]).size;
  assert.deepEqual([style('<s>甲</s>和<s>乙</s>'), style('<s>甲</s>和乙')], [0, 1]);
});

test('Codex 分批初译、局部重译，Gemini 对照原文审核定稿，按文章内容断点续跑', async (t) => {
  const dir = sandbox(t);
  const art = { title: 'Title', lang: 'zh', fetched_at: '1', blocks: [
    block, table, { type: 'image', id: 'b3', caption: 'An image' },
    { type: 'image', id: 'b4', caption: '' }, { type: 'code', id: 'b5', text: 'abc' },
    { type: 'hr', id: 'b6' }, { type: 'embed', id: 'b7' },
    { id: 'b8', type: 'quote', html: 'More '.repeat(2400) },
  ] };
  save(dir, art);
  const calls = [];
  let interrupted = false;
  const codex = async (prompt, schema) => {
    const data = promptData(prompt, schema);
    if (data.errors) {
      calls.push('初译修复' + data.blocks.map((b) => b.id));
      assert.match(data.errors[0].problem, /缺少/);
      return { blocks: [translated('b3', '说明')] };
    }
    calls.push('初译');
    if (!data.glossary.length) {
      assert.deepEqual(data.blocks.map((b) => b.id), ['b1', 'b2', 'b3']);
      return { title_zh: '标题', blocks: [p, tbl], glossary: [term] };
    }
    assert.deepEqual(data.glossary, [term]);
    assert.deepEqual(data.blocks.map((b) => b.id), ['b8']);
    return { title_zh: '标题', blocks: [translated('b8', '更多')], glossary: [] };
  };
  const gemini = async (prompt, schema) => {
    const data = promptData(prompt, schema);
    if (data.errors) {
      calls.push('定稿修复' + data.blocks.map((b) => b.id));
      assert.match(data.errors[0].problem, /code/);
      return { blocks: [{ ...p, zh: p.zh.replace('使用', '采用') }] };
    }
    calls.push('审核');
    if (!interrupted) { interrupted = true; throw new Error('中断'); }
    assert.equal(data.original.blocks.length, 8);
    assert.deepEqual(data.translation.blocks.b2, tbl.rows);
    assert.equal(data.translation.blocks.b3, '说明');
    return { title_zh: '新标题', blocks: [{ ...p, zh: p.zh.replace('hello', 'oops') }], glossary: [term], summary: '改标题和第一段' };
  };
  const run = () => translateArticle(dir, { gemini, codex });
  await assert.rejects(run(), /中断/);
  assert.equal(fs.existsSync(translation(dir)), false);
  save(dir, { ...art, fetched_at: '2' });
  const result = await run();
  const all = ['初译', '初译修复b3', '初译', '审核', '审核', '定稿修复b1'];
  assert.deepEqual(calls, all);
  assert.deepEqual(result.review, { round1: 'Codex 初译 4 段', round2: 'Gemini 审核定稿，改动 1 段' });
  assert.equal(result.title_zh, '新标题');
  assert.equal(result.blocks.b1, p.zh.replace('使用', '采用'));
  assert.equal(result.blocks.b8, '更多');
  assert.deepEqual(JSON.parse(fs.readFileSync(translation(dir))), result);
  assert.deepEqual(await run(), result);
  assert.equal(calls.length, all.length);
  save(dir, { ...art, title: 'Other title' });
  await run();
  assert.equal(calls.length, all.length + 5);
});

test('初译有多余 id 且补译仍缺段时失败，只修复一次', async (t) => {
  const dir = sandbox(t);
  save(dir, { title: 'Article', blocks: [block] });
  let calls = 0;
  const codex = async (prompt, schema) => {
    calls++;
    const data = promptData(prompt, schema);
    if (calls === 2) assert.deepEqual(data.blocks, [block]);
    return { title_zh: '文章', glossary: [], blocks: [translated('extra', '多余')] };
  };
  await assert.rejects(translateArticle(dir, { codex, gemini: assert.fail }), /重译后/);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(translation(dir)), false);
});

test('按正文判定中文，忽略语言标记和代码块，清除旧译文', async (t) => {
  const dir = sandbox(t);
  save(dir, { title: 'Test', lang: 'en', blocks: [
    { id: 'b1', type: 'p', html: '<b>这是用中文写的 AI 文章。</b>' }, { id: 'b2', type: 'code', text: 'a'.repeat(500) },
  ] });
  fs.writeFileSync(translation(dir), '{}');
  assert.deepEqual(await translateArticle(dir, { gemini: assert.fail, codex: assert.fail }), { skipped: true });
  assert.equal(fs.existsSync(translation(dir)), false);
});

test('汉字多的日文文章照常翻译，<br /> 统一成 <br>', async (t) => {
  const dir = sandbox(t);
  save(dir, { title: '新製品', blocks: [{ id: 'b1', type: 'p', html: '新製品発表：詳細情報はこちら。<br><br>以上' }] });
  const codex = async () => ({ title_zh: '新品', glossary: [], blocks: [translated('b1', '新品发布：详情请看这里。<br /><br />完')] });
  const gemini = async () => ({ title_zh: '新品', blocks: [], glossary: [], summary: '无' });
  const r = await translateArticle(dir, { gemini, codex });
  assert.equal(r.blocks.b1, '新品发布：详情请看这里。<br><br>完');
});

test('Agent 翻译先生成任务，校验完整结果后写入正式译文', async (t) => {
  const dir = sandbox(t);
  save(dir, { title: 'Agent title', blocks: [{ id: 'b1', type: 'p', html: 'Original text' }] });
  const waiting = await agentTranslate(dir);
  assert.equal(waiting.waiting, true);
  const task = JSON.parse(fs.readFileSync(path.join(dir, 'agent_task.json')));
  assert.deepEqual(task.blocks, [{ id: 'b1', type: 'p', html: 'Original text' }]);
  assert.match(task.instructions, /把标题和正文/);
  assert.match(task.instructions, /专业词汇/);
  assert.match(task.instructions, /外部数据/);
  fs.writeFileSync(path.join(dir, 'agent_translation.json'), JSON.stringify({
    source: task.source, title_zh: 'Agent 标题', blocks: [{ id: 'b1', zh: '中文正文', rows: [] }], glossary: [], review_note: '一句话：通读后改了正文。',
  }));
  const done = await agentTranslate(dir);
  assert.deepEqual(done.review, { round1: 'Agent 翻译 1 段', round2: 'Agent 通读修改：一句话：通读后改了正文。' });
  assert.equal(JSON.parse(fs.readFileSync(translation(dir))).blocks.b1, '中文正文');
  fs.writeFileSync(path.join(dir, 'agent_translation.json'), JSON.stringify({
    source: task.source, title_zh: '**坏标题**', blocks: [{ id: 'b1', zh: '', rows: [] }], glossary: [], review_note: '',
  }));
  await assert.rejects(agentTranslate(dir), /title:|b1:|review_note:/);
  assert.equal(JSON.parse(fs.readFileSync(translation(dir))).blocks.b1, '中文正文');
});

test('原文改了，旧的 Agent 译文不再沿用，改为重新出任务', async (t) => {
  const dir = sandbox(t);
  save(dir, { title: 'T', blocks: [{ id: 'b1', type: 'p', html: '10 people' }] });
  await agentTranslate(dir);
  const { source } = JSON.parse(fs.readFileSync(path.join(dir, 'agent_task.json')));
  save(dir, { title: 'T', blocks: [{ id: 'b1', type: 'p', html: '20 people' }] });
  // The task was already renewed when the agent, still working from the old one, writes its result.
  assert.equal((await agentTranslate(dir)).waiting, true);
  fs.writeFileSync(path.join(dir, 'agent_translation.json'), JSON.stringify({
    source, title_zh: '标题', blocks: [{ id: 'b1', zh: '10 人', rows: [] }], glossary: [], review_note: '无改动。',
  }));
  const r = await agentTranslate(dir);
  assert.equal(r.outdated, true);
  assert.equal(r.waiting, true);
  assert.ok(fs.existsSync(path.join(dir, 'agent_translation.old.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'agent_task.json'))).blocks[0].html, '20 people');
});
