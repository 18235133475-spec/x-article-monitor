#!/usr/bin/env node
// Usage: node build_pdf.js --out <file.pdf> [--title "合集标题"] <articleDir> [<articleDir> ...]
// Each dir holds article.json (+ images/) and, for non-Chinese articles, translation.json:
//   { "title_zh": "...", "blocks": { "b002": "<中文 HTML>", ... },
//     "glossary": [ { "term": "...", "zh": "...", "note": "..." } ],
//     "review": { "round1": "第一轮核对结论", "round2": "第二轮审查结论" } }
// Writes one Chinese PDF with all the given articles, each followed by its glossary. Prints { pdf }.
// The build refuses to produce a PDF if any image or any translation is missing.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const os = require('os');
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const { leftover } = require('./markdown');
const { paths } = require('./paths');

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const TRANSLATABLE = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'quote']);
const errors = [];

function loadArticle(dir) {
  const art = JSON.parse(fs.readFileSync(path.join(dir, 'article.json'), 'utf8'));
  const tp = path.join(dir, 'translation.json');
  const tr = fs.existsSync(tp) ? JSON.parse(fs.readFileSync(tp, 'utf8')) : null;
  const tag = `[${art.title || dir}]`;
  for (const w of art.warnings || []) errors.push(`${tag} 抓取警告未处理: ${w}`);
  for (const b of art.blocks) {
    if (b.type === 'image') {
      const f = b.src && path.join(dir, b.src);
      if (!f || !fs.existsSync(f) || fs.statSync(f).size < 200) errors.push(`${tag} 图片缺失: ${b.id} ${b.orig_url || ''}`);
    }
  }
  if (tr) {
    if (!tr.title_zh) errors.push(`${tag} translation.json 缺少 title_zh`);
    for (const b of art.blocks) {
      if (TRANSLATABLE.has(b.type) && !(tr.blocks && String(tr.blocks[b.id] || '').trim())) errors.push(`${tag} 缺少译文: ${b.id} "${(b.text || '').slice(0, 40)}"`);
      if (b.type === 'image' && b.caption && !(tr.blocks && tr.blocks[b.id])) errors.push(`${tag} 缺少图片说明译文: ${b.id}`);
      if (b.type === 'table') {
        const t = tr.blocks && tr.blocks[b.id];
        const ok = Array.isArray(t) && t.length === b.rows.length && t.every((r, i) => Array.isArray(r) && r.length === b.rows[i].length && r.every((c, j) => String(c || '').trim() || !String(b.rows[i][j] || '').trim()));
        if (!ok) errors.push(`${tag} 表格译文缺失或行列数与原表不一致: ${b.id}（应为 ${b.rows.length} 行 × ${b.rows[0].length} 列的二维数组）`);
      }
    }
    for (const k of Object.keys(tr.blocks || {})) if (!art.blocks.find((b) => b.id === k)) errors.push(`${tag} 译文引用了不存在的段落: ${k}`);
    if (!tr.review || !String(tr.review.round1 || '').trim() || !String(tr.review.round2 || '').trim()) errors.push(`${tag} 翻译尚未完成两轮核对（review.round1 / review.round2 为空）`);
    if (!Array.isArray(tr.glossary)) errors.push(`${tag} translation.json 缺少 glossary 数组（没有术语时写 []）`);
  }
  const shown = [['标题', art.title], ...art.blocks.filter((b) => TRANSLATABLE.has(b.type)).map((b) => [b.id, b.html]),
    ...art.blocks.filter((b) => b.type === 'table').flatMap((b) => b.rows.flat().map((c) => [b.id, c]))];
  if (tr) {
    shown.push(['中文标题', tr.title_zh], ...Object.entries(tr.blocks || {}).flatMap(([id, t]) => [t].flat(2).map((c) => [id + ' 译文', c])),
      ...(tr.glossary || []).flatMap((g) => [g.term, g.zh, g.note].map((c) => ['术语表', c])));
  }
  for (const [where, html] of shown) if (leftover(html)) errors.push(`${tag} ${where} 残留 Markdown 符号: ${leftover(html)}`);
  return { dir, art, tr };
}

