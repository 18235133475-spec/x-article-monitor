const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { list, parse } = require('../scripts/substack');

const post = (body_html) => ({ id: 7, slug: 's', title: 'T', subtitle: 'Sub', audience: 'everyone', post_date: '2026-01-01T00:00:00Z',
  canonical_url: 'https://n.example/p/s', publishedBylines: [{ name: 'A' }], body_html });

test('newsletter bodies keep order, links, captions and footnotes, and drop only site buttons', async () => {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const art = await parse(context, 'n.example', post(`<p>One <strong>two</strong> <a href="/p/x">three</a><a class="footnote-anchor" href="#f">1</a></p>
<h1>Head</h1><div class="captioned-image-container"><figure><img src="https://i.example/1.png"><figcaption class="image-caption">Cap</figcaption></figure></div>
<ul><li><p>a</p><ul><li><p>b</p></li></ul></li></ul><blockquote><p>q</p></blockquote>
<p class="button-wrapper" data-attrs='{"url":"https://n.example/subscribe?"}'><a href="#">Subscribe now</a></p>
<p class="button-wrapper" data-attrs='{"url":"https://book.example"}'><a href="https://book.example"><span>Book</span></a></p>
<div class="footnote"><a class="footnote-number">1</a><div class="footnote-content"><p>Note</p></div></div>`));
    assert.deepEqual(art.warnings, []);
    assert.deepEqual(art.blocks.map((b) => [b.type, b.html || b.caption]), [['p', '<i>Sub</i>'],
      ['p', 'One <b>two</b> <a href="https://n.example/p/x">three</a>[1]'], ['h1', 'Head'], ['image', 'Cap'], ['ul', 'a'], ['ul', 'b'], ['quote', 'q'],
      ['p', '<a href="https://book.example/">Book</a>'], ['p', '[1] Note']]);
    const odd = await parse(context, 'n.example', post('<div class="poll-embed" data-attrs="{}"></div>'));
    assert.match(odd.warnings[0], /UNKNOWN_ELEMENT DIV\.poll-embed/);
    assert.deepEqual((await parse(context, 'n.example', { ...post('<p>x</p>'), audience: 'only_paid' })).warnings, ['NO_PUBLIC_BODY']);
  } finally { await browser.close(); }
});

test('a newsletter list that stops advancing is an error, not a short list', async () => {
  const page = { posts: [post('')], nextCursor: 'c' };
  const context = { request: { get: async () => ({ ok: () => true, json: async () => page }) } };
  await assert.rejects(list(context, 'n.example'), /列表不完整/);
});
