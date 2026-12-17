// Encrypted backups to a private GitHub repo (stream-backups), and restore from them.
//
// Each backup is one GitHub release (tag backup-YYYYMMDD-HHMMSS) whose files are:
//   backup.json            what is in the backup (names, sizes, where things go back to); no secrets
//   <item>.shb.pNNNN       one encrypted archive per item (see vault.js), uploaded in 8 MB pieces
// Items that haven't changed since the last backup point at the earlier release instead of uploading again.
// Big asset folders (Stingers, model) are split per file/subfolder, so changing one file re-uploads only that one.
// Uploads retry each piece and, if the connection keeps failing, pause and resume next time where they stopped.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vault = require('./vault');
const { expandHome } = require('./apps');

const REPO_NAME = 'stream-backups';
const PIECE = 4 * 1024 * 1024; // small pieces so a slow or flaky connection only ever redoes a few MB
const MAX_ASSETS = 950;          // GitHub allows about 1000 files per release
const GROUP_MIN = 5 * 1024 * 1024; // files/subfolders bigger than this get their own archive
const TAG_PREFIX = 'backup-';

// Never worth backing up: browser-engine caches and crash dumps, anywhere inside an app's data or OBS.
// A name without "/" matches at any depth; one with "/" is a path from the top of the backed-up folder.
const GENERIC_EXCLUDES = ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache',
  'ShaderCache', 'Shared Dictionary', 'blob_storage', 'Service Worker', 'Crashpad', 'crashpad', 'Crash Reports', '*.log', '*.log.old', '*.tmp'];
const OBS_EXCLUDES = ['logs', 'crashes', 'profiler_data', 'updates', 'plugin_config/obs-browser', '*.bak'];

function globRe(p) { return new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`); }
// True if relative path `rel` (a/b/c) is excluded by any pattern.
function isExcluded(rel, patterns) {
  const parts = rel.split('/');
  for (const p of patterns) {
    if (p.includes('/')) { if (rel === p || rel.startsWith(`${p}/`)) return true; continue; }
    const re = globRe(p);
    if (parts.some((x) => re.test(x))) return true;
  }
  return false;
}

function obsConfigDir() {
  const native = path.join(os.homedir(), '.config', 'obs-studio');
  const flatpak = path.join(os.homedir(), '.var', 'app', 'com.obsproject.Studio', 'config', 'obs-studio');
  if (fs.existsSync(native)) return { dir: native, token: '~/.config/obs-studio' };
  if (fs.existsSync(flatpak)) return { dir: flatpak, token: '~/.var/app/com.obsproject.Studio/config/obs-studio' };
  return { dir: native, token: '~/.config/obs-studio' };
}

// Paths are saved as tokens so a restore works even if the user name or Stream folder changes:
//   ~/...            home folder        @stream/...   the Stream folder        @tools/...   Stream/Tools
function toToken(abs, ctx) {
  const rel = (base, prefix) => { const r = path.relative(base, abs); return r && !r.startsWith('..') && !path.isAbsolute(r) ? `${prefix}/${r}` : null; };
  return rel(ctx.toolsDir, '@tools') || rel(ctx.streamRoot, '@stream') || rel(os.homedir(), '~') || abs;
}
function fromToken(tok, ctx) {
  if (tok.startsWith('@tools/')) return path.join(ctx.toolsDir, tok.slice(7));
  if (tok.startsWith('@stream/')) return path.join(ctx.streamRoot, tok.slice(8));
  return expandHome(tok);
}

function homeToken(abs) {
  const r = path.relative(os.homedir(), abs);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? `~/${r}` : abs;
}

function itemKey(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'item'; }

// A quick fingerprint of a folder (names, sizes, modified times) to tell if it changed.
function fingerprint(dir, excludes = [], entries = null) {
  const h = crypto.createHash('sha256');
  let bytes = 0; let files = 0;
  const skip = (rel) => isExcluded(rel, excludes);
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(r)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, r);
      else {
        let st; try { st = fs.lstatSync(p); } catch { continue; }
        h.update(`${r}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
        bytes += st.size; files += 1;
      }
    }
  };
  if (entries) {
    for (const e of [...entries].sort()) {
      const p = path.join(dir, e);
      if (skip(e)) continue;
      let st; try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, e);
      else { h.update(`${e}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`); bytes += st.size; files += 1; }
    }
  } else walk(dir, '');
  return { hash: h.digest('hex').slice(0, 32), bytes, files };
}

