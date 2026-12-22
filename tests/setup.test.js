const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sandbox } = require('./fixture');

test('setup status 只说填了没有，不输出任何密钥或邮箱', (t) => {
  sandbox(t);
  fs.mkdirSync(process.env.XAM_HOME, { recursive: true });
  const secrets = { X_AUTH_TOKEN: 'a'.repeat(40), X_CT0: 'b'.repeat(160), RESEND_API_KEY: 're_secret123', MAIL_TO: 'me@example.com' };
  fs.writeFileSync(path.join(process.env.XAM_HOME, '.env'), Object.entries(secrets).map(([k, v]) => `${k}=${v}`).join('\n'));
  const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/setup.js'), 'status'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  for (const v of Object.values(secrets)) assert.ok(!r.stdout.includes(v));
  const s = JSON.parse(r.stdout);
  assert.deepEqual(s.filled, { X_AUTH_TOKEN: true, X_CT0: true, RESEND_API_KEY: true, MAIL_TO: true, XAM_BACKUP_REPO: false });
  assert.equal(s.engine, 'agent');
});