// Renders the translation, or a Chinese original as it is.
function renderArticle({ art, tr: zh }, idx) {
  const text = (b, own) => (zh ? zh.blocks[b.id] : own);
  const date = art.published_at ? art.published_at.slice(0, 10) : '';
  let h = `<section class="article" id="a${idx}">`;
  h += `<h1 class="title">${esc(zh ? zh.title_zh : art.title)}</h1>`;
  if (zh) h += `<div class="title-src">${esc(art.title)}</div>`;
  h += `<div class="meta">${esc(art.author_name || '')} ${art.handle.includes('.') ? '' : '@'}${esc(art.handle)}${date ? ' · ' + date : ''} · <a href="${esc(art.url)}">${esc(art.url)}</a></div>`;
  h += `<div class="notice">仅供个人学习阅读，版权归原作者所有，请勿转发或公开发布。原文：<a href="${esc(art.url)}">${esc(art.url)}</a></div>`;
  let ol = 0;
  for (const b of art.blocks) {
    if (b.type !== 'ol') ol = 0;
    const own = b.html || esc(b.text || '');
    const block = (cls, prefix = '') => `<div class="blk ${cls}">${prefix}${text(b, own)}</div>`;
    switch (b.type) {
      case 'image':
        h += `<figure${b.role === 'cover' ? ' class="cover"' : ''}><img data-id="${b.id}" src="${pathToFileURL(b.print).href}">`;
        if (b.is_video_poster) h += `<figcaption>▶ 视频封面${b.video_url ? `：<a href="${esc(b.video_url)}">原视频链接</a>` : '（视频见原文）'}</figcaption>`;
        if (b.caption) h += `<figcaption>${text(b, esc(b.caption))}</figcaption>`;
        h += `</figure>`;
        break;
      case 'h1': case 'h2': case 'h3': case 'quote': h += block(b.type); break;
      case 'ul': h += block(b.sub ? 'li sub' : 'li', '<span class="mk">•</span>'); break;
      case 'ol': ol = b.num || ol + 1; h += block('li', `<span class="mk">${ol}.</span>`); break;
      case 'code': h += `<pre>${b.lang ? `<span class="lang">${esc(b.lang)}</span>` : ''}${esc(b.text)}</pre>`; break;
      case 'table':
        h += `<table class="tbl">${text(b, b.rows).map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join('')}</tr>`).join('')}</table>`;
        break;
      case 'hr': h += '<hr>'; break;
      case 'embed': h += `<div class="embed">↗ <a href="${esc(b.url)}">${esc(b.text || b.url)}</a></div>`; break;
      default: h += block('p');
    }
  }
  if (zh && zh.glossary.length) {
    h += `<div class="glossary"><h3>术语注释</h3><table><tr><th>术语</th><th>译法</th><th>说明</th></tr>`;
    for (const g of zh.glossary) h += `<tr><td>${esc(g.term)}</td><td>${esc(g.zh)}</td><td>${esc(g.note)}</td></tr>`;
    h += `</table></div>`;
  }
  return h + '</section>';
}

const CSS = `
@page { size: A4; margin: 18mm 16mm 18mm 16mm; }
* { box-sizing: border-box; }
body { font-family: Inter,"Liberation Sans","DejaVu Sans","Noto Sans CJK SC","Source Han Sans SC","WenQuanYi Zen Hei","PingFang SC","Microsoft YaHei",Helvetica,Arial,sans-serif; font-size: 11pt; line-height: 1.65; color: #1c1c1c; }
a { color: #1a5fb4; text-decoration: none; word-break: break-all; }
.cover-page { page-break-after: always; padding-top: 60mm; }
.cover-page h1 { font-size: 26pt; margin: 0 0 6mm; }
.cover-page .sub { color: #666; margin-bottom: 12mm; }
.toc div { padding: 2mm 0; border-bottom: 1px solid #e5e5e5; display: flex; gap: 4mm; }
.toc .d { color: #888; white-space: nowrap; font-size: 9.5pt; padding-top: .5mm; }
.toc .z { color: #555; font-size: 9.5pt; }
.article { page-break-before: always; } .article:first-of-type { page-break-before: auto; }
.cover-page + .article { page-break-before: auto; }
h1.title { font-size: 20pt; line-height: 1.3; margin: 0 0 2mm; }
.title-src { font-size: 11pt; color: #666; margin-bottom: 3mm; }
.meta { color: #777; font-size: 9pt; margin-bottom: 6mm; padding-bottom: 3mm; border-bottom: 1px solid #ddd; }
.notice { font-size: 8.5pt; color: #8a5a00; background: #fff8e6; border: 1px solid #f0d9a8; padding: 1.5mm 3mm; margin: -3mm 0 6mm; }
.blk { margin: 0 0 3.5mm; orphans: 2; widows: 2; }
.blk.h1 { font-size: 16pt; font-weight: bold; margin-top: 6mm; } .blk.h2 { font-size: 14pt; font-weight: bold; margin-top: 5mm; } .blk.h3 { font-size: 12pt; font-weight: bold; margin-top: 4mm; }
.blk.h1, .blk.h2, .blk.h3 { break-after: avoid; break-inside: avoid; line-height: 1.4; }
.blk.li { padding-left: 6mm; position: relative; margin-bottom: 2mm; } .blk.li.sub { margin-left: 6mm; } .blk.li .mk { position: absolute; left: 0; width: 5mm; text-align: right; }
.blk.quote { border-left: 3px solid #bbb; padding-left: 3mm; color: #444; }
figure { margin: 5mm 0; text-align: center; break-inside: avoid; }
figure img { max-width: 100%; max-height: 225mm; }
figcaption { font-size: 9pt; color: #666; margin-top: 1.5mm; }
pre { background: #f5f5f5; border: 1px solid #e2e2e2; padding: 3mm; font-size: 8.5pt; line-height: 1.45; white-space: pre-wrap; word-break: break-all; font-family: "DejaVu Sans Mono",Menlo,Consolas,"WenQuanYi Zen Hei",monospace; }
.lang { display: block; color: #888; font-size: 7.5pt; margin-bottom: 1.5mm; }
table.tbl { width: 100%; border-collapse: collapse; font-size: 9.5pt; margin: 2mm 0 4mm; } table.tbl tr { break-inside: avoid; }
table.tbl th, table.tbl td { border: 1px solid #cfcfcf; padding: 1.5mm 2mm; text-align: left; vertical-align: top; }
table.tbl th { background: #f2f2f2; }
code { background: #f0f0f0; padding: 0 1mm; font-size: 9.5pt; }
hr { border: 0; border-top: 1px solid #ccc; margin: 6mm 20mm; }
.embed { border: 1px solid #ddd; border-radius: 2mm; padding: 2mm 3mm; margin: 4mm 0; font-size: 9.5pt; color: #555; }
.glossary { margin-top: 8mm; border-top: 2px solid #0b5a4a; padding-top: 2mm; }
.glossary h3 { margin: 0 0 2mm; color: #0b5a4a; break-after: avoid; } .glossary tr { break-inside: avoid; }
.glossary table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
.glossary th, .glossary td { border: 1px solid #d5d5d5; padding: 1.5mm 2mm; text-align: left; vertical-align: top; }
.glossary th { background: #eef5f2; } .glossary td:nth-child(1) { width: 24%; font-weight: bold; } .glossary td:nth-child(2) { width: 20%; }
`;

// Re-encode the pictures for print so that a whole collection fits in one mail: the first size and quality
// that keeps them within 20 MB in total. A picture that is already small and lighter stays as it is.
const SHRINK = `
import io, json, os, sys
from concurrent.futures import ThreadPoolExecutor
from PIL import Image, ImageOps

files, out = json.load(sys.stdin), sys.argv[1]
def encode(job):
    file, width, quality = job
    im = ImageOps.exif_transpose(Image.open(file))  # phone photos carry their rotation as a tag, which is lost below
    fits = im.width <= width
    im = im.convert("RGBA")
    page = Image.new("RGB", im.size, "white")
    page.paste(im, mask=im.getchannel("A"))
    page.thumbnail((width, int(width * 1.4)), Image.LANCZOS)
    buf = io.BytesIO()
    page.save(buf, "JPEG", quality=quality, optimize=True)
    return None if fits and os.path.getsize(file) <= buf.tell() else buf.getvalue()
for width, quality in ((1400, 78), (1200, 72), (1100, 70), (1000, 65), (900, 60)):
    with ThreadPoolExecutor(4) as pool:
        data = list(pool.map(encode, [(f, width, quality) for f in files]))
    if sum(len(d) if d else os.path.getsize(f) for d, f in zip(data, files)) <= 20 * 1048576:
        break
result = []
for i, (d, f) in enumerate(zip(data, files)):
    if d:
        f = os.path.join(out, str(i) + ".jpg")
        with open(f, "wb") as fh:
            fh.write(d)
    result.append(f)
print(json.dumps(result))
`;

function shrinkImages(arts, tmp) {
  const images = arts.flatMap(({ dir, art }) => art.blocks.filter((b) => b.type === 'image').map((b) => ({ b, file: path.resolve(dir, b.src) })));
  if (!images.length) return;
  const done = JSON.parse(execFileSync(paths().python, ['-c', SHRINK, tmp], { input: JSON.stringify(images.map((x) => x.file)), encoding: 'utf8', maxBuffer: 1 << 26 }));
  images.forEach(({ b }, i) => { b.print = done[i]; });
}

// Chromium repeats fonts and leaves its objects uncompressed; this alone saves several MB on a collection.
const COMPACT = `
import os, sys, pymupdf
path = sys.argv[1]
doc = pymupdf.open(path)
doc.ez_save(path + ".tmp", garbage=4)
doc.close()
os.replace(path + ".tmp", path)
`;

(async () => {
  const argv = process.argv.slice(2);
  let out, title; const dirs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = argv[++i]; else if (argv[i] === '--title') title = argv[++i]; else dirs.push(argv[i]);
  }
  if (!out || !dirs.length) { console.error('用法: build_pdf.js --out <file.pdf> [--title T] <articleDir>...'); process.exit(1); }
  const arts = dirs.map(loadArticle);
  if (errors.length) { console.error('ERROR: 内容不完整，未生成 PDF：\n - ' + errors.join('\n - ')); process.exit(2); }

  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xam-print-'));
  let browser;
  try {
    shrinkImages(arts, tmp);
    browser = await chromium.launch();
    const page = await browser.newPage();
    let body = '';
    if (arts.length > 1) {
      body += `<div class="cover-page"><h1>${esc(title || arts[0].art.author_name)}</h1><div class="sub">共 ${arts.length} 篇 · 整理于 ${new Date().toISOString().slice(0, 10)}</div><div class="toc">`;
      arts.forEach(({ art, tr }, i) => { body += `<div><span class="d">${(art.published_at || '').slice(0, 10)}</span><span><a href="#a${i}">${esc(tr ? tr.title_zh : art.title)}</a></span></div>`; });
      body += '</div></div>';
    }
    arts.forEach((a, i) => { body += renderArticle(a, i); });
    const htmlPath = path.resolve(out.replace(/\.pdf$/i, '') + '.html');
    fs.writeFileSync(htmlPath, `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${CSS}</style></head><body>${body}</body></html>`);
    await page.goto(pathToFileURL(htmlPath).href, { waitUntil: 'load' });
    const imgs = await page.evaluate(async () => {
      const all = [...document.images];
      await Promise.all(all.map((im) => (im.decode ? im.decode().catch(() => {}) : null)));
      return all.map((im) => ({ id: im.dataset.id, ok: im.complete && im.naturalWidth > 0 }));
    });
    const expected = arts.reduce((n, a) => n + a.art.blocks.filter((b) => b.type === 'image').length, 0);
    const broken = imgs.filter((i) => !i.ok);
    if (broken.length || imgs.length !== expected) {
      console.error(`ERROR: 图片校验失败（应有 ${expected} 张，页面中 ${imgs.length} 张，无法显示 ${broken.length} 张: ${broken.map((b) => b.id).join(',')}）。未生成 PDF。`);
      process.exitCode = 2;
      return;
    }
    await page.pdf({
      path: out, format: 'A4', printBackground: true, displayHeaderFooter: true, outline: true, tagged: true,
      headerTemplate: '<span></span>',
      footerTemplate: '<div style="font-size:8px;color:#999;width:100%;text-align:center;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
    });
    execFileSync(paths().python, ['-c', COMPACT, path.resolve(out)], { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log(JSON.stringify({ pdf: out, articles: arts.length, mb: +(fs.statSync(out).size / 1048576).toFixed(1) }));
  } finally {
    await browser?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error('ERROR: ' + (e.stack || e.message)); process.exit(1); });
