#!/usr/bin/env node
// Tracks monitored authors and which articles were already delivered.
//   node state.js authors                      -> list monitored handles
//   node state.js add <handle> [<id>..]        -> start monitoring; the ids count as already delivered
//   node state.js remove <handle>
//   node state.js new <handle> <list.json>     -> print articles from `fetch.js list` not yet delivered
//   node state.js mark <handle> <id> [<id>..]  -> record articles as delivered
const fs = require('fs');
const { loadEnv } = require('./env');
const { paths } = require('./paths');
const { read, update } = require('./record');
loadEnv();
function fail(message) { console.error('ERROR: ' + message); process.exit(1); }
// Starting from an empty list would forget every author and resend old articles: only setup creates it.
function usable({ record, missing }) {
  if (record) return record;
  throw new Error(`${missing ? '缺少监测记录' : '监测记录已损坏：'} ${paths().state}。第一次使用请运行 node scripts/setup.js；设置过备份的运行 node scripts/setup.js restore。`);
}
const author = (s, h) => { if (!s.authors[key(h)]) throw new Error(`@${key(h)} 不在监测列表`); return s.authors[key(h)]; };
const change = (fn) => update((r) => { const s = usable(r); fn(s); return s; });
const addIds = (a, ids) => { for (const id of ids) if (!a.delivered.includes(String(id))) a.delivered.push(String(id)); };
const key = (h) => String(h || '').replace(/^@/, '').toLowerCase();

const [cmd, h, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'authors') console.log(JSON.stringify(Object.keys(usable(read()).authors)));
  else if (cmd === 'add' && h) {
    change((s) => {
      s.authors[key(h)] = s.authors[key(h)] || { handle: h.replace(/^@/, ''), added_at: new Date().toISOString(), delivered: [] };
      addIds(s.authors[key(h)], rest);
    });
    console.log(`monitoring @${key(h)}`);
  } else if (cmd === 'remove' && h) {
    change((s) => { delete s.authors[key(h)]; });
    console.log(`removed @${key(h)}`);
  } else if (cmd === 'new' && h && rest[0]) {
    const a = author(usable(read()), h);
    const list = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
    console.log(JSON.stringify(list.filter((x) => !a.delivered.includes(String(x.id))), null, 2));
  } else if (cmd === 'mark' && h && rest.length) {
    let count;
    change((s) => {
      const a = author(s, h);
      addIds(a, rest);
      a.last_checked = new Date().toISOString();
      count = a.delivered.length;
    });
    console.log(`@${key(h)} delivered=${count}`);
  } else fail('用法见文件头注释');
} catch (e) { fail(e.message); }
