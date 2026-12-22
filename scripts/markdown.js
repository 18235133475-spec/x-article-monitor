// Some authors paste AI output straight into X, so headings, bold, code, lists and tables arrive as
// literal Markdown. unmark() turns it into real blocks; leftover() finds what must never reach a reader.
const { parseMarkdownEntity } = require('./xlib');

const TEXT = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'quote']);
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/, HEAD = /^\s*(#{1,6})\s+(?=\S)/, ROW = /^\s*\|.*\|\s*$/, FENCE = /^\s*```/;
const ITEM = /^(\s*)(?:[-*+]|(\d{1,3})[.)])\s+(?=\S)/;
const strip = (html) => html.replace(/<br>/g, '\n').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
// A pair may wrap whole tags but never cut through one.
const balanced = (s) => {
  const open = [];
  for (const [, end, name] of s.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (name === 'br') continue;
    if (!end) open.push(name); else if (open.pop() !== name) return false;
  }
  return !open.length;
};

function inline(html) {
  const codes = []; // code is set aside so that a * inside it stays as it is
  const keep = (m) => `\u0000${codes.push(m) - 1}\u0000`;
  return html.replace(/<code>.*?<\/code>/gs, keep).replace(/`([^`<>]+)`/g, (m, t) => keep(`<code>${t}</code>`))
    .replace(/\[([^\][]+)\]\((https?:[^)\s<]+)\)/g, (m, t, u) => (balanced(t) ? `<a href="${u}">${t}</a>` : m))
    .replace(/\*\*(?=\S)((?:(?!\*\*).)*?\S)\*\*/gs, (m, t) => (balanced(t) ? `<b>${t}</b>` : m))
    .replace(/(?<![\w*])\*(?=[^\s*])([^*<>]*[^\s*])\*(?![\w*])/g, '<i>$1</i>')
    .replace(/^\*\*(?=\S)(?!.*\*\*)(.+)$/s, (m, t) => (balanced(t) ? `<b>${t}</b>` : m)) // the author forgot the closing pair
    .replace(/\u0000(\d+)\u0000/g, (m, n) => codes[n]);
}

function unmark(blocks) {
  const line = (b) => (b && b.type === 'p' ? strip(b.html) : '');
  const levels = [...new Set(blocks.map((b) => (line(b).match(HEAD) || [])[1]).filter(Boolean).map((h) => h.length))].sort();
  const below = blocks.some((b) => /^h[12]$/.test(b.type)) ? 2 : 1; // the article's own headings stay on top
  const pasted = levels.length || blocks.some((b) => RULE.test(line(b)));
  const text = (b, type, html, extra) => { const h = inline(html); return { ...b, type, text: strip(h), html: h, ...extra }; };
  const cut = (html, re) => html.replace(re, '');
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i], s = line(b);
    const run = (re) => { let j = i; while (re.test(line(blocks[j]))) j++; return j; };
    if (!TEXT.has(b.type)) { out.push(b); continue; }
    if (FENCE.test(s)) {
      const end = s.trim().length > 3 && /```\s*$/.test(s.trim().slice(3)) ? i : blocks.findIndex((x, j) => j > i && FENCE.test(line(x)));
      const md = end >= i && parseMarkdownEntity(blocks.slice(i, end + 1).map((x) => x.text).join('\n'));
      if (md) { out.push({ id: b.id, ...md }); i = end; continue; }
    }
    if (ROW.test(s)) {
      const end = run(ROW), md = parseMarkdownEntity(blocks.slice(i, end).map((x) => strip(x.html)).join('\n'));
      if (md) { out.push({ id: b.id, ...md }); i = end - 1; continue; }
    }
    const head = s.match(HEAD), item = s.match(ITEM);
    if (b.type === 'p' && RULE.test(s)) out.push({ id: b.id, type: 'hr' });
    else if (head) out.push(text(b, 'h' + Math.min(3, below + levels.indexOf(head[1].length)), cut(b.html, HEAD)));
    // In an article without other Markdown, a single line starting with a dash or a number is ordinary writing.
    else if (item && (pasted || ITEM.test(line(blocks[i - 1])) || ITEM.test(line(blocks[i + 1])))) {
      out.push(text(b, item[2] ? 'ol' : 'ul', cut(b.html, ITEM), { ...(item[2] && { num: +item[2] }), ...(item[1].length > 1 && { sub: true }) }));
    } else out.push(text(b, b.type, b.html));
  }
  return out;
}

// The first leftover marker in a piece of HTML outside code, or null.
function leftover(html) {
  const s = strip(String(html || '').replace(/<code>.*?<\/code>/gs, 'x'));
  const m = s.match(/^\s*#{1,6}\s+\S.*|^\s*(?:-{3,}|\*{3,}|_{3,})\s*$|^\s*\|.*\|\s*$|^\s*```.*|^\*\*\S.*|\*\*[^\s*](?:[^*]*[^\s*])?\*\*|`[^`\n]+`|\]\(https?:/m);
  return m && m[0].trim().slice(0, 40);
}

module.exports = { unmark, leftover, strip };
