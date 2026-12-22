// Newsletters hosted on Substack. fetch.js sends a "handle" with a dot in it (the newsletter's domain,
// e.g. www.oneusefulthing.org) here; X usernames never contain one. Only public posts, no sign-in.
const X = require('./xlib');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(context, url) {
  for (let attempt = 0; ; attempt++) {
    const res = await context.request.get(url, { timeout: 60000 });
    if (res.ok()) return res.json();
    // The site answers 429 when asked too quickly.
    if (res.status() !== 429 || attempt === 3) throw new Error(`${url} 返回 ${res.status()}`);
    await sleep(20000 * (attempt + 1));
  }
}

function summarise(host, p) {
  return {
    id: String(p.id), tweet_id: p.slug, handle: host, // tweet_id: what `fetch.js article` takes
    author_name: (p.publishedBylines || []).map((b) => b.name).join('、'),
    title: p.title, preview: [p.subtitle, p.truncated_body_text].filter(Boolean).join(' | '),
    published_at: p.post_date, lang: p.language || null, url: p.canonical_url,
  };
}

async function list(context, host) {
  const posts = new Map();
  for (let cursor = ''; cursor !== null;) {
    const page = await getJson(context, `https://${host}/api/v1/archive?sort=new&limit=12${cursor && '&cursor=' + encodeURIComponent(cursor)}`);
    const before = posts.size;
    for (const p of page.posts) posts.set(p.id, p);
    cursor = page.nextCursor || null;
    if (cursor && posts.size === before) throw new Error('文章列表翻页没有前进，列表不完整。');
    if (cursor) await sleep(3000);
  }
  const all = [...posts.values()];
  const closed = all.filter((p) => p.audience !== 'everyone');
  if (closed.length) console.error(`WARN: 跳过 ${closed.length} 篇仅付费订阅者可读的文章。`);
  return all.filter((p) => p.audience === 'everyone').map((p) => summarise(host, p))
    .sort((a, b) => a.published_at.localeCompare(b.published_at));
}

