// Simple log file (data/streamhub.log next to the app on Linux) that also prints to the terminal.
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

let file = null;

function logFile() {
  if (!file) {
    const dir = app.getPath('userData');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    file = path.join(dir, 'streamhub.log');
    // Keep the log small: start fresh when it passes 1 MB.
    try { if (fs.statSync(file).size > 1024 * 1024) fs.writeFileSync(file, ''); } catch { /* new file */ }
  }
  return file;
}

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.map((p) => (typeof p === 'string' ? p : safeJson(p))).join(' ')}`;
  try { process.stdout.write(`${line}\n`); } catch { /* no terminal */ }
  try { fs.appendFileSync(logFile(), `${line}\n`); } catch { /* ignore */ }
}

function safeJson(v) {
  if (v instanceof Error) return `${v.message}\n${v.stack}`;
  try { return JSON.stringify(v); } catch { return String(v); }
}

module.exports = { log, logFile };
