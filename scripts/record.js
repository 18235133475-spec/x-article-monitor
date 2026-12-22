// The monitoring record (state/authors.json): which authors are followed and which articles were delivered.
// Everything that changes it goes through update(), so the daily run, a manual command and the backup never lose each other's changes.
const fs = require('fs');
const path = require('path');
const { paths } = require('./paths');

const object = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const valid = (s) => object(s) && object(s.authors) && Object.values(s.authors).every((a) => object(a) && Array.isArray(a.delivered));

// { record } when usable, { missing: true } or { damaged: true } otherwise.
function read() {
  let text;
  try { text = fs.readFileSync(paths().state, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { missing: true }; throw e; }
  try { const record = JSON.parse(text); if (valid(record)) return { record }; } catch (_) { /* cut short */ }
  return { damaged: true };
}

function lock() {
  const dir = paths().state + '.lock';
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  for (let i = 0; i < 100; i++) {
    try { fs.mkdirSync(dir); return () => fs.rmSync(dir, { recursive: true, force: true }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    // A write takes milliseconds; an older lock was left by a shutdown or a killed process.
    try { if (Date.now() - fs.statSync(dir).mtimeMs > 30000) { fs.rmdirSync(dir); continue; } }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  throw new Error(`监测记录一直被占用。确认没有其他监测程序在运行后，删除 ${dir} 再试`);
}

// change(read()) returns the new record, or null to leave the file as it is.
function update(change) {
  const file = paths().state;
  const unlock = lock();
  try {
    const next = change(read());
    if (!next) return;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } finally { unlock(); }
}

// Everyone followed in either record, with every article delivered by either. An author who was in base, the last
// record both sides had, and is gone from one of them was removed on purpose and stays removed.
function merge(mine, other, base) {
  const authors = { ...other.authors, ...mine.authors };
  for (const k of Object.keys(authors)) {
    if (base?.authors[k] && !(mine.authors[k] && other.authors[k])) { delete authors[k]; continue; }
    const all = [...(mine.authors[k]?.delivered || []), ...(other.authors[k]?.delivered || [])].map(String);
    authors[k] = { ...authors[k], delivered: [...new Set(all)] };
  }
  return { ...other, ...mine, authors };
}

module.exports = { read, update, merge, valid };
