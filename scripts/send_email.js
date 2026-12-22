#!/usr/bin/env node
// Exit codes: 2 = not sent, 3 = key missing, 4 = result unknown after retries, 5 = over the size limit.
// --pending <file> keeps the request and its Idempotency-Key on disk until the caller deletes the file, so a
// run interrupted after sending repeats the same request instead of mailing twice (Resend remembers keys for 24 h).
// Usage: node send_email.js --subject "..." --text "正文" <file.pdf> [<file2.pdf> ...]
require('./env').loadEnv();
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const argv = process.argv.slice(2);
let subject, text = '', pending; const files = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--subject') subject = argv[++i]; else if (argv[i] === '--text') text = argv[++i]; else if (argv[i] === '--pending') pending = argv[++i]; else files.push(argv[i]);
}
if (!subject) { console.error('用法: send_email.js --subject S [--text T] <附件>...'); process.exit(1); }
if (!process.env.RESEND_API_KEY) { console.error('缺少 RESEND_API_KEY，请运行 node scripts/setup.js config。'); process.exit(3); }
if (!process.env.MAIL_TO) { console.error('缺少 MAIL_TO，请运行 node scripts/setup.js config。'); process.exit(3); }

(async () => {
  const from = process.env.MAIL_FROM || 'X Articles <onboarding@resend.dev>';
  const LIMIT = 28 * 1024 * 1024; // Resend caps a message at 40 MB after base64 encoding
  const total = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  if (total > LIMIT) { console.error(`ERROR: 附件共 ${(total / 1048576).toFixed(1)} MB，超过单封 28 MB 上限。请拆成多封邮件发送（每封一个或几个 PDF）。`); process.exit(5); }

  const payload = {
    from, to: [process.env.MAIL_TO], subject, text: text || subject,
    attachments: files.map((f) => ({ filename: path.basename(f), content: fs.readFileSync(f).toString('base64') })),
  };
  // A lost response does not tell whether Resend accepted the mail. Repeating the identical request with
  // the same Idempotency-Key is safe: Resend answers with the first result instead of sending again.
  let mail = { key: randomUUID(), body: JSON.stringify(payload) };
  const waiting = pending && fs.existsSync(pending) && Date.now() - fs.statSync(pending).mtimeMs < 23 * 3600000 ? JSON.parse(fs.readFileSync(pending, 'utf8')) : null;
  // The user has changed the address since: send to the new one, never again to the old one.
  if (waiting && JSON.parse(waiting.body).to[0] === process.env.MAIL_TO) mail = waiting;
  else if (pending) {
    fs.writeFileSync(pending + '.tmp', JSON.stringify(mail));
    fs.renameSync(pending + '.tmp', pending);
  }
  const request = {
    method: 'POST', body: mail.body,
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': mail.key },
  };
  let res, unsure = false;
  for (const delay of [0, 5000, 20000, 60000]) {
    await new Promise((r) => setTimeout(r, delay));
    try { res = await fetch('https://api.resend.com/emails', { ...request, signal: AbortSignal.timeout(180000) }); }
    catch (_) { res = null; unsure = true; continue; }
    if (res.status < 500 && res.status !== 409) break; // 409: the first request is still being processed
    unsure = true;
  }
  if (!res?.ok && unsure) { console.error('ERROR: 没有收到发信结果，邮件可能已发出，也可能没有。'); process.exitCode = 4; return; }
  if (!res.ok && pending) fs.rmSync(pending, { force: true }); // refused: the next attempt starts afresh
  if (!res.ok) { console.error('ERROR: 邮件发送失败，HTTP ' + res.status); process.exitCode = 2; return; }
  console.log(`OK: 已发送到 ${process.env.MAIL_TO}（${files.length} 个附件，${(total / 1048576).toFixed(1)} MB）`);
})().catch(() => { console.error('ERROR: 邮件发送失败，请检查附件和网络连接。'); process.exitCode = 2; });
