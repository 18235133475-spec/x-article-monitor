#!/usr/bin/env node
// One entry for installing and configuring. Uses only Node's own modules, so it runs before `npm ci`.
//   node scripts/setup.js           install what the basic level needs, then print the status
//   node scripts/setup.js status    print the status as JSON (no secret values)
//   node scripts/setup.js config    open the settings page in the browser; the user fills in values there
//   node scripts/setup.js restore   restore the monitoring record from the backup repository
const fs = require('fs');
const path = require('path');
const http = require('http');
const { randomBytes } = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { paths } = require('./paths');
const { codexBin, agyBin } = require('./cli');

const p = paths();
const SECRET = ['X_AUTH_TOKEN', 'X_CT0', 'RESEND_API_KEY'];
const PLAIN = ['MAIL_TO', 'MAIL_FROM', 'XAM_ENGINE', 'XAM_BACKUP_REPO'];
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function readEnv() {
  const out = {};
  if (!fs.existsSync(p.env)) return out;
  for (const line of fs.readFileSync(p.env, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z_]\w*)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return out;
}

// Only the owner can read the file; written whole, so a crash never leaves half a key.
function writeEnv(changes) {
  const lines = fs.existsSync(p.env) ? fs.readFileSync(p.env, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  const keys = Object.keys(changes);
  const kept = lines.filter((l) => !keys.some((k) => new RegExp(`^\\s*${k}\\s*=`).test(l)));
  const added = Object.entries(changes).filter(([, v]) => v !== '' && v !== null).map(([k, v]) => `${k}=${v}`);
  fs.mkdirSync(p.home, { recursive: true, mode: 0o700 });
  const tmp = `${p.env}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, [...kept, ...added].join('\n') + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p.env);
}

// What the other scripts will use: a value set in the environment goes before the settings file.
const settings = () => ({ ...readEnv(), ...Object.fromEntries([...SECRET, ...PLAIN].filter((k) => process.env[k]).map((k) => [k, process.env[k]])) });

// macOS really has the daily job, and it runs this copy of the program on this data folder.
function jobRegistered() {
  if (process.platform !== 'darwin') return false;
  const out = spawnSync('launchctl', ['print', `gui/${process.getuid()}/com.x-article-monitor.daily`], { encoding: 'utf8' }).stdout || '';
  const same = (pattern, dir) => {
    try { return fs.realpathSync(out.match(pattern)[1]) === fs.realpathSync(dir); } catch (_) { return false; }
  };
  return same(/^\s*working directory = (.+)$/m, p.code) && same(/^\s*XAM_HOME => (.+)$/m, p.home);
}

// cmd.exe is needed only to start npm.cmd/npx.cmd; anything else starts directly, so paths with spaces stay whole.
const shell = (cmd) => cmd.endsWith('.cmd');
const has = (cmd, args = ['--version'], opts = {}) => spawnSync(cmd, args, { stdio: 'ignore', shell: shell(cmd), ...opts }).status === 0;

function status() {
  const env = settings();
  let chromium = false;
  try { chromium = fs.existsSync(require(path.join(p.code, 'node_modules/playwright')).chromium.executablePath()); } catch (_) { /* not installed */ }
  const python = fs.existsSync(p.python) && spawnSync(p.python, ['-c', 'import pymupdf, PIL'], { stdio: 'ignore' }).status === 0;
  const codex = Boolean(codexBin()), gemini = Boolean(agyBin());
  const engine = env.XAM_ENGINE === 'cli' ? 'cli' : 'agent';
  const installed = chromium && python && fs.existsSync(p.state) && fs.existsSync(p.profile);
  const registered = jobRegistered();
  const levels = {
    basic: installed,
    x: installed && Boolean(env.X_AUTH_TOKEN && env.X_CT0),
    mail: installed && Boolean(env.RESEND_API_KEY && env.MAIL_TO),
    daily: installed && process.platform === 'darwin' && engine === 'cli' && codex && gemini && registered,
  };
  return {
    data_folder: p.home, pdf_folder: p.work, levels, engine,
    installed: { browser: chromium, python, codex_cli: codex, gemini_cli: gemini },
    filled: Object.fromEntries([...SECRET, 'MAIL_TO', 'XAM_BACKUP_REPO'].map((k) => [k, Boolean(env[k])])),
    daily_job: registered,
    backup: Boolean(env.XAM_BACKUP_REPO),
  };
}

function run(cmd, args, what, opts = {}) {
  console.log(`· ${what}…`);
  const r = spawnSync(cmd, args, { cwd: p.code, stdio: ['ignore', 'ignore', 'inherit'], shell: shell(cmd), ...opts });
  if (r.status !== 0) { console.error(`没能${what}。`); process.exit(1); }
}

function install() {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 20) { console.error(`需要 Node.js 20 或更新版本，当前是 ${process.version}。请先到 https://nodejs.org 安装。`); process.exit(1); }
  fs.mkdirSync(p.home, { recursive: true, mode: 0o700 }); // keys, cookies and the reading list live here
  fs.chmodSync(p.home, 0o700);
  run(npm, ['ci', '--no-audit', '--no-fund'], '安装程序依赖');
  run(npx, ['playwright', 'install', 'chromium'], '下载抓取和生成 PDF 用的浏览器');
  if (!has(process.execPath, ['-e', "require('playwright').chromium.launch().then((b) => b.close())"], { cwd: p.code })) {
    console.error(`浏览器下载好了，但启动不了。${process.platform === 'linux' ? '多半是缺系统组件，请运行 npx playwright install-deps chromium（需要管理员权限），再重新运行安装。' : '请重新运行安装；还是不行就把这句话发给你的 Agent。'}`);
    process.exit(1);
  }
  if (!fs.existsSync(p.python)) {
    const py = ['python3', 'python'].find((c) => has(c));
    if (!py) { console.error('需要 Python 3（处理 PDF 和图片用）。请先到 https://www.python.org 安装，再重新运行。'); process.exit(1); }
    run(py, ['-m', 'venv', p.venv], '准备 Python 环境');
  }
  run(p.python, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', 'pymupdf', 'pillow'], '安装 PDF 和图片处理组件');
  fs.mkdirSync(path.dirname(p.state), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(p.profile)) fs.copyFileSync(path.join(p.code, 'templates/reader_profile.md'), p.profile);
  // Only an install that never finished starts with an empty record; a record lost later must come back from the backup.
  const marker = path.join(p.home, '.installed');
  if (!fs.existsSync(p.state)) {
    if (!fs.existsSync(marker)) fs.writeFileSync(p.state, '{"authors":{}}\n');
    else console.log(`\n注意：缺少监测记录 ${p.state}。设置过备份的运行 node scripts/setup.js restore；确定要从头开始，就新建这个文件，内容写 {"authors":{}}。`);
  }
  fs.writeFileSync(marker, new Date().toISOString() + '\n');
  const s = status();
  console.log(`\n已装好基础功能。数据和 PDF 放在 ${p.home}`);
  console.log(`已开启：${['basic', 'x', 'mail', 'daily'].filter((k) => s.levels[k]).map((k) => LEVEL_NAMES[k]).join('、') || '无'}`);
  console.log('要抓 X 作者、发邮件或每天自动检查，运行 node scripts/setup.js config，在打开的网页里按提示填写。');
}

const LEVEL_NAMES = { basic: '基础', x: 'X 作者', mail: '发到邮箱', daily: '每天自动检查' };

// ---- settings page ----

function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function loginX() {
  const { launch } = require('./xlib');
  const proxy = settings().HTTPS_PROXY;
  if (proxy) process.env.HTTPS_PROXY ||= proxy; // fetching reads it from the settings file too
  // A fresh window every time: leftover cookies from an old login would look like success.
  const browser = await launch({ headless: false });
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    const opened = await page.goto('https://x.com/i/flow/login', { waitUntil: 'commit' }).then(() => true, () => false);
    if (!opened && !page.isClosed()) return { ok: false, error: '这台电脑打不开 x.com，请检查网络或代理后再试。' };
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      if (!browser.isConnected() || page.isClosed()) return { ok: false, error: '登录窗口被关掉了。' };
      const jar = await context.cookies('https://x.com').catch(() => []);
      const get = (n) => jar.find((c) => c.name === n)?.value;
      if (get('auth_token') && get('ct0')) {
        writeEnv({ X_AUTH_TOKEN: get('auth_token'), X_CT0: get('ct0') });
        return { ok: true };
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return { ok: false, error: '10 分钟内没有完成登录。' };
  } finally { await browser.close().catch(() => {}); }
}

async function testMail() {
  const env = settings();
  if (!env.RESEND_API_KEY || !env.MAIL_TO) return { ok: false, error: '先填好 Resend 密钥和收件邮箱并保存。' };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'X Articles <onboarding@resend.dev>', to: [env.MAIL_TO],
        subject: 'X 文章监测：测试邮件', text: '收到这封信，说明发信设置好了。' }),
    });
    if (res.ok) return { ok: true };
    const body = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403 && /api key/i.test(body.message || '')) return { ok: false, error: 'Resend 不认这个密钥，请重新复制。' };
    if (res.status === 403) return { ok: false, error: '没发出去：用 Resend 的免费发信地址时，收件邮箱必须是你注册 Resend 用的那个邮箱。' };
    return { ok: false, error: `Resend 拒绝了这封信（${res.status}）。` };
  } catch (_) { return { ok: false, error: '连不上 Resend，请检查网络。' }; }
}

