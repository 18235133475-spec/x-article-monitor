#!/usr/bin/env node
// Usage: node check_pdf.js <file.pdf>
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { withoutSecrets } = require('./env');
const { paths } = require('./paths');
const models = require('./models');
const { object, array, string, dataPrompt } = models;

const render = `
import json, os, sys
import pymupdf

doc = pymupdf.open(sys.argv[1])
if not len(doc):
    raise ValueError("PDF 没有页面")

# up to 12 pages out of each stretch of 60
def choose(first, end):
    n = end - first
    if n <= 12:
        return list(range(first, end))
    pictures = [i for i in range(first + 1, end - 1) if doc[i].get_image_info()]
    if len(pictures) > 10:
        pictures = [pictures[round(i * (len(pictures) - 1) / 9)] for i in range(10)]
    others = [i for i in range(first + 1, end - 1) if i not in pictures]
    slots = 10 - len(pictures)
    sample = [others[round(i * (len(others) + 1) / (slots + 1)) - 1] for i in range(1, slots + 1)]
    return sorted([first, *pictures, *sample, end - 1])

groups = [choose(i, min(i + 60, len(doc))) for i in range(0, len(doc), 60)]
for i in sum(groups, []):
    doc[i].get_pixmap(dpi=70).save(os.path.join(sys.argv[2], str(i + 1) + ".png"))
print(json.dumps([[i + 1 for i in g] for g in groups]))
`;
const schema = object({ problems: array(object({ page: { type: 'integer' }, problem: string })) });
const layoutInstructions = '逐张检查 PDF 版面。附图与所列页码顺序一致，page 填原 PDF 页码。只报排版造成的问题：正文乱码、方块字、图片不显示、文字或图片被页面裁切、不同段落或图片互相重叠，问题用中文描述。文章插图是作者的原图，图里面的文字、线条、截图怎么排布都不算问题，不要报。段落排到页末、剩下的行接到下一页是正常分页，不算裁切；只有一行字本身被切掉一部分才报。没有这些问题就返回空数组。';

async function renderPages(pdf, dir) {
  try {
    const { stdout } = await promisify(execFile)(paths().python, ['-c', render, path.resolve(pdf), dir], { env: withoutSecrets() });
    return JSON.parse(stdout);
  } catch (_) { throw new Error('无法渲染 PDF，请检查文件和运行 node scripts/setup.js。'); }
}

async function checkPdf(pdf, { codex = models.codex } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xam-pdf-'));
  try {
    const groups = await renderPages(pdf, dir);
    const problems = [];
    const look = async (pages) => {
      const images = pages.map((page) => path.join(dir, page + '.png'));
      const prompt = dataPrompt(layoutInstructions, { pages });
      const result = await codex(prompt, schema, { images });
      if (!Array.isArray(result?.problems) || result.problems.some((p) => !pages.includes(p.page) || !p.problem)) throw new Error('PDF 版面检查结果无效。');
      problems.push(...result.problems);
    };
    await Promise.all([0, 1, 2, 3].map(async () => { while (groups.length) await look(groups.shift()); }));
    return { problems: problems.sort((a, b) => a.page - b.page) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function agentCheckPdf(pdf) {
  const target = path.resolve(pdf).replace(/\.pdf$/i, '') + '.check';
  // Render elsewhere and copy in under names of our own, so nothing else in the folder is ever removed or replaced.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xam-check-'));
  try {
    const groups = await renderPages(pdf, dir);
    fs.mkdirSync(target, { recursive: true });
    const pages = groups.flat().map((page) => {
      const image = path.join(target, `xam-page-${page}.png`);
      fs.copyFileSync(path.join(dir, `${page}.png`), image);
      return { page, image };
    });
    return { pages, instructions: layoutInstructions };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { checkPdf, agentCheckPdf };
if (require.main === module) {
  if (!process.argv[2]) { console.error('用法: node scripts/check_pdf.js <PDF 文件>'); process.exit(1); }
  require('./env').loadEnv();
  const run = (process.env.XAM_ENGINE || 'agent') === 'agent' ? agentCheckPdf : checkPdf;
  run(process.argv[2]).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    if (run === agentCheckPdf) process.exitCode = 10;
  })
    .catch((e) => { console.error(e.message); process.exitCode = 1; });
}