// Runs inside the page. Same block list as xlib.normalise; anything unrecognised becomes a warning.
function parseBody({ html, postUrl }) {
  const blocks = [], warnings = [];
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const data = (el) => { try { return JSON.parse(el.getAttribute('data-attrs')) || {}; } catch (_) { return {}; } };
  const TAG = { STRONG: 'b', B: 'b', EM: 'i', I: 'i', S: 's', DEL: 's', CODE: 'code' };
  const inline = (node) => [...node.childNodes].map((n) => {
    if (n.nodeType === 3) return esc(n.data.replace(/\s+/g, ' '));
    if (n.nodeType !== 1) return '';
    if (n.tagName === 'BR') return '<br>';
    if (n.matches('.footnote-anchor')) return `[${esc(n.textContent.trim())}]`;
    const inner = inline(n);
    if (!inner.trim()) return inner;
    const href = n.tagName === 'A' && n.getAttribute('href');
    if (href) return `<a href="${esc(new URL(href, postUrl).href)}">${inner}</a>`;
    return TAG[n.tagName] ? `<${TAG[n.tagName]}>${inner}</${TAG[n.tagName]}>` : inner;
  }).join('');
  const textOf = (h) => new DOMParser().parseFromString(h.replace(/<br>/g, '\n'), 'text/html').body.textContent;
  const push = (type, h) => { h = h.trim(); const text = textOf(h); if (text.trim()) blocks.push({ type, text, html: h }); };
  const link = (url, text) => blocks.push({ type: 'embed', url: new URL(url, postUrl).href, text });
  const images = (el) => {
    const caption = el.querySelector('figcaption');
    const imgs = [...el.querySelectorAll('img')];
    if (!imgs.length) warnings.push('FIGURE_WITHOUT_IMAGE');
    imgs.forEach((im, i) => blocks.push({ type: 'image', orig_url: im.getAttribute('src'), caption: caption && i === imgs.length - 1 ? caption.textContent.trim() : '' }));
  };
  const item = (li, type) => {
    const nested = [...li.children].filter((c) => /^(UL|OL)$/.test(c.tagName));
    const paras = [...li.children].filter((c) => c.tagName === 'P');
    const own = li.cloneNode(true);
    own.querySelectorAll('ul, ol, img').forEach((c) => c.remove());
    push(type, paras.length ? paras.map(inline).join('<br>') : inline(own));
    if (li.querySelector('img')) images(li);
    for (const n of nested) for (const c of n.children) item(c, 'ul');
  };
  const block = (el, as) => {
    const t = el.tagName;
    if (el.matches('.button-wrapper, .subscription-widget-wrap, .subscription-widget-wrap-editor')) {
      const url = data(el).url || '';
      // Subscribe and share buttons belong to the site, not to the article.
      if (url && !/\/subscribe\?|action=share|\/leaderboard/.test(url)) push('p', inline(el));
    } else if (t === 'P' && el.querySelector('img')) { push(as || 'p', inline(el)); images(el); }
    else if (t === 'P') push(as || 'p', inline(el));
    else if (/^H[1-6]$/.test(t)) push(t === 'H1' ? 'h1' : t === 'H2' ? 'h2' : 'h3', inline(el));
    else if (t === 'UL' || t === 'OL') for (const li of el.children) item(li, t.toLowerCase());
    else if (t === 'BLOCKQUOTE') for (const c of el.children) block(c, 'quote');
    else if (t === 'PRE') blocks.push({ type: 'code', text: el.textContent.replace(/\s+$/, '') });
    else if (t === 'HR' || (t === 'DIV' && el.children.length === 1 && el.firstElementChild.tagName === 'HR')) blocks.push({ type: 'hr' });
    else if (el.matches('.captioned-image-container, figure, .image-gallery-embed')) images(el);
    else if (el.matches('.footnote')) {
      const n = el.querySelector('.footnote-number').textContent.trim();
      [...el.querySelectorAll('.footnote-content > *')].forEach((c, i) => push('p', (i ? '' : `[${esc(n)}] `) + inline(c)));
    } else if (el.matches('.native-video-embed, .native-audio-embed')) link(postUrl, '视频或音频，请在原文中观看 / Video or audio, see the original post');
    else if (el.matches('.youtube-wrap') && data(el).videoId) link(`https://www.youtube.com/watch?v=${data(el).videoId}`, `YouTube: https://www.youtube.com/watch?v=${data(el).videoId}`);
    else if (el.matches('.tweet, .twitter-embed') && data(el).url) link(data(el).url, `嵌入推文 / Embedded post: ${data(el).url}`);
    else if (el.matches('.embedded-post-wrap, .digest-post-embed') && (data(el).url || data(el).canonical_url)) link(data(el).url || data(el).canonical_url, data(el).title || data(el).url);
    else if (el.textContent.trim() || el.querySelector('img, iframe, video') || el.hasAttribute('data-attrs')) warnings.push(`UNKNOWN_ELEMENT ${t}.${el.className}: ${el.textContent.trim().slice(0, 60)}`);
  };
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const n of doc.body.childNodes) {
    if (n.nodeType === 1) block(n);
    else if (n.nodeType === 3 && n.data.trim()) warnings.push(`LOOSE_TEXT ${n.data.trim().slice(0, 60)}`);
  }
  return { blocks, warnings };
}

async function parse(context, host, post) {
  const art = { ...summarise(host, post), blocks: [], warnings: [] };
  if (post.audience !== 'everyone' || !post.body_html) { art.warnings.push('NO_PUBLIC_BODY'); return art; }
  const page = await context.newPage();
  const body = await page.evaluate(parseBody, { html: post.body_html, postUrl: post.canonical_url });
  await page.close();
  if (post.subtitle) art.blocks.push({ type: 'p', text: post.subtitle, html: `<i>${X.esc(post.subtitle)}</i>` });
  art.blocks.push(...body.blocks);
  art.warnings.push(...body.warnings);
  art.blocks.forEach((b, i) => { b.id = 'b' + String(i + 1).padStart(3, '0'); });
  return art;
}

const post = (context, host, slug) => getJson(context, `https://${host}/api/v1/posts/${encodeURIComponent(slug)}`);

module.exports = { list, post, parse };