function schedule(on) {
  if (process.platform !== 'darwin') return { ok: false, error: '每天自动检查目前只支持 Mac。' };
  const s = status();
  if (on && !(s.installed.codex_cli && s.installed.gemini_cli)) return { ok: false, error: '先装好并登录 Codex 和 Gemini（agy）命令行。' };
  const { startsGuarded } = require('./models');
  for (const [name, bin] of on ? [['Codex', codexBin()], ['Gemini（agy）', agyBin()]] : []) {
    if (!startsGuarded(bin)) return { ok: false, error: `${name} 装在 ${path.dirname(bin)}，每天自动检查限制了可读的文件夹，在那里启动不了它。请让 Agent 把它装到 ~/.local/bin 或用 Homebrew 安装，再回来开启。` };
  }
  // The job runs once right after it is installed, so the mode must already be cli; put the old one back if it fails.
  const before = readEnv().XAM_ENGINE || '';
  if (on) writeEnv({ XAM_ENGINE: 'cli' });
  const env = { ...process.env, XAM_HOME: p.home };
  const r = spawnSync('bash', [path.join(p.code, 'scripts/install_mac.sh'), ...(on ? [] : ['--uninstall'])], { env, encoding: 'utf8' });
  if (r.status === 0) {
    if (!on) writeEnv({ XAM_ENGINE: null }); // only the daily job needs Codex and Gemini; articles asked for by hand go back to the agent
    return { ok: true };
  }
  if (on) writeEnv({ XAM_ENGINE: before || null });
  return { ok: false, error: '没能设置系统定时任务。' };
}

