#!/usr/bin/env node
// Usage:
//   node fetch.js list <handle>                      -> JSON array of the author's X Articles (stdout)
//   node fetch.js article <handle> <tweet_id> <dir>  -> writes <dir>/article.json, raw.json, images/
//   node fetch.js article --from-raw <raw.json> <dir>   (offline re-parse of a saved X capture)
// For a Substack newsletter pass its domain as <handle>; <tweet_id> is then the `tweet_id` from its list.
require('./env').loadEnv();
const fs = require('fs');
const path = require('path');
const X = require('./xlib');
const substack = require('./substack');
const { unmark } = require('./markdown');
const { paths } = require('./paths');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listNewsletter(host) {
  const { browser, context } = await X.openBrowser({ needLogin: false });
  try { process.stdout.write(JSON.stringify(await substack.list(context, host), null, 2) + '\n'); }
  finally { await browser.close(); }
}

async function list(handle) {
  const { browser, context } = await X.openBrowser();
  try {
    const page = await context.newPage();
    const cap = X.captureGraphql(page);
    await page.goto(`https://x.com/${handle}/articles`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(6000);
    await X.assertLoggedIn(page);
    let idle = 0, lastCount = -1, lastHeight = 0;
    for (let round = 0; round < 80 && idle < 4; round++) {
      await page.mouse.wheel(0, 3000);
      await sleep(2000);
      const count = X.findArticleTweets(cap.map((c) => c.json)).length;
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      if (count === lastCount && height === lastHeight) idle++; else idle = 0;
      lastCount = count; lastHeight = height;
    }
    const want = handle.toLowerCase();
    const items = X.findArticleTweets(cap.map((c) => c.json)).map(X.summarise)
      .filter((a) => !a.handle || a.handle.toLowerCase() === want)
      .map((a) => ({ ...a, handle: a.handle || handle, url: `https://x.com/${a.handle || handle}/article/${a.tweet_id}` }))
      .sort((a, b) => String(a.published_at).localeCompare(String(b.published_at)));
    const ops = [...new Set(cap.map((c) => `${c.op}:${c.status}`))];
    if (!items.length) {
      const dbgDir = process.env.XAM_DEBUG_DIR || paths().work;
      fs.mkdirSync(dbgDir, { recursive: true });
      const dbg = path.join(dbgDir, `debug-list-${handle}.json`);
      fs.writeFileSync(dbg, JSON.stringify(cap));
      await page.screenshot({ path: dbg.replace(/\.json$/, '.png') }).catch(() => {});
      console.error(`WARN: 未找到任何 Article。GraphQL 调用: ${ops.join(', ') || '无'}；页面: ${page.url()}；调试文件: ${dbg}`);
    }
    process.stdout.write(JSON.stringify(items, null, 2) + '\n');
  } finally { await browser.close(); }
}

async function article(args) {
  let raw, handle, tweetId, dir;
  const fromRaw = args[0] === '--from-raw';
  if (fromRaw) { raw = JSON.parse(fs.readFileSync(args[1], 'utf8')); dir = args[2]; }
  else { [handle, tweetId, dir] = args; }
  if (!dir) X.die('缺少输出目录参数');
  fs.mkdirSync(dir, { recursive: true });

  const newsletter = !fromRaw && handle.includes('.');
  const { browser, context } = await X.openBrowser({ needLogin: !fromRaw && !newsletter });
  try {
    let found, art;
    if (newsletter) {
      raw = await substack.post(context, handle, tweetId);
      fs.writeFileSync(path.join(dir, 'raw.json'), JSON.stringify(raw));
      art = await substack.parse(context, handle, raw);
    } else if (!fromRaw) {
      const page = await context.newPage();
      const cap = X.captureGraphql(page);
      const pick = () => X.findArticleTweets(cap.map((c) => c.json)).find((a) => a.article.content_state && String(a.tweet.rest_id) === String(tweetId))
        || X.findArticleTweets(cap.map((c) => c.json)).find((a) => a.article.content_state);
      for (const url of [`https://x.com/${handle}/article/${tweetId}`, `https://x.com/${handle}/status/${tweetId}`]) {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
        for (let i = 0; i < 15 && !pick(); i++) await sleep(1500);
        await X.assertLoggedIn(page);
        if (pick()) break;
      }
      found = pick();
      raw = cap;
      fs.writeFileSync(path.join(dir, 'raw.json'), JSON.stringify(cap));
      if (!found) {
        await page.screenshot({ path: path.join(dir, 'debug.png'), fullPage: true }).catch(() => {});
        X.die(`没有在 GraphQL 响应里拿到文章正文（content_state）。已保存 ${dir}/raw.json 和 debug.png 供排查。调用: ${[...new Set(cap.map((c) => c.op + ':' + c.status))].join(', ')}`, 5);
      }
    } else {
      found = X.findArticleTweets((Array.isArray(raw) ? raw : [raw]).map((c) => c.json || c)).find((a) => a.article.content_state);
      if (!found) X.die('raw 文件里没有 content_state', 5);
    }

    if (!newsletter) {
      art = X.normalise(found);
      art.handle = art.handle || handle || '';
      art.url = `https://x.com/${art.handle}/article/${art.tweet_id}`;
    }
    art.blocks = unmark(art.blocks);
    const dl = await X.downloadImages(context, art, dir);
    art.image_count = dl.total;
    art.fetched_at = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'article.json'), JSON.stringify(art, null, 2));
    const textBlocks = art.blocks.filter((b) => b.html || b.type === 'code').length;
    console.log(JSON.stringify({ dir, title: art.title, text_blocks: textBlocks, images: dl.total, image_failures: dl.failed, warnings: art.warnings }, null, 2));
    if (dl.failed || art.warnings.length) { console.error('ERROR: 文章不完整（见 warnings），不要据此生成 PDF。'); process.exitCode = 2; }
  } finally { await browser.close(); }
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'list' && rest[0]) return rest[0].includes('.') ? listNewsletter(rest[0]) : list(rest[0].replace(/^@/, ''));
  if (cmd === 'article') return article(rest.map((a) => a.replace(/^@/, '')));
  X.die('用法: fetch.js list <handle> | fetch.js article <handle> <tweet_id> <dir>');
})().catch((e) => X.die(e.stack || e.message));
