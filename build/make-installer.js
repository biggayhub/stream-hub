// Writes dist/Install-Stream-Hub.desktop: a launcher that runs build/installer.sh when double-clicked in Dolphin.
// The script is embedded as base64 so the launcher is one self-contained file.
const fs = require('fs');
const path = require('path');
const script = fs.readFileSync(path.join(__dirname, 'installer.sh'));
const b64 = script.toString('base64');
const desktop = [
  '[Desktop Entry]',
  'Type=Application',
  'Name=Install Stream Hub',
  'Comment=Installs Stream Hub into your Stream folder',
  `Exec=sh -c "echo ${b64} | base64 -d | sh"`,
  'Icon=system-software-install',
  'Terminal=false',
  '',
].join('\n');
const out = path.join(__dirname, '..', 'dist', 'Install-Stream-Hub.desktop');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, desktop, { mode: 0o755 });
console.log(`Wrote ${out} (${desktop.length} bytes)`);
