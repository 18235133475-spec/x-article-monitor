// Code and data live apart: the code folder may be replaced by an update, everything the user owns stays in XAM_HOME.
const os = require('os');
const path = require('path');

function paths() {
  const home = process.env.XAM_HOME ? path.resolve(process.env.XAM_HOME) : path.join(os.homedir(), '.x-article-monitor');
  const venv = path.join(home, 'venv');
  return {
    code: path.join(__dirname, '..'),
    home,
    env: path.join(home, '.env'),
    state: path.join(home, 'state', 'authors.json'),
    work: path.join(home, 'work'),
    logs: path.join(home, 'logs'),
    profile: path.join(home, 'reader_profile.md'),
    venv,
    python: process.env.XAM_PYTHON || (process.platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python')),
  };
}

module.exports = { paths };
