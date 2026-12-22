#!/bin/bash
set -euo pipefail
label=com.x-article-monitor.daily
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"

if [[ ${1:-} == --uninstall ]]; then
  launchctl bootout "$domain/$label" 2>/dev/null || true
  rm -f "$plist"
  echo "已卸载每日监测。"
  exit 0
fi

root=$(cd "$(dirname "$0")/.." && pwd)
node=$(command -v node)
home=$("$node" -e 'require(process.argv[1] + "/scripts/env").loadEnv(); console.log(require(process.argv[1] + "/scripts/paths").paths().home)' "$root")
bin="$(dirname "$node"):$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
logs="$home/logs"
mkdir -p "$(dirname "$plist")" "$logs"
"$node" - "$plist" "$label" "$root" "$node" "$bin" "$home" "$logs/launchd.log" <<'NODE'
const fs = require('fs');
const [plist, label, root, node, path, home, log] = process.argv.slice(2);
// The job's PATH is fixed, so name the very programs that were found and checked right now.
const cli = require(root + '/scripts/cli');
const clis = Object.entries({ CODEX_BIN: cli.codexBin(), AGY_BIN: cli.agyBin() }).filter(([, file]) => file);
const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const string = (s) => `<string>${escape(s)}</string>`;
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${string(label)}
<key>ProgramArguments</key><array>${[node, 'scripts/daily.js', '--scheduled'].map(string).join('')}</array>
<key>WorkingDirectory</key>${string(root)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${string(path)}<key>XAM_HOME</key>${string(home)}${clis.map(([k, file]) => `<key>${k}</key>${string(file)}`).join('')}</dict>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>47</integer></dict>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key>${string(log)}
<key>StandardErrorPath</key>${string(log)}
</dict></plist>
`;
fs.writeFileSync(plist, xml);
NODE
launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
echo "已安装每日监测，每天本机时间 8:47 运行。"