const CHECKS = {
  X_AUTH_TOKEN: [/^[0-9a-fA-F]{40}$/, 'auth_token 应该是 40 位字母和数字。'],
  X_CT0: [/^[0-9a-fA-F]{32,200}$/, 'ct0 应该是一长串字母和数字（通常 160 位）。'],
  RESEND_API_KEY: [/^re_[A-Za-z0-9_]+$/, 'Resend 密钥应该以 re_ 开头。'],
  MAIL_TO: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, '收件邮箱格式不对。'],
  XAM_ENGINE: [/^(agent|cli)$/, '翻译方式无效。'],
  XAM_BACKUP_REPO: [/^(https:\/\/|git@)\S+$/, '备份仓库地址应该以 https:// 或 git@ 开头。'],
};

function save(values) {
  const changes = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (!CHECKS[k] || typeof v !== 'string') continue;
    const value = v.trim();
    if (!value) continue; // blank keeps what was there
    if (!CHECKS[k][0].test(value)) return { ok: false, error: CHECKS[k][1] };
    changes[k] = value;
  }
  if (('X_AUTH_TOKEN' in changes) !== ('X_CT0' in changes) && !(readEnv().X_AUTH_TOKEN && readEnv().X_CT0)) {
    return { ok: false, error: 'auth_token 和 ct0 要一起填。' };
  }
  writeEnv(changes);
  // Take in what an earlier computer backed up, then back up: this also shows whether the address can be written to.
  if (changes.XAM_BACKUP_REPO) {
    const env = { ...process.env, XAM_BACKUP_REPO: changes.XAM_BACKUP_REPO };
    const backup = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'backup.js'), ...args], { env, stdio: 'ignore' }).status;
    const restored = backup('restore');
    if (![0, 2].includes(restored) || backup() !== 0) return { ok: true, note: '已保存，但没能读写备份仓库，请检查地址和这台电脑的访问权限。' };
    return { ok: true, note: restored === 0 ? '已保存，并取回了备份里的监测记录。' : '已保存，并完成了第一次备份。' };
  }
  return { ok: true };
}

