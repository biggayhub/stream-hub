// Encrypted backups to a private GitHub repo (stream-backups), and restore from them.
//
// Each backup is one GitHub release (tag backup-YYYYMMDD-HHMMSS) whose files are:
//   backup.json            what is in the backup (names, sizes, where things go back to); no secrets
//   <item>.shb[.partN]     one encrypted archive per item (see vault.js); big ones are split into parts
// Items that haven't changed since the last backup point at the earlier release instead of uploading again.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vault = require('./vault');
const { expandHome } = require('./apps');

const REPO_NAME = 'stream-backups';
const PART_SIZE = 1900 * 1024 * 1024; // GitHub allows 2 GiB per release file
const TAG_PREFIX = 'backup-';

const OBS_EXCLUDES = ['logs', 'crashes', 'profiler_data', 'updates', 'plugin_config/obs-browser/Cache', 'plugin_config/obs-browser/Code Cache',
  'plugin_config/obs-browser/GPUCache', 'plugin_config/obs-browser/blob_storage', 'plugin_config/obs-browser/Service Worker/CacheStorage'];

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
function fingerprint(dir, excludes = []) {
  const h = crypto.createHash('sha256');
  let bytes = 0; let files = 0;
  const skip = (rel) => excludes.some((e) => rel === e || rel.startsWith(`${e}/`));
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
  walk(dir, '');
  return { hash: h.digest('hex').slice(0, 32), bytes, files };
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
      return full;
    }
    await this.gh.createPrivateRepo(REPO_NAME, 'Encrypted Stream Hub backups (do not make public)');
    return full;
  }

  // What would be backed up right now.
  plan() {
    const ctx = this.ctx();
    const s = this.store.get().backup;
    const items = [];
    for (const a of this.apps.installed()) {
      // Never back up Stream Hub's own data: it holds the GitHub sign-in and the recovery password.
      if (a.id === 'stream-hub') continue;
      for (const d of a.data || []) {
        const abs = d.startsWith('~') || path.isAbsolute(d) ? expandHome(d) : path.join(a.dir, d);
        items.push({ key: itemKey(`app-${a.id}-${d}`), label: `${a.name}${a.data.length > 1 ? ` (${d})` : ''}`, kind: 'app', appId: a.id, src: abs, restoreTo: toToken(abs, ctx), exists: fs.existsSync(abs), excludes: a.backupExclude || [] });
      }
    }
    if (s.obs) {
      const o = obsConfigDir();
      items.push({ key: 'obs', label: 'OBS settings, scenes and profiles', kind: 'obs', src: o.dir, restoreTo: o.token, exists: fs.existsSync(o.dir), excludes: OBS_EXCLUDES });
    }
    for (const f of s.folders || []) {
      const abs = f.startsWith('~') || path.isAbsolute(f) ? expandHome(f) : path.join(ctx.streamRoot, f);
      items.push({ key: itemKey(`folder-${f}`), label: path.basename(abs), kind: 'folder', src: abs, restoreTo: toToken(abs, ctx), exists: fs.existsSync(abs), excludes: [] });
    }
    return items;
  }

  // Adds sizes, for the Backups page.
  planWithSizes() {
    return this.plan().map((it) => ({ ...it, ...(it.exists ? fingerprint(it.src, it.excludes) : { bytes: 0, files: 0 }) }));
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

  // ---------- back up ----------
  async run(onProgress = () => {}) {
    if (this.busy) throw new Error('A backup or restore is already running');
    const password = this.store.getSecrets().recoveryPassword;
    if (!password) throw new Error('Set a recovery password first');
    this.busy = true;
    const work = path.join(this.cacheDir(), 'work');
    fs.mkdirSync(work, { recursive: true });
    let release = null;
    const full = await this.ensureRepo().catch((e) => { this.busy = false; throw e; });
    try {
      const ctx = this.ctx();
      const rels = await this.gh.listReleases(full);
      const prevRel = rels.filter((r) => r.tag_name.startsWith(TAG_PREFIX) && !r.draft && r.assets.some((a) => a.name === 'backup.json'))
        .sort((a, b) => (a.tag_name < b.tag_name ? 1 : -1))[0];
      let prev = null;
      if (prevRel) {
        try { prev = JSON.parse(await this.gh.assetText(prevRel.assets.find((a) => a.name === 'backup.json'))); } catch { prev = null; }
        // Only reuse items when the password is the same as last time.
        if (prev && !vault.verifyKeyCheck(password, prev.keycheck)) prev = null;
      }

      const tag = `${TAG_PREFIX}${stampNow()}`;
      const host = os.hostname();
      release = await this.gh.createRelease(full, tag, `Backup ${new Date().toLocaleString()}`, `Encrypted Stream Hub backup.\nComputer: ${host}`, true);

      const items = this.plan().filter((i) => i.exists);
      const out = [];
      let n = 0;
      for (const it of items) {
        n += 1;
        const label = `${it.label} (${n}/${items.length})`;
        onProgress({ text: `Checking ${label}`, pct: (n - 1) / items.length });
        const fp = fingerprint(it.src, it.excludes);
        const old = prev && prev.items.find((p) => p.key === it.key && p.fingerprint === fp.hash);
        const oldRel = old && rels.find((r) => r.tag_name === old.tag);
        if (old && oldRel && old.parts.every((p) => oldRel.assets.some((a) => a.name === p))) {
          out.push({ ...old });
          continue;
        }
        const file = path.join(work, `${it.key}.shb`);
        onProgress({ text: `Encrypting ${label}`, pct: (n - 1) / items.length });
        const size = await vault.packEncrypted(it.src, file, password, { excludes: it.excludes });
        const parts = [];
        const count = Math.max(1, Math.ceil(size / PART_SIZE));
        for (let i = 0; i < count; i++) {
          const name = count === 1 ? `${it.key}.shb` : `${it.key}.shb.part${i + 1}`;
          const start = i * PART_SIZE;
          const end = Math.min(size, start + PART_SIZE) - 1;
          await this.gh.uploadAsset(release, name, file, {
            start, end,
            onProgress: (sent) => onProgress({ text: `Uploading ${label}`, pct: (n - 1 + (start + sent) / size) / items.length }),
          });
          parts.push(name);
        }
        fs.rmSync(file, { force: true });
        out.push({ key: it.key, label: it.label, kind: it.kind, appId: it.appId || null, restoreTo: it.restoreTo, fingerprint: fp.hash, bytes: fp.bytes, files: fp.files, size, parts, tag });
      }

      const s = this.store.get();
      const manifest = {
        format: 1, created: new Date().toISOString(), host, hub: this.version,
        keycheck: (prev && prev.keycheck && prev.keycheck.logN) ? prev.keycheck : vault.makeKeyCheck(password),
        settings: { streamRoot: homeToken(ctx.streamRoot), backup: { obs: s.backup.obs, folders: s.backup.folders, keep: s.backup.keep, auto: s.backup.auto }, extraRepos: s.extraRepos },
        apps: this.apps.installed().map((a) => ({ id: a.id, name: a.name, repo: a.repo, version: a.installedVersion, folder: a.folder })),
        items: out,
      };
      await this.gh.uploadText(release, 'backup.json', JSON.stringify(manifest, null, 2));
      await this.gh.updateRelease(full, release.id, { draft: false, make_latest: 'false' });
      this.store.set({ backup: { last: manifest.created } });
      onProgress({ text: 'Cleaning up old backups', pct: 1 });
      await this.prune(full).catch((e) => this.log('Prune failed:', e.message));
      onProgress({ text: 'Backup finished', pct: 1, done: true });
      return { tag, items: out.length };
    } catch (e) {
      if (release) await this.gh.deleteRelease(full, release).catch(() => {});
      throw e;
    } finally {
      this.busy = false;
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  // Keeps the newest N backups, plus any older release that a kept backup still points at.
  async prune(full) {
    const keep = Math.max(1, Number(this.store.get().backup.keep) || 7);
    const rels = (await this.gh.listReleases(full)).filter((r) => r.tag_name.startsWith(TAG_PREFIX));
    // Drafts older than a day are leftovers from a backup that was cut off.
    const dayAgo = Date.now() - 86400000;
    for (const r of rels.filter((x) => x.draft && Date.parse(x.created_at) < dayAgo)) await this.gh.deleteRelease(full, r).catch(() => {});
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
      const items = manifest.items.filter((i) => !keys || !keys.length || keys.includes(i.key));
      const ctx = this.ctx();
      const stamp = stampNow();

      // 1. Put back Hub's own choices (stream folder, which folders to back up) on a fresh install.
      if (manifest.settings && !this.store.get().backup.last) {
        this.store.set({ backup: { ...manifest.settings.backup }, extraRepos: manifest.settings.extraRepos || [] });
        if (!this.store.get().streamRoot && manifest.settings.streamRoot) this.store.set({ streamRoot: manifest.settings.streamRoot });
      }
      const ctxNow = this.ctx();
      Object.assign(ctx, ctxNow);

      // 2. Reinstall apps that aren't here.
      const appIds = [...new Set(items.filter((i) => i.kind === 'app').map((i) => i.appId))];
      for (const id of appIds) {
        if (this.apps.findInstalled(id)) continue;
        onProgress({ text: `Installing ${id}` });
        try { await this.apps.install(id, (p) => onProgress({ text: p.text, pct: p.pct })); report.push({ label: id, ok: true, note: 'installed' }); }
        catch (e) { report.push({ label: id, ok: false, note: e.message }); }
      }

      // 3. Restore each item.
      let n = 0;
      for (const it of items) {
        n += 1;
        const label = `${it.label} (${n}/${items.length})`;
        try {
          const rel = rels.find((r) => r.tag_name === it.tag);
          if (!rel) throw new Error('its files are missing from GitHub');
          const parts = [];
          for (const p of it.parts) {
            const asset = rel.assets.find((a) => a.name === p);
            if (!asset) throw new Error(`file ${p} is missing`);
            const dest = path.join(work, p);
            await this.gh.downloadAsset(asset, dest, (got, total) => onProgress({ text: `Downloading ${label}`, pct: total ? got / total : 0 }));
            parts.push(dest);
          }
          onProgress({ text: `Decrypting ${label}` });
          const tgz = path.join(work, `${it.key}.tar.gz`);
          await vault.decryptParts(parts, password, tgz);
          parts.forEach((p) => fs.rmSync(p, { force: true }));

          const target = fromToken(it.restoreTo, ctx);
          const parent = path.dirname(target);
          const tmp = path.join(parent, `.streamhub-restore-${stamp}-${it.key}`);
          onProgress({ text: `Restoring ${label}` });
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

module.exports = { Backups, fingerprint, toToken, fromToken, obsConfigDir, REPO_NAME };
