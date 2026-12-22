// Shared helpers: browser session with X cookies, GraphQL capture, article normalisation.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function die(msg, code = 1) { console.error('ERROR: ' + msg); process.exit(code); }

// The one way to start the browser, so the login window reaches X the same way fetching does.
function launch(options = {}) {
  return chromium.launch({ proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined, ...options });
}

async function openBrowser({ needLogin = true } = {}) {
  const auth = process.env.X_AUTH_TOKEN, ct0 = process.env.X_CT0;
  if (needLogin && (!auth || !ct0)) die('缺少环境变量 X_AUTH_TOKEN / X_CT0（X 登录 Cookie）。请运行 node scripts/setup.js config。', 3);
  const browser = await launch();
  const context = await browser.newContext({ userAgent: UA, locale: 'en-US', viewport: { width: 1280, height: 1600 } });
  if (auth && ct0) {
    const base = { domain: '.x.com', path: '/', secure: true, sameSite: 'None' };
    await context.addCookies([
      { ...base, name: 'auth_token', value: auth, httpOnly: true },
      { ...base, name: 'ct0', value: ct0, httpOnly: false },
    ]);
  }
  return { browser, context };
}

// Collect every GraphQL JSON response the page receives.
function captureGraphql(page) {
  const captured = [];
  page.on('response', async (res) => {
    const url = res.url();
    if (!/\/graphql\//.test(url)) return;
    try {
      const json = await res.json();
      captured.push({ op: (url.match(/\/graphql\/[^/]+\/([^?]+)/) || [])[1] || '', status: res.status(), json });
    } catch (_) { /* non-JSON or aborted */ }
  });
  return captured;
}

async function assertLoggedIn(page) {
  const url = page.url();
  if (/\/i\/flow\/login|\/login(\?|$)/.test(url)) die('X 登录 Cookie 已失效（被重定向到登录页）。请更新 X_AUTH_TOKEN / X_CT0。', 4);
}

function walk(node, cb, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  cb(node);
  for (const v of Array.isArray(node) ? node : Object.values(node)) walk(v, cb, seen);
}

function screenNameOf(tweet) {
  const u = tweet && tweet.core && tweet.core.user_results && tweet.core.user_results.result;
  if (!u) return {};
  return {
    handle: (u.core && u.core.screen_name) || (u.legacy && u.legacy.screen_name) || '',
    name: (u.core && u.core.name) || (u.legacy && u.legacy.name) || '',
  };
}

// Find every tweet object that carries an X Article.
function findArticleTweets(jsons) {
  const out = new Map();
  for (const j of jsons) {
    walk(j, (o) => {
      const art = o.article && o.article.article_results && o.article.article_results.result;
      if (!art || !o.rest_id) return;
      const key = art.rest_id || o.rest_id;
      const prev = out.get(key);
      // prefer the copy that has the full body
      if (!prev || (art.content_state && !prev.article.content_state)) out.set(key, { tweet: o, article: art });
    });
  }
  return [...out.values()];
}

function summarise({ tweet, article }) {
  const who = screenNameOf(tweet);
  const secs = article.metadata && article.metadata.first_published_at_secs;
  const created = tweet.legacy && tweet.legacy.created_at;
  const date = secs ? new Date(secs * 1000) : created ? new Date(created) : null;
  return {
    id: String(article.rest_id || tweet.rest_id),
    tweet_id: String(tweet.rest_id),
    handle: who.handle || '',
    author_name: who.name || '',
    title: article.title || '',
    preview: article.preview_text || '',
    published_at: date && !isNaN(date) ? date.toISOString() : null,
    lang: (tweet.legacy && tweet.legacy.lang) || null,
  };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Draft.js inline styles + link entities -> HTML
function inlineHtml(block, entities) {
  const text = block.text || '';
  const n = text.length;
  const marks = Array.from({ length: n }, () => ({ b: false, i: false, s: false, c: false, href: null }));
  for (const r of block.inlineStyleRanges || []) {
    const st = String(r.style || '').toLowerCase();
    const k = st.includes('bold') ? 'b' : st.includes('italic') ? 'i' : st.includes('strike') ? 's' : st.includes('code') ? 'c' : null;
    if (!k) continue;
    for (let x = r.offset; x < Math.min(n, r.offset + r.length); x++) marks[x][k] = true;
  }
  for (const r of block.entityRanges || []) {
    const e = entities[r.key];
    const url = e && String(e.type).toUpperCase() === 'LINK' && e.data && (e.data.url || e.data.href);
    if (!url) continue;
    for (let x = r.offset; x < Math.min(n, r.offset + r.length); x++) marks[x].href = url;
  }
  // @mentions live in block.data.mentions (fromIndex..toIndex covers "@handle"); X renders them as profile links.
  for (const m of (block.data && block.data.mentions) || []) {
    if (!m || !m.text || text.slice(m.fromIndex, m.toIndex) !== '@' + m.text) continue;
    for (let x = m.fromIndex; x < Math.min(n, m.toIndex); x++) if (!marks[x].href) marks[x].href = `https://x.com/${m.text}`;
  }
  let html = '', i = 0;
  const sig = (m) => `${m.b}${m.i}${m.s}${m.c}${m.href}`;
  while (i < n) {
    let j = i + 1;
    while (j < n && sig(marks[j]) === sig(marks[i])) j++;
    const m = marks[i];
    let seg = esc(text.slice(i, j)).replace(/\n/g, '<br>');
    if (m.c) seg = `<code>${seg}</code>`;
    if (m.s) seg = `<s>${seg}</s>`;
    if (m.i) seg = `<i>${seg}</i>`;
    if (m.b) seg = `<b>${seg}</b>`;
    if (m.href) seg = `<a href="${esc(m.href)}">${seg}</a>`;
    html += seg;
    i = j;
  }
  return html;
}

const TYPE_MAP = {
  'unstyled': 'p', 'paragraph': 'p', 'header-one': 'h1', 'header-two': 'h2', 'header-three': 'h3',
  'unordered-list-item': 'ul', 'ordered-list-item': 'ol', 'blockquote': 'quote', 'code-block': 'code',
};

// Inline markdown inside a MARKDOWN table cell -> the same small HTML subset used elsewhere.
function mdInline(src) {
  let out = '', rest = String(src);
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\((https?:[^)\s]+)\)/;
  for (let m; (m = re.exec(rest)); rest = rest.slice(m.index + m[0].length)) {
    out += esc(rest.slice(0, m.index));
    if (m[1] != null) out += `<code>${esc(m[1])}</code>`;
    else if (m[2] != null) out += `<b>${mdInline(m[2])}</b>`;
    else if (m[3] != null) out += `<i>${mdInline(m[3])}</i>`;
    else out += `<a href="${esc(m[5])}">${mdInline(m[4])}</a>`;
  }
  return out + esc(rest);
}

// X stores fenced code blocks and tables as MARKDOWN atomic entities. Returns a block, or null if the
// markdown is neither (the caller turns that into a warning instead of guessing).
function parseMarkdownEntity(md) {
  const src = String(md || '').replace(/\r/g, '');
  const fence = src.match(/^\s*```([^\n]*)\n([\s\S]*?)\n?```\s*$/);
  if (fence) return { type: 'code', lang: fence[1].trim(), text: fence[2].replace(/\s+$/, '') };
  const lines = src.split('\n').map((l) => l.trim()).filter(Boolean);
  const cells = (l) => l.replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  if (lines.length >= 2 && lines.every((l) => l.startsWith('|')) && cells(lines[1]).every((c) => /^:?-{2,}:?$/.test(c))) {
    const rows = [lines[0], ...lines.slice(2)].map(cells);
    if (rows.every((r) => r.length === rows[0].length)) {
      return { type: 'table', rows: rows.map((r) => r.map(mdInline)), text: rows.map((r) => r.join(' | ')).join('\n') };
    }
  }
  return null;
}

function bestImageUrl(info) {
  if (!info) return null;
  return info.original_img_url || (info.preview_image && info.preview_image.original_img_url) || null;
}

// Turn the raw article (Draft.js content_state) into an ordered list of blocks.
// Images stay exactly where the author put them; anything unresolved becomes a warning.
function normalise({ tweet, article }) {
  const meta = summarise({ tweet, article });
  const warnings = [];
  const blocks = [];
  const push = (b) => { b.id = 'b' + String(blocks.length + 1).padStart(3, '0'); blocks.push(b); };

  const cover = bestImageUrl(article.cover_media && article.cover_media.media_info);
  if (cover) push({ type: 'image', role: 'cover', orig_url: cover, caption: '' });

  const cs = article.content_state;
  if (!cs || !Array.isArray(cs.blocks)) { warnings.push('NO_CONTENT_STATE'); return { ...meta, blocks, warnings }; }

  const entities = {};
  if (Array.isArray(cs.entityMap)) for (const e of cs.entityMap) entities[e.key] = e.value || e;
  else for (const [k, v] of Object.entries(cs.entityMap || {})) entities[k] = v;

  const media = {};
  for (const m of article.media_entities || []) media[String(m.media_id || m.media_key || m.id)] = m;

  for (const blk of cs.blocks) {
    const type = blk.type || 'unstyled';
    if (type === 'atomic') {
      const range = (blk.entityRanges || [])[0];
      const ent = range && entities[range.key];
      const et = ent ? String(ent.type).toUpperCase() : '';
      const d = (ent && ent.data) || {};
      if (et === 'MEDIA') {
        const items = d.mediaItems || d.media_items || [];
        if (!items.length) warnings.push(`MEDIA_EMPTY at block ${blk.key}`);
        for (const it of items) {
          const id = String(it.mediaId || it.media_id || '');
          const m = media[id];
          const info = m && m.media_info;
          const url = bestImageUrl(info);
          if (!url) { warnings.push(`MEDIA_UNRESOLVED id=${id} at block ${blk.key}`); push({ type: 'image', orig_url: null, media_id: id, caption: d.caption || '' }); continue; }
          const isVideo = info && (info.__typename === 'ApiVideo' || info.__typename === 'ApiGif' || info.variants);
          let video_url = null;
          if (isVideo && Array.isArray(info.variants)) {
            const mp4 = info.variants.filter((v) => /mp4/.test(v.content_type || '')).sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0))[0];
            video_url = mp4 && mp4.url;
          }
          push({ type: 'image', orig_url: url, media_id: id, caption: d.caption || '', ...(isVideo ? { is_video_poster: true, video_url } : {}) });
        }
      } else if (et === 'TWEET') {
        const id = d.tweetId || d.tweet_id || d.id;
        push({ type: 'embed', url: `https://x.com/i/status/${id}`, text: `嵌入推文 / Embedded post: https://x.com/i/status/${id}` });
      } else if (et === 'DIVIDER') {
        push({ type: 'hr' });
      } else if (et === 'MARKDOWN') {
        const mdBlock = parseMarkdownEntity(d.markdown);
        if (mdBlock) push(mdBlock);
        else warnings.push(`MARKDOWN_UNPARSED at block ${blk.key}: ${String(d.markdown || '').slice(0, 60)}`);
      } else if (et === 'LINK' && (d.url || d.href)) {
        push({ type: 'embed', url: d.url || d.href, text: d.url || d.href });
      } else {
        warnings.push(`UNKNOWN_ATOMIC type=${et || 'none'} at block ${blk.key}`);
      }
      continue;
    }
    const t = TYPE_MAP[type];
    if (!t) warnings.push(`UNKNOWN_BLOCK_TYPE ${type} at block ${blk.key} (rendered as paragraph)`);
    const text = blk.text || '';
    if (!text.trim()) continue;
    if ((t || 'p') === 'code') push({ type: 'code', text });
    else push({ type: t || 'p', text, html: inlineHtml(blk, entities) });
  }
  return { ...meta, blocks, warnings };
}

