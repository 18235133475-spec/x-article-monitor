const { test } = require('node:test');
const assert = require('node:assert/strict');
const { unmark, leftover } = require('../scripts/markdown');

const p = (html, i) => ({ id: 'b' + i, type: 'p', text: html, html });
const run = (...lines) => unmark(lines.map(p)).map(({ type, html, rows, text, num, sub }) => [type, rows || html || text, ...(num ? [num] : []), ...(sub ? ['sub'] : [])]);

test('pasted Markdown becomes real headings, lists, tables, code and inline styles', () => {
  assert.deepEqual(run('### Part', '#### Step', '---', '- **A** is `a*b*c`', '1. one', '   - deep', '2. two', '**3g — cut off',
    '| A | B |', '|---|:--|', '| **x** | 1 |', '```js', 'a ** b', '```', 'See [it](https://e.example/a_b) and *this*'),
  [['h1', 'Part'], ['h2', 'Step'], ['hr', undefined], ['ul', '<b>A</b> is <code>a*b*c</code>'], ['ol', 'one', 1], ['ul', 'deep', 'sub'], ['ol', 'two', 2],
    ['p', '<b>3g — cut off</b>'], ['table', [['A', 'B'], ['<b>x</b>', '1']]], ['code', 'a ** b'],
    ['p', 'See <a href="https://e.example/a_b">it</a> and <i>this</i>']]);
});

test('a list of one item is still a list when the article is pasted Markdown', () => {
  assert.deepEqual(run('## H', 'x', '- only', 'y')[2], ['ul', 'only']);
});

test('ordinary writing is left alone', () => {
  const lines = ['- Alan Turing', 'plain', '1. A lone numbered title', 'text', '2 * 3 * 4 and a*b*c', 'This is ____ and #1 of C# fans'];
  assert.deepEqual(run(...lines), lines.map((l) => ['p', l]));
  for (const l of lines) assert.equal(leftover(l), null);
});

test('every marker a reader could see is reported, but not code', () => {
  for (const s of ['### 标题', '---', '| a | b |', '这是**向量**。', '用 `h.0` 表示', '**3g —— 投影', '见[这里](https://e.example)', '```', '一行<br>## 二']) assert.ok(leftover(s), s);
  assert.equal(leftover('<code>**x** `y`</code>'), null);
});
