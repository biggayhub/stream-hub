// Settings and secrets for Stream Hub, kept in its data folder.
// Secrets (GitHub sign-in, recovery password) are encrypted with the OS keyring when it is available.
const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');

const DEFAULTS = {
  streamRoot: '',            // e.g. ~/Desktop/projects/Stream; empty = work it out
  extraRepos: [],            // "owner/repo" of apps added by hand
  backup: {
    obs: true,               // ~/.config/obs-studio
    folders: ['Stingers', 'model'], // relative to the stream folder, or absolute / ~ paths
    skip: [],                // items switched off on the Backups page
    auto: true,              // daily backup while Hub is running
    keep: 7,                 // how many backups to keep online
    last: null,              // ISO time of the last good backup
  },
  updates: { auto: false, checkOnStart: true },
  startAtLogin: true,
  startHidden: true,
};

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  return out;
}

class Store {
  constructor() {
    this.dir = app.getPath('userData');
    this.file = path.join(this.dir, 'settings.json');
    this.secretFile = path.join(this.dir, 'secrets.bin');
    this.data = deepMerge(DEFAULTS, readJson(this.file) || {});
  }

  get() { return this.data; }

  set(patch) {
    this.data = deepMerge(this.data, patch);
    // Arrays are replaced, not merged.
    for (const [k, v] of Object.entries(patch || {})) if (Array.isArray(v)) this.data[k] = v;
    if (patch && patch.backup && Array.isArray(patch.backup.folders)) this.data.backup.folders = patch.backup.folders;
    if (patch && patch.backup && Array.isArray(patch.backup.skip)) this.data.backup.skip = patch.backup.skip;
    this.save();
    return this.data;
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.file, JSON.stringify(this.data, null, 2));
  }

  // { githubToken, githubUser, recoveryPassword }
  getSecrets() {
    let raw;
    this.secretsLocked = false;
    try { raw = JSON.parse(fs.readFileSync(this.secretFile, 'utf8')); } catch { return {}; }
    try {
      const buf = Buffer.from(raw.data, 'base64');
      const text = raw.enc ? safeStorage.decryptString(buf) : buf.toString('utf8');
      return JSON.parse(text) || {};
    } catch {
      // The desktop keyring isn't ready (e.g. right after login). The file is fine; try again later.
      this.secretsLocked = true;
      return {};
    }
  }

  setSecrets(patch) {
    const cur = this.getSecrets();
    // Never overwrite saved sign-ins with a blank copy just because the keyring couldn't unlock them.
    if (this.secretsLocked) throw new Error('Your desktop keyring is locked, so Stream Hub can\'t read its saved sign-in yet. Unlock it (or log out and back in) and try again.');
    const next = { ...cur, ...patch };
    for (const k of Object.keys(next)) if (next[k] == null) delete next[k];
    const text = JSON.stringify(next);
    let enc = false;
    let buf = Buffer.from(text, 'utf8');
    try { if (safeStorage.isEncryptionAvailable()) { buf = safeStorage.encryptString(text); enc = true; } } catch { /* keep plain, file is private */ }
    fs.mkdirSync(this.dir, { recursive: true });
    writeAtomic(this.secretFile, JSON.stringify({ v: 1, enc, data: buf.toString('base64') }), 0o600);
    return next;
  }
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeAtomic(file, text, mode) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

module.exports = { Store, DEFAULTS, readJson, writeAtomic };
