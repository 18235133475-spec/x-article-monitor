#!/usr/bin/env node
// Usage: node daily.js [--dry-run] [--scheduled]
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { setTimeout: sleep } = require('timers/promises');
const { loadEnv, withoutSecrets } = require('./env');
const { paths } = require('./paths');
const { translateArticle } = require('./translate');
const { checkPdf } = require('./check_pdf');

function runCommand(script, args, root, dataHome = paths().home) {
  const file = path.join(root, 'scripts', script);
  const env = script === 'fetch.js' || script === 'send_email.js' ? { ...process.env } : withoutSecrets();
  env.XAM_HOME = dataHome;
  if (script === 'fetch.js') env.XAM_DEBUG_DIR = path.join(dataHome, 'work', args[1]);
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [file, ...args],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; });
    p.stderr.setEncoding('utf8').on('data', (s) => { stderr = (stderr + s).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// A PID can be reused after a crash; together with its start time it names one process.
const startedAt = (pid) => spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C' } }).stdout.trim();

// Rename a nonempty directory to publish the PID file atomically.
function acquire(dir) {
  const lock = path.join(dir, 'daily.lock');
  const tmp = fs.mkdtempSync(path.join(dir, 'lock-'));
  const name = String(process.pid);
  fs.writeFileSync(path.join(tmp, name), startedAt(name));
  try {
    for (;;) {
      try {
        fs.renameSync(tmp, lock);
        return () => {
          fs.renameSync(lock, tmp);
          fs.rmSync(tmp, { recursive: true });
        };
      } catch (e) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
      }
      try {
        const [owner] = fs.readdirSync(lock);
        if (!owner) continue;
        const start = startedAt(owner);
        if (start && start === fs.readFileSync(path.join(lock, owner), 'utf8')) return null;
        fs.unlinkSync(path.join(lock, owner));
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function beijing(date) {
  return new Date(new Date(date).getTime() + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}

function pdfName(batch, day) {
  const [{ art, tr }] = batch;
  const date = batch.length > 1 ? day : art.published_at ? beijing(art.published_at).slice(0, 10) : '日期不详';
  const title = batch.length > 1 ? `${art.author_name || ''} ${batch.length} 篇新文章` : tr.skipped ? art.title : tr.title_zh;
  const safe = title.replace(/[\\/:*?"<>|\p{C}]/gu, '').trim();
  return `${date}-${Array.from(safe).slice(0, 40).join('') || art.id}.pdf`;
}

function batchMail(handle, batch, pdf) {
  const title = ({ art, tr }) => (tr.skipped ? art.title : tr.title_zh);
  const parts = batch.map((x, i) => [`${batch.length > 1 ? `${i + 1}. ` : ''}${title(x)}`, `原文标题：${x.art.title}`,
    `发布时间（北京时间）：${x.art.published_at ? beijing(x.art.published_at) : '不详'}`, `原文链接：${x.art.url}`].join('\n'));
  return {
    subject: `[X 文章] @${handle}：${batch.length > 1 ? `${batch.length} 篇新文章` : title(batch[0])}`,
    text: [`作者：${batch[0].art.author_name || ''} @${handle}`, ...parts].join('\n\n'), pdf,
  };
}

async function runDaily({
  dryRun = false, scheduled = false, root, home,
  run = runCommand, translate = translateArticle, check = checkPdf, wait = sleep,
  now = () => new Date(), print = console.log,
} = {}) {
  loadEnv();
  const data = paths();
  const codeRoot = root || data.code;
  const dataHome = home || data.home;
  const dir = path.join(dataHome, 'logs');
  const stateFile = path.join(dataHome, 'state', 'authors.json');
  const workRoot = path.join(dataHome, 'work');
  fs.mkdirSync(dir, { recursive: true });
  const start = now(), day = beijing(start).slice(0, 10);
  // The check is due at 8:47 every day; a run that started after the last due time covers it.
  const success = path.join(dir, 'last_success');
  const slot = new Date(start);
  slot.setHours(8, 47, 0, 0);
  if (slot > start) slot.setDate(slot.getDate() - 1);
  const covered = () => fs.existsSync(success) && new Date(fs.readFileSync(success, 'utf8').trim()) >= slot;
  function clean(s) {
    for (const key of ['X_AUTH_TOKEN', 'X_CT0', 'RESEND_API_KEY', 'MAIL_TO']) {
      if (process.env[key]) s = s.replaceAll(process.env[key], '***');
    }
    return s;
  }
  function log(s) {
    const line = clean(`[${beijing(now())}] ${s}`);
    fs.appendFileSync(path.join(dir, day + '.log'), line + '\n');
    print(line);
  }
  let release = acquire(dir);
  // A manual run may hold the lock at 8:47; launchd will not fire again until tomorrow, so wait for it.
  while (!release && scheduled) { await wait(60000); release = acquire(dir); }
  if (!release) { log('已有监测任务在运行，本次跳过。'); return 0; }
  try {
    if (scheduled && covered()) return 0;
    const missing = !fs.existsSync(stateFile);

    const failures = [], previews = [];
    let stopped = false, requested = false;
    function fail(who, reason, action = '下次运行会自动重试。') {
      const msg = `${who}：${reason}${action}`;
      failures.push(msg);
      log(msg);
    }
    async function command(script, ...args) {
      let r;
      try { r = await run(script, args, codeRoot, dataHome); }
      catch (e) { r = { code: 1, stdout: '', stderr: e.message }; }
      if (r.code !== 0 && !(script === 'fetch.js' && [3, 4].includes(r.code))) log(`${script} 退出码 ${r.code}：${(r.stderr || '').trim()}`);
      return r;
    }
    async function fetchX(who, ...args) {
      if (requested) await wait(5000);
      requested = true;
      const r = await command('fetch.js', ...args);
      if (r.code === 3 || r.code === 4) {
        stopped = true;
        fail(who, 'X 登录信息缺失或已失效，本轮监测已停止。', '请对你的 Agent 说“更新 X 登录信息”，它会打开设置页让你重新登录。');
      }
      return r;
    }
    async function send({ subject, text, pdf }, pending) {
      const r = await command('send_email.js', '--subject', subject, '--text', text, ...(pdf ? [pdf] : []), ...(pending ? ['--pending', pending] : []));
      return { ok: r.code === 0 && /^OK:/m.test(r.stdout), unknown: r.code === 4, big: r.code === 5 };
    }
    async function fetchArticle(who, handle, item, articleDir) {
      for (let i = 0; i < 2; i++) {
        const r = await fetchX(who, 'article', handle, item.tweet_id, articleDir);
        if (stopped) return;
        if (r.code !== 0) continue;
        try {
          const report = JSON.parse(r.stdout);
          if (report.warnings.length || report.image_failures !== 0) continue;
          const art = JSON.parse(fs.readFileSync(path.join(articleDir, 'article.json'), 'utf8'));
          if (art.id === item.id && art.title === item.title) return art;
        } catch (_) { /* incomplete capture */ }
      }
      fail(who, '两次都没能完整取得这篇文章和图片。');
    }

    const pendingFiles = (work) => ({ mailFile: path.join(work, 'pending_mail.json'), idsFile: path.join(work, 'pending_ids.json') });

    // Fetch and translate one article.
    async function prepare(handle, item, work) {
      const who = `@${handle}《${String(item.title || item.id).replace(/\s+/g, ' ').slice(0, 100)}》`;
      let reason = '无法读取这篇文章。';
      try {
        if (!/^[\w-]+$/.test(item.id) || !item.tweet_id) throw new Error();
        const dir = path.join(work, item.id);
        if (fs.existsSync(path.join(dir, 'too_big'))) return log(who + ' PDF 超过邮件上限，等人工拆分发送。');
        const art = await fetchArticle(who, handle, item, dir);
        if (!art) return;
        reason = '翻译或审核没有完成。';
        return { who, id: item.id, dir, art, tr: await translate(dir) };
      } catch (e) { log(`${who} 出错：${e.message}`); fail(who, reason); }
    }

    // One PDF and one mail for everything new from this author.
    async function deliver(handle, batch, work) {
      const who = batch.length > 1 ? `@${handle} 的 ${batch.length} 篇新文章` : batch[0].who;
      const { mailFile, idsFile } = pendingFiles(work);
      let reason = '没有生成完整的 PDF。';
      try {
        const pdf = path.join(batch.length > 1 ? work : batch[0].dir, pdfName(batch, day));
        const build = await command('build_pdf.js', '--out', pdf, '--title', `${batch[0].art.author_name || '@' + handle} 新文章`, ...batch.map((x) => x.dir));
        if (build.code !== 0) return fail(who, reason);
        reason = '没能完成 PDF 版面检查。';
        const { problems } = await check(pdf);
        for (const p of problems) log(`${who} 第 ${p.page} 页：${p.problem}`);
        if (problems.length) {
          const pages = [...new Set(problems.map((p) => p.page))].join('、');
          return fail(who, `PDF 第 ${pages} 页有显示问题，已暂停发送。`);
        }
        const mail = batchMail(handle, batch, pdf);
        if (dryRun) { previews.push(mail); return; }
        // Translation takes minutes; the author may have been removed or an article delivered by hand meanwhile.
        const fresh = await command('state.js', 'new', handle, path.join(work, 'list.json'));
        reason = '发信前没能再次核对发送记录。';
        const still = fresh.code === 0 ? JSON.parse(fresh.stdout) : [];
        const left = batch.filter((x) => still.some((y) => y.id === x.id));
        if (!left.length) {
          const authors = await command('state.js', 'authors');
          if (authors.code !== 0) return fail(who, reason);
          if (fresh.code !== 0 && JSON.parse(authors.stdout).includes(handle)) return fail(who, reason);
          return log(who + ' 已取消监测或已发过，不再发送。');
        }
        if (left.length < batch.length) {
          fs.rmSync(mailFile, { force: true }); // an unsent copy would still hold the removed article
          return deliver(handle, left, work);
        }
        reason = '邮件未确认发送成功。';
        fs.writeFileSync(idsFile, JSON.stringify(batch.map((x) => x.id)));
        const sent = await send(mail, mailFile);
        if (sent.unknown) return fail(who, '邮件发出后没有收到确认，你可能已经收到了。', '下次运行会再发一次，收到两封时忽略其中一封即可。');
        if (sent.big) {
          for (const x of batch) fs.writeFileSync(path.join(x.dir, 'too_big'), '');
          return fail(who, 'PDF 超过单封邮件 28 MB 的上限，发不出去。', '请让你的 Agent 拆开发送，之后不再自动重试。');
        }
        if (!sent.ok) return fail(who, reason);
        const mark = await command('state.js', 'mark', handle, ...batch.map((x) => x.id));
        if (mark.code !== 0) {
          stopped = true;
          return fail(who, '邮件已发出，但没能保存发送记录，本轮监测已停止。', '下次运行会自动重试，可能重复发送。');
        }
        fs.rmSync(mailFile, { force: true });
        log(who + ' 已发送并记录。');
      } catch (e) { log(`${who} 出错：${e.message}`); fail(who, reason); }
    }

    async function monitor(handle) {
      const who = '@' + handle;
      if (!/^\w+$/.test(handle)) return fail('监测列表', '作者用户名无效。');
      const work = path.join(workRoot, handle);
      fs.mkdirSync(work, { recursive: true });
      log(`正在检查 ${who}。`);
      const list = await fetchX(who, 'list', handle);
      if (stopped) return;
      if (list.code !== 0) return fail(who, '没能获取文章列表。');
      const articles = JSON.parse(list.stdout);
      if (!Array.isArray(articles) || !articles.length) return fail(who, '文章列表为空，无法确认有没有新文章。');
      const file = path.join(work, 'list.json');
      fs.writeFileSync(file, list.stdout);
      const fresh = await command('state.js', 'new', handle, file);
      if (fresh.code !== 0) return fail(who, '无法核对哪些文章已经发过。');
      const items = JSON.parse(fresh.stdout).sort((a, b) => String(b.published_at).localeCompare(String(a.published_at))); // newest first, as in the PDF
      if (!items.length) log(who + ' 没有新文章。');
      // A mail whose result is unknown must be repeated with exactly the same articles; newer ones go in the next mail.
      const { mailFile, idsFile } = pendingFiles(work);
      let held = fs.existsSync(mailFile) && fs.existsSync(idsFile) ? JSON.parse(fs.readFileSync(idsFile, 'utf8')) : [];
      if (!held.every((id) => items.some((x) => x.id === id))) held = [];
      if (!held.length) fs.rmSync(mailFile, { force: true });
      const groups = [items.filter((x) => held.includes(x.id)), items.filter((x) => !held.includes(x.id))].filter((g) => g.length);
      for (const group of groups) {
        const batch = [];
        for (const item of group) {
          const ready = await prepare(handle, item, work);
          if (stopped) return;
          if (ready) batch.push(ready);
        }
        // An unfinished repeat waits, and so does everything after it.
        if (group[0].id === held[0] && batch.length < group.length) return;
        if (batch.length) await deliver(handle, batch, work);
        if (stopped || fs.existsSync(mailFile)) return;
      }
    }

    const engine = process.env.XAM_ENGINE || 'agent';
    if (engine !== 'cli') {
      fail('每日监测', '每日自动监测需要 Codex 和 Gemini 命令行，请运行 `node scripts/setup.js config` 选择“全自动”。', '');
    } else {
      // Take in what another computer has sent or removed before deciding what is new. A failure is reported by the backup at the end.
      if (!dryRun && !missing) await command('backup.js');
      const authors = missing ? { code: 1 } : await command('state.js', 'authors');
      let handles;
      try { if (authors.code === 0) handles = JSON.parse(authors.stdout); } catch (_) { /* unreadable state */ }
      if (missing) fail('监测列表', '缺少监测记录，本轮监测已停止。', '设置过备份的，请让你的 Agent 运行 node scripts/setup.js restore 恢复。');
      else if (!Array.isArray(handles)) fail('监测列表', '无法读取作者名单。');
      else for (const handle of handles) {
        try { await monitor(handle); }
        catch (_) { fail('@' + handle, '没能读完文章列表。'); }
        if (stopped) break;
      }

      if (!dryRun && !missing) { // also retries a backup that failed last time; it pushes nothing when unchanged
        const backup = await command('backup.js');
        if (backup.code !== 0) fail('发送记录', '备份失败，已发送的邮件和本机记录不受影响。', '下次运行会自动重试备份。');
      }
    }
    if (failures.length) {
      const summary = { subject: `[X 文章监测] 今天有 ${failures.length} 处没完成`, text: failures.join('\n\n') };
      if (dryRun) previews.push(summary);
      else if (!(await send(summary)).ok) log('汇总邮件未能发出，请运行 `node scripts/setup.js config` 检查发信设置。');
    } else if (!dryRun) {
      fs.writeFileSync(success, start.toISOString() + '\n');
    }
    for (const mail of previews) {
      const attachment = mail.pdf ? `\nPDF：${mail.pdf}` : '';
      print(clean(`主题：${mail.subject}\n${mail.text}${attachment}`));
    }
    log(`${dryRun ? '试运行' : '监测'}结束，${failures.length} 处未完成。`);
    return failures.length ? 1 : 0;
  } finally { release(); }
}

module.exports = { runDaily, startedAt };
if (require.main === module) {
  loadEnv();
  const args = process.argv.slice(2);
  if (args.some((x) => !['--dry-run', '--scheduled'].includes(x))) {
    console.error('用法: node scripts/daily.js [--dry-run] [--scheduled]');
    process.exit(1);
  }
  runDaily({ dryRun: args.includes('--dry-run'), scheduled: args.includes('--scheduled') })
    .then((code) => { process.exitCode = code; })
    .catch(() => { console.error('监测无法完成，请检查工作目录和日志目录的读写权限。'); process.exitCode = 1; });
}
