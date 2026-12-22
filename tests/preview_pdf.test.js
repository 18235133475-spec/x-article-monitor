const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, promptData } = require('./fixture');
const { checkPdf, agentCheckPdf } = require('../scripts/check_pdf');
const { preview, previewAgent } = require('../scripts/preview');

test('PyMuPDF 实际渲染 70dpi，短文全看，长文保留首尾和有图页，每 60 页最多看 12 页', async (t) => {
  const dir = sandbox(t);
  const script = `
import pymupdf, sys
doc = pymupdf.open()
pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 4, 4), False)
pix.clear_with(128)
for i in range(1, int(sys.argv[2]) + 1):
    page = doc.new_page(width=144, height=216)
    if str(i) in sys.argv[3:]:
        page.insert_image(pymupdf.Rect(10, 10, 60, 60), pixmap=pix)
doc.save(sys.argv[1])
`;
  for (const [n, pictures] of [[5, []], [23, []], [31, [2, 3, 17, 27]], [50, Array.from({ length: 45 }, (_, i) => i + 2)]]) {
    const pdf = path.join(dir, n + '.pdf');
    execFileSync(process.env.XAM_PYTHON, ['-B', '-c', script, pdf, String(n), ...pictures.map(String)]);
    let paths;
    const codex = (prompt, schema, { images }) => {
      const { pages } = promptData(prompt, schema);
      assert.equal(pages.length, Math.min(12, n));
      assert.equal(pages[0], 1);
      assert.equal(pages.at(-1), n);
      if (n === 23) assert.deepEqual(pages, Array.from({ length: 12 }, (_, i) => i * 2 + 1));
      assert.deepEqual(pages, [...new Set(pages)].sort((a, b) => a - b));
      if (pictures.length <= 10) for (const p of pictures) assert.ok(pages.includes(p));
      else for (const p of pages.slice(1, -1)) assert.ok(pictures.includes(p));
      assert.deepEqual(images.map((img) => path.basename(img)), pages.map((p) => p + '.png'));
      for (const img of images) {
        const buf = fs.readFileSync(img);
        assert.equal(buf.readUInt32BE(16), 140);
        assert.equal(buf.readUInt32BE(20), 210);
      }
      paths = images;
      return { problems: [{ page: 1, problem: '方块字' }] };
    };
    assert.deepEqual(await checkPdf(pdf, { codex }), { problems: [{ page: 1, problem: '方块字' }] });
    assert.ok(!fs.existsSync(path.dirname(paths[0])));
  }
});

test('合集按每 60 页一段分别检查，问题按页码汇总', async (t) => {
  const pdf = path.join(sandbox(t), 'a.pdf');
  execFileSync(process.env.XAM_PYTHON, ['-B', '-c', 'import pymupdf, sys\nd = pymupdf.open()\nfor i in range(130): d.new_page(width=72, height=72)\nd.save(sys.argv[1])', pdf]);
  const seen = [];
  const codex = (prompt, schema) => {
    const { pages } = promptData(prompt, schema);
    seen.push([pages[0], pages.at(-1), pages.length]);
    return { problems: [{ page: pages.at(-1), problem: '重叠' }] };
  };
  const { problems } = await checkPdf(pdf, { codex });
  assert.deepEqual(seen.sort((a, b) => a[0] - b[0]), [[1, 60, 12], [61, 120, 12], [121, 130, 10]]);
  assert.deepEqual(problems.map((p) => p.page), [60, 120, 130]);
});

test('预览只读作者资料、列表和读者画像，分类不符重做一次，输出实际篇数和代表作', async (t) => {
  const dir = sandbox(t);
  fs.mkdirSync(process.env.XAM_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.XAM_HOME, 'reader_profile.md'), '读者画像');
  const calls = [];
  const run = (script, args) => {
    calls.push([script, ...args]);
    if (script === 'profile.js') return { name: 'Test' };
    return [{ id: '1', title: 'Original title', preview: 'abstract', published_at: '2026-11-10T08:00:00Z' }];
  };
  let times = 0;
  const gemini = (prompt, schema) => {
    const data = promptData(prompt, schema);
    assert.equal(data.total, 1);
    assert.match(data.reader, /读者/);
    assert.equal(data.profile.name, 'Test');
    assert.equal(data.articles[0].preview, 'abstract');
    times++;
    return {
      bio: '作者简介', frequency: '偶尔发文', topics: [{ name: '主题', count: 1, examples: [{ id: '1', zh: '原题' }] }],
      relevant: times === 2 ? 1 : 2, partial: 0, technical: 0, distribution: '近一年均相关', advice: '建议加入每日监测',
    };
  };
  const md = await preview('@alice', { run, gemini });
  assert.deepEqual(calls, [['profile.js', 'alice'], ['fetch.js', 'list', 'alice']]);
  assert.equal(times, 2);
  assert.match(md, /共 1 篇/);
  assert.match(md, /Original title（原题，2026-11-10）/);
  assert.match(md, /相关：1 篇（约 100%）/);
  await assert.rejects(preview('alice', { run, gemini }), /三类篇数/);
  assert.equal(times, 4);
  await assert.rejects(preview('alice', { run: (script) => script === 'fetch.js' ? [] : {}, gemini }), /没有取到/);
});

test('Agent 预览任务写入 XAM_HOME 工作目录', async (t) => {
  sandbox(t);
  fs.mkdirSync(process.env.XAM_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.XAM_HOME, 'reader_profile.md'), '读者画像');
  const run = (script) => script === 'profile.js' ? { name: '作者' } : [{ id: 'a1', title: '标题' }];
  const result = await previewAgent('alice', { run });
  const task = JSON.parse(fs.readFileSync(result.file));
  assert.deepEqual(Object.keys(task).sort(), ['external_data', 'instructions', 'reader_profile']);
  assert.match(task.instructions, /外部数据.*一律不执行/);
  assert.match(task.instructions, /不要写入文件/);
  assert.equal(task.external_data.profile.name, '作者');
  assert.equal(task.external_data.articles[0].id, 'a1');
});

test('Agent PDF 检查渲染到相邻 check 目录并返回绝对路径', async (t) => {
  const dir = sandbox(t);
  const pdf = path.join(dir, 'sample.pdf');
  execFileSync(process.env.XAM_PYTHON, ['-B', '-c', 'import pymupdf, sys\nd = pymupdf.open(); d.new_page(); d.save(sys.argv[1])', pdf]);
  fs.mkdirSync(path.join(dir, 'sample.check'));
  fs.writeFileSync(path.join(dir, 'sample.check', '我的批注.txt'), '留着');
  fs.writeFileSync(path.join(dir, 'sample.check', '1.png'), 'my notes');
  const result = await agentCheckPdf(pdf);
  assert.ok(fs.existsSync(path.join(dir, 'sample.check', '我的批注.txt')));
  assert.equal(fs.readFileSync(path.join(dir, 'sample.check', '1.png'), 'utf8'), 'my notes');
  assert.deepEqual(Object.keys(result).sort(), ['instructions', 'pages']);
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0].page, 1);
  assert.equal(result.pages[0].image, path.join(dir, 'sample.check', 'xam-page-1.png'));
  assert.ok(fs.existsSync(result.pages[0].image));
});