function config() {
  const token = randomBytes(24).toString('hex');
  const page = fs.readFileSync(path.join(__dirname, 'setup_page.html'), 'utf8');
  let idle;
  const server = http.createServer(async (req, res) => {
    clearTimeout(idle);
    idle = setTimeout(() => finish('30 分钟没有操作，设置页已关闭。'), 30 * 60 * 1000);
    const host = `127.0.0.1:${server.address().port}`;
    const send = (code, type, body) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      res.end(body);
    };
    // Only this page, opened from the link with the one-time token, may read or change the settings.
    if (req.headers.host !== host) return send(403, 'text/plain', '');
    if (req.method === 'GET' && req.url === `/${token}`) return send(200, 'text/html; charset=utf-8', page);
    if (req.method !== 'POST' || req.headers['x-token'] !== token || req.headers.origin !== `http://${host}`) return send(403, 'text/plain', '');
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 1e5) return send(413, 'text/plain', ''); }
    let input = {};
    try { input = JSON.parse(body || '{}'); } catch (_) { return send(400, 'text/plain', ''); }
    const actions = {
      '/status': () => ({ ok: true, status: status(), platform: process.platform, mail_to: readEnv().MAIL_TO || '', backup_repo: readEnv().XAM_BACKUP_REPO || '' }),
      '/save': () => save(input.values),
      '/login-x': loginX,
      '/test-mail': testMail,
      '/schedule': () => schedule(Boolean(input.on)),
      '/done': () => { setTimeout(() => finish('设置已完成。'), 100); return { ok: true }; },
    };
    const action = actions[req.url];
    if (!action) return send(404, 'text/plain', '');
    let result;
    try { result = await action(); } catch (_) { result = { ok: false, error: '出错了，请再试一次。' }; }
    send(200, 'application/json', JSON.stringify(result));
  });
  function finish(message) {
    server.close();
    const s = status();
    console.log(message);
    console.log(`已开启：${['basic', 'x', 'mail', 'daily'].filter((k) => s.levels[k]).map((k) => LEVEL_NAMES[k]).join('、') || '无'}`);
    process.exit(0);
  }
  server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/${token}`;
    idle = setTimeout(() => finish('30 分钟没有操作，设置页已关闭。'), 30 * 60 * 1000);
    openBrowser(url);
    console.log(`设置页已在浏览器打开；没有自动打开的话，请在浏览器里打开：\n${url}\n填完点页面底部的“完成”。`);
  });
}

const cmd = process.argv[2];
if (!cmd) install();
else if (cmd === 'status') console.log(JSON.stringify(status(), null, 2));
else if (cmd === 'config') {
  if (!status().installed.browser) { console.error('请先运行 node scripts/setup.js 安装基础功能。'); process.exit(1); }
  config();
} else if (cmd === 'restore') {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'backup.js'), 'restore'], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
} else { console.error('用法: node scripts/setup.js [status|config|restore]'); process.exit(1); }
