// Where the Codex and Gemini (agy) command-line programs are: the setting, then ~/.local/bin, then PATH.
const fs = require('fs');
const os = require('os');
const path = require('path');

function findCli(name, setting) {
  if (process.env[setting]) return process.env[setting];
  const exe = process.platform === 'win32' ? [name + '.exe', name + '.cmd'] : [name];
  const dirs = [path.join(os.homedir(), '.local/bin'), ...(process.env.PATH || '').split(path.delimiter).filter(Boolean)];
  for (const dir of dirs) for (const file of exe) if (fs.existsSync(path.join(dir, file))) return path.join(dir, file);
  return null;
}

module.exports = { codexBin: () => findCli('codex', 'CODEX_BIN'), agyBin: () => findCli('agy', 'AGY_BIN') };
