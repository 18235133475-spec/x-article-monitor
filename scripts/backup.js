#!/usr/bin/env node
// Keeps a copy of the monitoring record on the state-backup branch of the user's own private repository (XAM_BACKUP_REPO).
//   node scripts/backup.js           back up; does nothing when no repository is set
//   node scripts/backup.js restore   take the backup into this computer's record (exit 2: there is no backup yet)
// The backup is overwritten only when this computer wrote or already took in its latest version. Otherwise the two are
// merged first, so a new computer, a changed address or a second computer never drops an author or a delivered article.
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { loadEnv } = require('./env');
const { paths } = require('./paths');
const { read, update, merge, valid } = require('./record');

loadEnv();
const remote = process.env.XAM_BACKUP_REPO;
const { home, state: file } = paths();
const repo = path.join(home, 'backup.git');
const ref = 'refs/heads/state-backup';
const name = 'state/authors.json';
// A fixed author: the repository is this program's own, and the computer may have no Git identity.
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'x-article-monitor', GIT_AUTHOR_EMAIL: 'x-article-monitor@localhost',
  GIT_COMMITTER_NAME: 'x-article-monitor', GIT_COMMITTER_EMAIL: 'x-article-monitor@localhost' };
const options = { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000 };
const git = (args, input) => execFileSync('git', ['--git-dir', repo, ...args], { ...options, input }).trim();

// The latest backup commit, or null when the repository has none.
function latest() {
  const r = spawnSync('git', ['ls-remote', '--exit-code', '--heads', remote, ref], options);
  if (r.status === 2) return null;
  if (r.status !== 0) throw new Error(`读不到备份仓库：${(r.stderr || '').trim() || '连接超时'}`);
  const commit = r.stdout.split(/\s/)[0];
  git(['fetch', '-q', '--no-tags', remote, ref]);
  return commit;
}

// The last version of this repository's backup that this computer wrote or took in. A ref keeps Git from pruning it.
const seen = () => { try { return git(['config', 'xam.remote']) === remote ? git(['rev-parse', '--verify', '-q', 'refs/xam/seen']) : null; } catch (_) { return null; } };
const remember = (commit) => { git(['update-ref', 'refs/xam/seen', commit]); git(['config', 'xam.remote', remote]); };
const recordIn = (commit) => {
  const record = JSON.parse(git(['show', `${commit}:${name}`]));
  if (!valid(record)) throw new Error('备份里的监测记录格式无效');
  return record;
};

// Merge a backup into the local record. Only a restore may replace a record that is missing or damaged.
function takeIn(commit, restoring) {
  const theirs = recordIn(commit), before = seen(), base = before && recordIn(before);
  update(({ record, damaged }) => {
    if (record) return merge(record, theirs, base);
    if (!restoring) throw new Error('监测记录缺失或已损坏，请先运行 node scripts/setup.js restore');
    if (damaged) {
      const aside = `${file}.broken-${Date.now()}`;
      fs.renameSync(file, aside);
      console.log(`原来的监测记录已损坏，留在 ${aside} 供核对。`);
    }
    return theirs;
  });
  remember(commit);
}

function backup() {
  if (!read().record) throw new Error('监测记录缺失或已损坏，没有备份，请先运行 node scripts/setup.js restore');
  const parent = latest();
  if (parent && seen() !== parent) takeIn(parent, false);
  const { record } = read();
  if (!record) throw new Error('监测记录缺失或已损坏，没有备份');
  const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(record, null, 2) + '\n');
  const folder = git(['mktree'], `100644 blob ${blob}\tauthors.json\n`);
  const tree = git(['mktree'], `040000 tree ${folder}\tstate\n`);
  if (parent && tree === git(['rev-parse', `${parent}^{tree}`])) return '监测记录未变化，无需备份。';
  const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', '备份 X 文章监测记录']);
  // Rejected when someone pushed in between; the next run merges that version first.
  git(['push', '-q', remote, `${commit}:${ref}`]);
  remember(commit);
  return '已备份监测记录。';
}

function main(action) {
  if (!remote) {
    if (action !== 'restore') { console.log('未设置备份仓库，跳过备份。'); return 0; }
    console.error('未设置备份仓库，请运行 node scripts/setup.js config。');
    return 1;
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(repo)) execFileSync('git', ['init', '--bare', '-q', repo], options);
  if (action !== 'restore') { console.log(backup()); return 0; }
  const commit = latest();
  if (!commit) { console.log('备份仓库里还没有监测记录。'); return 2; }
  takeIn(commit, true);
  console.log(`已从备份取回监测记录到 ${file}。`);
  return 0;
}

try { process.exitCode = main(process.argv[2]); }
catch (e) { console.error(`ERROR: ${(e.stderr || '').toString().trim() || e.message}`); process.exitCode = 1; }