const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

// Download every image block into <dir>/images, in document order. Returns number of failures.
async function downloadImages(context, art, dir) {
  const imgDir = path.join(dir, 'images');
  fs.mkdirSync(imgDir, { recursive: true });
  let n = 0, failed = 0;
  for (const b of art.blocks) {
    if (b.type !== 'image') continue;
    n++;
    if (!b.orig_url) { failed++; continue; }
    // "large" (<=2048px) keeps PDFs mailable; fall back to the untouched original.
    const cands = /pbs\.twimg\.com\/media\//.test(b.orig_url) && !b.orig_url.includes('?') ? [b.orig_url + '?name=large', b.orig_url] : [b.orig_url];
    let saved = false;
    for (const url of cands) {
      for (let attempt = 0; attempt < 3 && !saved; attempt++) {
        try {
          const res = await context.request.get(url, { timeout: 60000 });
          const ct = (res.headers()['content-type'] || '').split(';')[0].trim();
          const buf = await res.body();
          if (res.ok() && buf.length > 200 && ct.startsWith('image/')) {
            const ext = EXT[ct] || path.extname(new URL(url).pathname) || '.img';
            b.src = `images/img-${String(n).padStart(3, '0')}${ext}`;
            b.bytes = buf.length;
            fs.writeFileSync(path.join(dir, b.src), buf);
            saved = true;
          } else await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        } catch (_) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); }
      }
      if (saved) break;
    }
    if (!saved) { failed++; art.warnings.push(`IMAGE_DOWNLOAD_FAILED ${b.id} ${b.orig_url}`); }
  }
  return { total: n, failed };
}

module.exports = { launch, openBrowser, captureGraphql, assertLoggedIn, findArticleTweets, summarise, normalise, downloadImages, parseMarkdownEntity, die, esc };
