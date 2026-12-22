const fs = require('fs');
const { paths } = require('./paths');

function loadEnv() {
  const file = paths().env;
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z_]\w*)\s*=\s*(.*)$/);
    if (!m || Object.hasOwn(process.env, m[1])) continue;
    const value = m[2].trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    if (value) process.env[m[1]] = value;
  }
}

function withoutSecrets() {
  const env = { ...process.env };
  for (const key of ['X_AUTH_TOKEN', 'X_CT0', 'RESEND_API_KEY', 'MAIL_TO']) delete env[key];
  return env;
}

module.exports = { loadEnv, withoutSecrets };