function shortHash(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 10); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class Cancelled extends Error { constructor() { super('Backup cancelled'); this.cancelled = true; } }
class PausedByUser extends Error { constructor() { super('Paused by you'); this.userPaused = true; } }

// Splits a folder's top-level entries into groups: each big file or subfolder alone, small ones together.
function folderGroups(dir) {
  let names;
  try { names = fs.readdirSync(dir).sort(); } catch { return []; }
  const big = []; const small = [];
  for (const n of names) {
    const fp = fingerprint(dir, [], [n]);
    (fp.bytes >= GROUP_MIN ? big : small).push(n);
  }
  const groups = big.map((n) => ({ id: shortHash(n), entries: [n] }));
  if (small.length) groups.push({ id: 'small', entries: small });
  return groups;
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}
function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 90) return 'about a minute left';
  if (sec < 3600) return `about ${Math.round(sec / 60)} min left`;
  const h = Math.floor(sec / 3600); const m = Math.round((sec % 3600) / 60);
  return `about ${h} h ${m ? `${m} min ` : ''}left`;
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class Backups {
  constructor({ gh, apps, store, ctx, cacheDir, log, version }) {
    this.gh = gh; this.apps = apps; this.store = store; this.ctx = ctx; this.cacheDir = cacheDir; this.log = log; this.version = version;
    this.busy = false;
    // Keep trying for about half an hour before pausing; a slow connection often comes back.
    this.retryDelays = [5000, 15000, 30000, 60000, 120000, 300000, 300000, 600000];
    this.cancelled = false;
    this.currentReq = null;
    this.wake = null;
    this.piece = PIECE;
  }

  repo() {
    const login = this.store.getSecrets().githubUser;
    if (!login) throw new Error('Sign in to GitHub first');
    return `${login}/${REPO_NAME}`;
  }

  async ensureRepo() {
    const full = this.repo();
    const r = await this.gh.getRepo(full);
    if (r) {
      if (!r.private) throw new Error(`${full} is public. Make it private on GitHub before backing up.`);
      if (!r.size) await this.gh.ensureFirstCommit(full);
      return full;
    }
    await this.gh.createPrivateRepo(REPO_NAME, 'Encrypted Stream Hub backups (do not make public)');
    await this.gh.ensureFirstCommit(full).catch((e) => this.log('Could not add a first commit:', e.message));
    return full;
  }

  // What would be backed up right now. Asset folders are split into groups (see folderGroups).
  plan({ split = true } = {}) {
    const ctx = this.ctx();
    const s = this.store.get().backup;
    const items = [];
    for (const a of this.apps.installed()) {
      // Never back up Stream Hub's own data: it holds the GitHub sign-in and the recovery password.
      if (a.id === 'stream-hub') continue;
      for (const d of a.data || []) {
        const abs = d.startsWith('~') || path.isAbsolute(d) ? expandHome(d) : path.join(a.dir, d);
        const own = Array.isArray(a.backupExclude) ? a.backupExclude : (a.backupExclude ? [a.backupExclude] : []);
        items.push({ key: itemKey(`app-${a.id}-${d}`), label: `${a.name}${a.data.length > 1 ? ` (${d})` : ''}`, kind: 'app', appId: a.id, src: abs, restoreTo: toToken(abs, ctx), exists: fs.existsSync(abs), excludes: [...GENERIC_EXCLUDES, ...own] });
      }
    }
    if (s.obs) {
      const o = obsConfigDir();
      items.push({ key: 'obs', label: 'OBS settings, scenes and profiles', kind: 'obs', src: o.dir, restoreTo: o.token, exists: fs.existsSync(o.dir), excludes: [...GENERIC_EXCLUDES, ...OBS_EXCLUDES] });
    }
    for (const f of s.folders || []) {
      const abs = f.startsWith('~') || path.isAbsolute(f) ? expandHome(f) : path.join(ctx.streamRoot, f);
      const base = { label: path.basename(abs), kind: 'folder', src: abs, restoreTo: toToken(abs, ctx), exists: fs.existsSync(abs), excludes: [], folder: f };
      const key = itemKey(`folder-${f}`);
      if (!split || !base.exists) { items.push({ ...base, key }); continue; }
      const groups = folderGroups(abs);
      if (!groups.length) { items.push({ ...base, key, entries: [] }); continue; }
      for (const g of groups) items.push({ ...base, key: `${key}-${g.id}`, group: key, entries: g.entries });
    }
    const skipped = new Set(s.skip || []);
    return items.map((it) => ({ ...it, skipped: skipped.has(it.group || it.key) }));
  }

  // One row per thing (folders not split), with sizes, for the Backups page.
  planWithSizes() {
    return this.plan({ split: false }).map((it) => ({ ...it, ...(it.exists ? fingerprint(it.src, it.excludes) : { bytes: 0, files: 0 }) }));
  }

  // ---------- list ----------
  async list() {
    const full = this.repo();
    if (!(await this.gh.getRepo(full))) return [];
    const rels = (await this.gh.listReleases(full)).filter((r) => r.tag_name.startsWith(TAG_PREFIX) && !r.draft);
    return rels.map((r) => ({
      tag: r.tag_name, name: r.name, created: r.created_at,
      size: r.assets.reduce((s, a) => s + a.size, 0),
      host: (r.body.match(/Computer: (.+)/) || [])[1] || '',
      complete: r.assets.some((a) => a.name === 'backup.json'),
    })).filter((b) => b.complete).sort((a, b) => (a.tag < b.tag ? 1 : -1));
  }

  async readManifest(full, tag) {
    const rels = await this.gh.listReleases(full);
    const rel = rels.find((r) => r.tag_name === tag);
    if (!rel) throw new Error(`Backup ${tag} not found`);
    const a = rel.assets.find((x) => x.name === 'backup.json');
    if (!a) throw new Error(`Backup ${tag} is incomplete`);
    return { manifest: JSON.parse(await this.gh.assetText(a)), rels };
  }

  async details(tag) {
    const { manifest } = await this.readManifest(this.repo(), tag);
    return manifest;
  }

  // ---------- paused backups ----------
  pendingFile() { return path.join(this.cacheDir(), 'pending-backup.json'); }
  readPending() { try { return JSON.parse(fs.readFileSync(this.pendingFile(), 'utf8')); } catch { return null; } }
  savePending(p) { fs.mkdirSync(this.cacheDir(), { recursive: true }); fs.writeFileSync(this.pendingFile(), JSON.stringify(p, null, 2), { mode: 0o600 }); }
  clearPending() {
    try { fs.unlinkSync(this.pendingFile()); } catch { /* none */ }
    fs.rmSync(path.join(this.cacheDir(), 'work'), { recursive: true, force: true });
  }
  pendingInfo() {
    const p = this.readPending();
    if (!p) return null;
    const total = p.items.reduce((s, i) => s + (i.reuse ? 0 : (i.size || 0)), 0);
    const done = p.items.reduce((s, i) => s + (i.reuse ? 0 : (i.uploaded || 0)), 0);
    return { tag: p.tag, started: p.started, total, done, reason: p.reason || '', held: !!p.held };
  }

  // Uploads one piece, retrying with growing waits. Throws only after every retry failed.
  // Sleeps, but wakes straight away if the backup is cancelled.
  wait(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.wake = null; resolve(); }, ms);
      this.wake = () => { clearTimeout(t); this.wake = null; resolve(); };
    });
  }
  checkCancel() {
    if (this.cancelled) throw new Cancelled();
    if (this.pausing) throw new PausedByUser();
  }

  // Stops a running backup but keeps what's uploaded. It waits until you press Continue.
  pause() {
    if (!this.busy) {
      const p = this.readPending();
      if (p) { p.held = true; p.reason = 'Paused by you'; this.savePending(p); }
      return { running: false };
    }
    this.pausing = true;
    if (this.currentReq) this.currentReq.destroy(new PausedByUser());
    if (this.wake) this.wake();
    return { running: true };
  }

  // Stops a running backup, or throws away a paused one. Nothing that's already finished is touched.
  async cancel() {
    if (this.busy) {
      this.cancelled = true;
      if (this.currentReq) this.currentReq.destroy(new Cancelled());
      if (this.wake) this.wake();
      return { running: true };
    }
    await this.discardPending();
    return { running: false };
  }
  async discardPending() {
    const p = this.readPending();
    if (p) {
      try {
        const rel = await this.gh.getRelease(p.repo, p.releaseId);
        if (rel && rel.draft) await this.gh.deleteRelease(p.repo, rel);
      } catch (e) { this.log('Could not remove the unfinished backup:', e.message); }
    }
    this.clearPending();
    this.store.set({ backup: { lastResult: { ok: false, at: new Date().toISOString(), error: 'Backup cancelled', paused: false, cancelled: true, uploaded: null, items: null } } });
  }

  // A paused backup was planned earlier. Bring it in line with what's set up now: items switched off
  // or gone are dropped, items whose exclude rules changed are redone, new items are added.
  async reconcile(pending, release, full) {
    const now = new Map(this.plan().filter((i) => i.exists && !i.skipped).map((i) => [i.key, i]));
    const work = path.join(this.cacheDir(), 'work');
    const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
    let rel = null;
    const dropPieces = async (key) => {
      rel = rel || await this.gh.getRelease(full, release.id);
      for (const a of (rel ? rel.assets : []).filter((x) => x.name.startsWith(`${key}.shb.`))) await this.gh.deleteAsset(full, a.id).catch(() => {});
      fs.rmSync(path.join(work, `${key}.shb`), { force: true });
    };
    const items = [];
    let changed = false;
    for (const it of pending.items) {
      const p = now.get(it.key);
      now.delete(it.key);
      if (!p) { if (!it.reuse) await dropPieces(it.key); changed = true; this.log(`Paused backup: dropped ${it.label}`); continue; }
      if (!same(p.excludes, it.excludes) || !same(p.entries, it.entryNames)) {
        if (!it.reuse) await dropPieces(it.key);
        const fp = fingerprint(p.src, p.excludes, p.entries);
        Object.assign(it, { src: p.src, excludes: p.excludes, entryNames: p.entries || null, entries: p.entries ? p.entries.length : null,
          fingerprint: fp.hash, bytes: fp.bytes, files: fp.files, reuse: null, size: 0, parts: [], uploaded: 0, done: false });
        changed = true; this.log(`Paused backup: ${it.label} changed, redoing it`);
      }
      items.push(it);
    }
    for (const p of now.values()) {
      const fp = fingerprint(p.src, p.excludes, p.entries);
      items.push({ key: p.key, label: p.label, kind: p.kind, appId: p.appId || null, group: p.group || null, entries: p.entries ? p.entries.length : null,
        restoreTo: p.restoreTo, src: p.src, excludes: p.excludes, entryNames: p.entries || null, fingerprint: fp.hash, bytes: fp.bytes, files: fp.files, reuse: null });
      changed = true; this.log(`Paused backup: added ${p.label}`);
    }
    if (changed) { pending.items = items; this.savePending(pending); }
    return changed;
  }

  async uploadPiece(release, name, file, start, end, onSent) {
    let lastErr;
    for (let attempt = 0; attempt <= this.retryDelays.length; attempt++) {
      this.checkCancel();
      try {
        // A piece cut off earlier may be left on GitHub half-uploaded; remove it first.
        const fresh = await this.gh.getRelease(release.full, release.id);
        const stale = fresh && fresh.assets.find((a) => a.name === name);
        if (stale) {
          if (stale.state === 'uploaded' && stale.size === end - start + 1) return;
          await this.gh.deleteAsset(release.full, stale.id);
        }
        await this.gh.uploadAsset(release, name, file, { start, end, onProgress: onSent, idleTimeout: 120000, onRequest: (r) => { this.currentReq = r; } });
        this.currentReq = null;
        return;
      } catch (e) {
        this.currentReq = null;
        this.checkCancel();
        lastErr = e;
        if (e.status === 401 || e.status === 403 || e.status === 404) throw e;
        if (attempt < this.retryDelays.length) {
          this.log(`Upload of ${name} failed (${e.message}); retrying in ${this.retryDelays[attempt] / 1000}s`);
          onSent(0, null, `Connection problem, trying again in ${Math.round(this.retryDelays[attempt] / 1000)} s`);
          await this.wait(this.retryDelays[attempt]);
          this.checkCancel();
        }
      }
    }
    throw lastErr;
  }

  // ---------- back up ----------
  async run(onProgress = () => {}) {
    if (this.busy) throw new Error('A backup or restore is already running');
    const password = this.store.getSecrets().recoveryPassword;
    if (!password) throw new Error('Set a recovery password first');
    this.busy = true;
    this.cancelled = false;
    this.pausing = false;
    const work = path.join(this.cacheDir(), 'work');
    fs.mkdirSync(work, { recursive: true });
    let full;
    try {
      full = await this.ensureRepo();
      let pending = this.readPending();
      let release = null;
      let rels = await this.gh.listReleases(full);

      // Carry on with a backup that was paused, if it's still there and fairly recent.
      if (pending && (pending.repo !== full || Date.now() - Date.parse(pending.started) > 7 * 86400000 || !vault.verifyKeyCheck(password, pending.keycheck))) {
        const old = rels.find((r) => r.id === pending.releaseId);
        if (old && old.draft) await this.gh.deleteRelease(full, old).catch(() => {});
        this.clearPending(); fs.mkdirSync(work, { recursive: true }); pending = null;
      }
      if (pending) {
        release = rels.find((r) => r.id === pending.releaseId && r.draft) || null;
        if (!release) { this.clearPending(); fs.mkdirSync(work, { recursive: true }); pending = null; }
        else {
          this.log(`Resuming paused backup ${pending.tag}`);
          if (pending.held) { delete pending.held; this.savePending(pending); }
          onProgress({ text: 'Checking what changed', pct: 0 });
          release.full = full;
          await this.reconcile(pending, release, full);
        }
      }

      if (!pending) {
        onProgress({ text: 'Checking what changed', pct: 0 });
        const prevRel = rels.filter((r) => r.tag_name.startsWith(TAG_PREFIX) && !r.draft && r.assets.some((a) => a.name === 'backup.json'))
          .sort((a, b) => (a.tag_name < b.tag_name ? 1 : -1))[0];
        let prev = null;
        if (prevRel) {
          try { prev = JSON.parse(await this.gh.assetText(prevRel.assets.find((a) => a.name === 'backup.json'))); } catch { prev = null; }
          if (prev && !vault.verifyKeyCheck(password, prev.keycheck)) prev = null; // reuse only with the same password
        }
        const tag = `${TAG_PREFIX}${stampNow()}`;
        release = await this.gh.createRelease(full, tag, `Backup ${new Date().toLocaleString()}`, `Encrypted Stream Hub backup.\nComputer: ${os.hostname()}`, true);
        const items = [];
        for (const it of this.plan().filter((i) => i.exists && !i.skipped)) {
          const fp = fingerprint(it.src, it.excludes, it.entries);
          const old = prev && prev.items.find((p) => p.key === it.key && p.fingerprint === fp.hash);
          const oldRel = old && rels.find((r) => r.tag_name === old.tag);
          const reusable = old && oldRel && old.parts.every((p) => oldRel.assets.some((a) => a.name === p));
          items.push({
            key: it.key, label: it.label, kind: it.kind, appId: it.appId || null, group: it.group || null, entries: it.entries ? it.entries.length : null,
            restoreTo: it.restoreTo, src: it.src, excludes: it.excludes, entryNames: it.entries || null,
            fingerprint: fp.hash, bytes: fp.bytes, files: fp.files,
            reuse: reusable ? { tag: old.tag, parts: old.parts, size: old.size } : null,
          });
        }
        const s = this.store.get();
        pending = {
          repo: full, releaseId: release.id, tag, started: new Date().toISOString(), host: os.hostname(),
          keycheck: (prev && prev.keycheck && prev.keycheck.logN) ? prev.keycheck : vault.makeKeyCheck(password),
          settings: { streamRoot: homeToken(this.ctx().streamRoot), backup: { obs: s.backup.obs, folders: s.backup.folders, keep: s.backup.keep, auto: s.backup.auto }, extraRepos: s.extraRepos },
          apps: this.apps.installed().filter((a) => a.id !== 'stream-hub').map((a) => ({ id: a.id, name: a.name, repo: a.repo, version: a.installedVersion, folder: a.folder })),
          items,
        };
        this.savePending(pending);
      }
      release.full = full;

      // Encrypt everything that changed (kept on disk so a paused backup can resume without redoing it).
      const todo = pending.items.filter((i) => !i.reuse);
      let k = 0;
      for (const it of todo) {
        k += 1;
        this.checkCancel();
        const file = path.join(work, `${it.key}.shb`);
        // Already fully uploaded in an earlier try: leave it alone (its local copy was deleted on purpose).
        if (it.done || (it.size && pending.piece && it.parts && it.parts.length === Math.max(1, Math.ceil(it.size / pending.piece)))) { it.done = true; continue; }
        if (it.size && fs.existsSync(file) && fs.statSync(file).size === it.size) continue;
        // Re-encrypting gives different bytes, so pieces uploaded from an earlier attempt can't be kept.
        if (it.parts && it.parts.length) {
          const rel = await this.gh.getRelease(full, release.id);
          for (const a of (rel ? rel.assets : []).filter((x) => x.name.startsWith(`${it.key}.shb.`))) await this.gh.deleteAsset(full, a.id);
        }
        onProgress({ text: `Encrypting ${it.label} (${k} of ${todo.length})`, pct: 0 });
        it.size = await vault.packEncrypted(it.src, file, password, { excludes: it.excludes, entries: it.entryNames || undefined });
        it.uploaded = 0;
        it.parts = [];
        this.savePending(pending);
      }
      // Piece size: 8 MB normally, bigger for very large backups so they fit GitHub's ~1000 files per release.
      if (!pending.piece) {
        const totalSize = todo.reduce((s, i) => s + i.size, 0);
        pending.piece = Math.max(this.piece, Math.ceil(totalSize / (MAX_ASSETS - todo.length - 10)));
        if (pending.piece > 1900 * 1024 * 1024) throw new Error(`This backup is too big for GitHub (${fmtBytes(totalSize)}). Remove a large folder from the backup list.`);
        this.savePending(pending);
      }
      const piece = pending.piece;

      // Upload in pieces, saving progress after each one.
      const total = todo.reduce((s, i) => s + i.size, 0);
      const startedDone = todo.reduce((s, i) => s + (i.uploaded || 0), 0);
      const t0 = Date.now();
      let done = startedDone;
      for (const it of todo) {
        if (it.done) continue;
        const file = path.join(work, `${it.key}.shb`);
        const count = Math.max(1, Math.ceil(it.size / piece));
        it.parts = it.parts || [];
        for (let i = 0; i < count; i++) {
          const name = `${it.key}.shb.p${String(i + 1).padStart(4, '0')}`;
          if (it.parts.includes(name)) continue;
          const start = i * piece;
          const end = Math.min(it.size, start + piece) - 1;
          await this.uploadPiece(release, name, file, start, end, (sent, _t, note) => {
            const now = done + sent;
            const rate = (now - startedDone) / Math.max(1, (Date.now() - t0) / 1000);
            const eta = rate > 0 ? (total - now) / rate : NaN;
            onProgress({ text: note || `Uploading ${it.label} · ${fmtBytes(now)} of ${fmtBytes(total)}${Date.now() - t0 > 15000 ? ` · ${fmtEta(eta)}` : ''}`, pct: total ? now / total : 1 });
          });
          done += end - start + 1;
          it.parts.push(name);
          it.uploaded = (it.uploaded || 0) + (end - start + 1);
          this.savePending(pending);
        }
        it.done = true;
        this.savePending(pending);
        fs.rmSync(file, { force: true });
      }

      // Finish: write the list of contents and publish the release.
      const manifest = {
        format: 2, created: pending.started, host: pending.host, hub: this.version, keycheck: pending.keycheck,
        settings: pending.settings, apps: pending.apps,
        items: pending.items.map((i) => ({
          key: i.key, label: i.label, kind: i.kind, appId: i.appId, group: i.group, entries: i.entries, restoreTo: i.restoreTo,
          fingerprint: i.fingerprint, bytes: i.bytes, files: i.files,
          size: i.reuse ? i.reuse.size : i.size, parts: i.reuse ? i.reuse.parts : i.parts, tag: i.reuse ? i.reuse.tag : pending.tag,
        })),
      };
      onProgress({ text: 'Finishing', pct: 1 });
      // A copy from an earlier try (or one whose reply got lost) may already be there; GitHub refuses
      // a second asset with the same name, so replace it.
      await this.withRetry(async () => {
        const rel = await this.gh.getRelease(full, release.id);
        for (const a of (rel ? rel.assets : []).filter((x) => x.name === 'backup.json')) await this.gh.deleteAsset(full, a.id);
        await this.gh.uploadText(release, 'backup.json', JSON.stringify(manifest, null, 2));
      });
      await this.withRetry(() => this.gh.updateRelease(full, release.id, { draft: false, make_latest: 'false' }));
      this.clearPending();
      this.store.set({ backup: { last: new Date().toISOString(), lastResult: { ok: true, at: new Date().toISOString(), uploaded: total, items: manifest.items.length, error: null, paused: false } } });
      onProgress({ text: 'Cleaning up old backups', pct: 1 });
      await this.prune(full).catch((e) => this.log('Prune failed:', e.message));
      return { tag: pending.tag, items: manifest.items.length, uploaded: total };
    } catch (e) {
      if (e.cancelled || this.cancelled) {
        await this.discardPending();
        throw new Cancelled();
      }
      // Keep what's uploaded so far; the next backup carries on from here.
      const byUser = !!(e.userPaused || this.pausing);
      const p = this.readPending();
      if (p) { p.reason = byUser ? 'Paused by you' : e.message; if (byUser) p.held = true; this.savePending(p); }
      this.store.set({ backup: { lastResult: { ok: false, at: new Date().toISOString(), error: byUser ? 'Paused by you' : e.message, paused: !!p, userPaused: byUser, uploaded: null, items: null } } });
      if (byUser) throw new PausedByUser();
      throw e;
    } finally {
      this.busy = false;
      this.cancelled = false;
      this.pausing = false;
      this.currentReq = null;
    }
  }

  async withRetry(fn) {
    let last;
    for (let i = 0; i < 4; i++) {
      try { return await fn(); } catch (e) { last = e; if (e.status === 401 || e.status === 403) throw e; await sleep(this.retryDelays[i] || 5000); }
    }
    throw last;
  }

  // Keeps the newest N backups, plus any older release that a kept backup still points at.
  async prune(full) {
    const keep = Math.max(1, Number(this.store.get().backup.keep) || 7);
    const rels = (await this.gh.listReleases(full)).filter((r) => r.tag_name.startsWith(TAG_PREFIX));
    // Drafts are unfinished backups; leave the one that's paused, remove others older than a week.
    const pending = this.readPending();
    const weekAgo = Date.now() - 7 * 86400000;
    for (const r of rels.filter((x) => x.draft && Date.parse(x.created_at) < weekAgo && (!pending || pending.releaseId !== x.id))) await this.gh.deleteRelease(full, r).catch(() => {});
    const done = rels.filter((r) => !r.draft && r.assets.some((a) => a.name === 'backup.json')).sort((a, b) => (a.tag_name < b.tag_name ? 1 : -1));
    const kept = done.slice(0, keep);
    const needed = new Set(kept.map((r) => r.tag_name));
    for (const r of kept) {
      try {
        const m = JSON.parse(await this.gh.assetText(r.assets.find((a) => a.name === 'backup.json')));
        for (const it of m.items) needed.add(it.tag);
      } catch { /* keep going */ }
    }
    for (const r of done.slice(keep)) {
      if (needed.has(r.tag_name)) continue;
      this.log(`Removing old backup ${r.tag_name}`);
      await this.gh.deleteRelease(full, r);
    }
  }

  // ---------- restore ----------
  checkPassword(manifest, password) { return vault.verifyKeyCheck(password, manifest.keycheck); }

  async downloadWithRetry(asset, dest, onProg) {
    if (fs.existsSync(dest) && fs.statSync(dest).size === asset.size) return dest;
    let last;
    for (let i = 0; i <= this.retryDelays.length; i++) {
      try { return await this.gh.downloadAsset(asset, dest, onProg); } catch (e) {
        last = e;
        if (e.status === 401 || e.status === 403 || e.status === 404) throw e;
        if (i < this.retryDelays.length) await sleep(this.retryDelays[i]);
      }
    }
    throw last;
  }

  // keys: which items to restore (all if empty). Apps in the backup are installed first if missing.
  async restore(tag, password, keys, onProgress = () => {}) {
    if (this.busy) throw new Error('A backup or restore is already running');
    this.busy = true;
    const full = this.repo();
    const work = path.join(this.cacheDir(), 'restore');
    fs.mkdirSync(work, { recursive: true });
    const report = [];
    try {
      const { manifest, rels } = await this.readManifest(full, tag);
      if (!vault.verifyKeyCheck(password, manifest.keycheck)) throw new Error('That recovery password does not match this backup');
      const items = manifest.items.filter((i) => !keys || !keys.length || keys.includes(i.key) || (i.group && keys.includes(i.group)));
      const stamp = stampNow();

      // 1. Put back Hub's own choices (stream folder, which folders to back up) on a fresh install.
      if (manifest.settings && !this.store.get().backup.last) {
        this.store.set({ backup: { ...manifest.settings.backup }, extraRepos: manifest.settings.extraRepos || [] });
        if (!this.store.get().streamRoot && manifest.settings.streamRoot) this.store.set({ streamRoot: manifest.settings.streamRoot });
      }
      const ctx = this.ctx();

      // 2. Reinstall apps that aren't here.
      const appIds = [...new Set(items.filter((i) => i.kind === 'app').map((i) => i.appId))];
      for (const id of appIds) {
        if (this.apps.findInstalled(id)) continue;
        onProgress({ text: `Installing ${id}` });
        try { await this.apps.install(id, (p) => onProgress({ text: p.text, pct: p.pct })); report.push({ label: id, ok: true, note: 'installed' }); }
        catch (e) { report.push({ label: id, ok: false, note: e.message }); }
      }

      // 3. Restore each item. Pieces of one folder go back into the same folder.
      const groupsSeen = new Map(); // group -> { moved, failed }
      let n = 0;
      for (const it of items) {
        n += 1;
        const label = `${it.label} (${n}/${items.length})`;
        const target = fromToken(it.restoreTo, ctx);
        try {
          const rel = rels.find((r) => r.tag_name === it.tag);
          if (!rel) throw new Error('its files are missing from GitHub');
          const parts = [];
          for (const p of it.parts) {
            const asset = rel.assets.find((a) => a.name === p);
            if (!asset) throw new Error(`file ${p} is missing`);
            const dest = path.join(work, p);
            await this.downloadWithRetry(asset, dest, (got, tot) => onProgress({ text: `Downloading ${label}`, pct: tot ? got / tot : 0 }));
            parts.push(dest);
          }
          onProgress({ text: `Decrypting ${label}` });
          const tgz = path.join(work, `${it.key}.tar.gz`);
          await vault.decryptParts(parts, password, tgz);
          parts.forEach((p) => fs.rmSync(p, { force: true }));
          onProgress({ text: `Restoring ${label}` });

          if (it.group) {
            let g = groupsSeen.get(it.group);
            if (!g) {
              g = { moved: null };
              if (fs.existsSync(target)) { g.moved = `${target}.before-restore-${stamp}`; fs.renameSync(target, g.moved); }
              fs.mkdirSync(target, { recursive: true });
              groupsSeen.set(it.group, g);
            }
            await vault.unpackInto(tgz, target);
            fs.rmSync(tgz, { force: true });
            report.push({ label: `${it.label} (${it.entries || 1} item${it.entries === 1 ? '' : 's'})`, ok: true, note: g.moved ? `old copy kept as ${path.basename(g.moved)}` : 'restored' });
            continue;
          }

          const parent = path.dirname(target);
          const tmp = path.join(parent, `.streamhub-restore-${stamp}-${it.key}`);
          const top = await vault.unpack(tgz, tmp);
          fs.rmSync(tgz, { force: true });
          let moved = null;
          if (fs.existsSync(target)) {
            moved = `${target}.before-restore-${stamp}`;
            fs.renameSync(target, moved);
          }
          fs.renameSync(path.join(tmp, top), target);
          fs.rmSync(tmp, { recursive: true, force: true });
          report.push({ label: it.label, ok: true, note: moved ? `old copy kept as ${path.basename(moved)}` : 'restored' });
        } catch (e) {
          this.log(`Restore of ${it.key} failed:`, e);
          report.push({ label: it.label, ok: false, note: e.message });
        }
      }
      onProgress({ text: 'Restore finished', pct: 1, done: true });
      return report;
    } finally {
      this.busy = false;
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}

module.exports = { isExcluded, GENERIC_EXCLUDES, Backups, fingerprint, toToken, fromToken, obsConfigDir, folderGroups, REPO_NAME, PIECE };
