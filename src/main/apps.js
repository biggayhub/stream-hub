// Finds, installs, updates and launches stream tools.
//
// An app is any of your GitHub repos with a streamhub.json at its root (or the topic "stream-hub", or added by hand)
// and releases with a Linux build (.tar.gz, .zip or .AppImage). It installs to <Stream>/Tools/<folder>/.
// Apps can also just be dropped into Tools/<folder>/ with a streamhub.json and Hub will list them.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { waitExit, runTar } = require('./vault');

const MANIFEST = 'streamhub.json';
const STATE = '.streamhub-installed.json';
const TOPIC = 'stream-hub';

function expandHome(p) { return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p; }

function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

// Fills in defaults so a short manifest is enough.
function normalizeManifest(m, fallback = {}) {
  const out = { ...fallback, ...(m || {}) };
  out.id = slug(out.id || out.name || fallback.id);
  out.name = out.name || out.id;
  out.folder = (out.folder || out.name || out.id).replace(/[/\\]/g, '').trim();
  out.data = Array.isArray(out.data) ? out.data : (out.data ? [out.data] : ['data']);
  return out;
}

function cmpVersion(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b || '0').replace(/^v/i, '').split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0; const y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

// Picks the Linux build from a release's files.
function pickAsset(release, manifest) {
  const assets = (release && release.assets) || [];
  if (manifest && manifest.asset) {
    const re = new RegExp(manifest.asset, 'i');
    const hit = assets.find((a) => re.test(a.name));
    if (hit) return hit;
  }
  const score = (n) => {
    n = n.toLowerCase();
    if (/(win|windows|mac|darwin|\.exe$|\.dmg$|\.msi$|arm64|aarch64)/.test(n)) return -1;
    let s = 0;
    if (n.endsWith('.tar.gz') || n.endsWith('.tgz')) s = 30;
    else if (n.endsWith('.zip')) s = 20;
    else if (n.endsWith('.appimage')) s = 10;
    else return -1;
    if (/linux/.test(n)) s += 5;
    if (/x64|x86_64|amd64/.test(n)) s += 2;
    return s;
  };
  return assets.map((a) => [score(a.name), a]).filter(([s]) => s >= 0).sort((a, b) => b[0] - a[0]).map(([, a]) => a)[0] || null;
}

class Apps {
  constructor({ gh, toolsDir, cacheDir, log, extraRepos }) {
    this.gh = gh; this.toolsDir = toolsDir; this.cacheDir = cacheDir; this.log = log; this.extraRepos = extraRepos;
    this.remote = new Map(); // id -> { repo, manifest, release, asset }
  }

  // ---------- what is installed ----------
  installed() {
    const out = [];
    let dirs = [];
    try { dirs = fs.readdirSync(this.toolsDir(), { withFileTypes: true }); } catch { return out; }
    for (const d of dirs) {
      if (!d.isDirectory() || d.name === 'downloads' || d.name.startsWith('.') || /\.(old|new)-/.test(d.name)) continue;
      const dir = path.join(this.toolsDir(), d.name);
      const m = readJson(path.join(dir, MANIFEST));
      if (!m) continue;
      const st = readJson(path.join(dir, STATE)) || {};
      if (st.removed) continue;
      out.push({ ...normalizeManifest(m, { folder: d.name }), folder: d.name, dir, installedVersion: st.version || m.version || null, repo: st.repo || m.repo || null, installedAt: st.at || null });
    }
    return out;
  }

  findInstalled(id) { return this.installed().find((a) => a.id === id) || null; }

  // ---------- what is on GitHub ----------
  async refreshRemote() {
    const repos = new Map();
    // A repo is an app if it has the "stream-hub" topic or a streamhub.json at its root.
    // Which repos have the file is remembered until the repo changes, so this stays quick.
    const scanFile = path.join(this.cacheDir(), 'repo-scan.json');
    const scan = readJson(scanFile) || {};
    const nextScan = {};
    const mine = (await this.gh.listMyRepos()).filter((r) => !r.archived && r.name !== 'stream-backups');
    await Promise.all(mine.map(async (r) => {
      const key = r.full_name.toLowerCase();
      if ((r.topics || []).includes(TOPIC)) { repos.set(key, r.full_name); return; }
      const seen = scan[key];
      let has = seen && seen.pushed === r.pushed_at ? seen.has : null;
      if (has === null) {
        try { has = !!(await this.gh.getFile(r.full_name, MANIFEST)); } catch { has = false; }
      }
      nextScan[key] = { pushed: r.pushed_at, has };
      if (has) repos.set(key, r.full_name);
    }));
    try { fs.writeFileSync(scanFile, JSON.stringify(nextScan)); } catch { /* cache only */ }
    for (const full of this.extraRepos()) repos.set(full.toLowerCase(), full);
    const found = new Map();
    await Promise.all([...repos.values()].map(async (full) => {
      try {
        const info = await this.remoteInfo(full);
        if (info) found.set(info.manifest.id, info);
      } catch (e) { this.log(`Could not read ${full}:`, e.message); }
    }));
    this.remote = found;
    for (const info of found.values()) this.adopt(info);
    return [...found.values()];
  }

  async remoteInfo(full) {
    const release = await this.gh.latestRelease(full);
    const ref = release ? release.tag_name : undefined;
    let text = await this.gh.getFile(full, MANIFEST, ref);
    if (!text && ref) text = await this.gh.getFile(full, MANIFEST);
    let manifest;
    try { manifest = JSON.parse(text); } catch { manifest = null; }
    if (!manifest) { this.log(`${full} has no ${MANIFEST}; skipping`); return null; }
    manifest = normalizeManifest(manifest, { id: full.split('/')[1] });
    manifest.repo = full;
    const version = release ? release.tag_name.replace(/^v/i, '') : null;
    const asset = release ? pickAsset(release, manifest) : null;
    const icon = await this.cacheIcon(full, manifest, ref);
    return { repo: full, manifest, release, asset, version, icon, notes: release ? release.body || '' : '' };
  }

  async cacheIcon(full, manifest, ref) {
    if (!manifest.icon) return null;
    const dir = path.join(this.cacheDir(), 'icons');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `${manifest.id}${path.extname(manifest.icon) || '.png'}`);
    try {
      if (await this.gh.downloadFile(full, manifest.icon, ref, dest)) return dest;
    } catch { /* no icon */ }
    return fs.existsSync(dest) ? dest : null;
  }

  // A tool that was set up by hand before Hub existed (same folder, no streamhub.json): take it over.
  adopt(info) {
    const dir = path.join(this.toolsDir(), info.manifest.folder);
    if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, MANIFEST))) return;
    let version = 'unknown';
    // Electron apps keep their package.json inside resources/app.asar, which Electron's fs can read.
    for (const p of ['resources/app.asar/package.json', 'resources/app/package.json', 'package.json']) {
      const j = readJson(path.join(dir, p));
      if (j && j.version) { version = j.version; break; }
    }
    try {
      fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ ...stripRuntime(info.manifest), version }, null, 2));
      fs.writeFileSync(path.join(dir, STATE), JSON.stringify({ version, repo: info.repo, at: new Date().toISOString(), adopted: true }, null, 2));
      this.log(`Adopted existing ${info.manifest.name} in ${dir} (version ${version})`);
    } catch (e) { this.log('Adopt failed:', e.message); }
  }

  // Everything Hub knows, merged for the Apps page.
  list() {
    const ids = new Set([...this.remote.keys(), ...this.installed().map((a) => a.id)]);
    const inst = new Map(this.installed().map((a) => [a.id, a]));
    return [...ids].map((id) => {
      const r = this.remote.get(id);
      const i = inst.get(id);
      const m = (r && r.manifest) || i;
      const latest = r ? r.version : null;
      const iconCached = path.join(this.cacheDir(), 'icons', `${id}${path.extname((m && m.icon) || '.png') || '.png'}`);
      const localIcon = i && i.icon && fs.existsSync(path.join(i.dir, i.icon)) ? path.join(i.dir, i.icon) : null;
      return {
        id,
        name: m.name,
        description: m.description || '',
        repo: (r && r.repo) || (i && i.repo) || null,
        folder: (i && i.folder) || m.folder,
        dir: i ? i.dir : null,
        installed: !!i,
        installedVersion: i ? i.installedVersion : null,
        latestVersion: latest,
        updateAvailable: !!(i && latest && (!i.installedVersion || i.installedVersion === 'unknown' || cmpVersion(i.installedVersion, latest) < 0)),
        canInstall: !!(r && r.asset),
        notes: r ? r.notes : '',
        icon: (r && r.icon) || localIcon || (fs.existsSync(iconCached) ? iconCached : null),
        hasRun: !!(m.run || m.open),
        running: !!(i && i.run && this.runningPids(i, { fresh: false }).length),
        runningOld: !!(i && i.run && this.runningPids(i, { fresh: false, oldOnly: true }).length),
        data: m.data,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------- install / update ----------
  // Downloads the latest build and puts it in Tools/<folder>, keeping the app's data folders.
  // Inside Electron, fs treats .asar files as folders; switch that off while moving app files around.
  async install(id, onProgress = () => {}) {
    const before = process.noAsar;
    process.noAsar = true;
    try { return await this.installInner(id, onProgress); } finally { process.noAsar = before; }
  }

  async installInner(id, onProgress) {
    let info = this.remote.get(id);
    if (!info) { await this.refreshRemote(); info = this.remote.get(id); }
    if (!info) throw new Error(`Could not find ${id} on GitHub`);
    if (!info.asset) throw new Error(`${info.manifest.name} has no Linux build in its latest release`);
    const m = info.manifest;
    const tools = this.toolsDir();

    const stamp = Date.now();
    const target = path.join(tools, m.folder);
    const fresh = path.join(tools, `.${m.folder}.new-${stamp}`);
    fs.mkdirSync(fresh, { recursive: true });
    const label = `${m.name} ${info.version}`;
    let file = null;
    try {
      // Small update: same Electron runtime as what's installed, so only swap in the app's own files.
      const patchAsset = (info.release.assets || []).find((a) => a.name === 'app-patch.json');
      let patch = null;
      if (patchAsset && fs.existsSync(target)) {
        try { patch = JSON.parse(await this.gh.assetText(patchAsset)); } catch { patch = null; }
        if (patch && (!patch.runtime || patch.runtime !== runtimeId(target))) patch = null;
      }
      if (patch) {
        onProgress({ step: 'copy', text: `Preparing ${label}` });
        const keep = new Set(m.data.filter((d) => !d.startsWith('~') && !path.isAbsolute(d)).map((d) => d.split('/')[0]));
        for (const e of fs.readdirSync(target)) {
          if (keep.has(e)) continue;
          const st = fs.lstatSync(path.join(target, e));
          if (st.isDirectory()) { fs.mkdirSync(path.join(fresh, e)); await copyTree(path.join(target, e), path.join(fresh, e)); }
          else await waitExit(spawn('cp', ['-a', path.join(target, e), path.join(fresh, e)], { stdio: ['ignore', 'ignore', 'pipe'] }), 'Copying');
        }
        {
          for (const f of patch.files || []) {
            const asset = info.release.assets.find((a) => a.name === f.asset);
            if (!asset) throw new Error(`Update file ${f.asset} is missing`);
            const dest = path.join(fresh, f.path);
            if (!dest.startsWith(fresh + path.sep)) throw new Error('Bad update file path');
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            await this.gh.downloadAsset(asset, `${dest}.download`, (got, total) => onProgress({ step: 'download', pct: total ? got / total : 0, text: `Downloading ${label} (small update)` }));
            fs.renameSync(`${dest}.download`, dest);
          }
        }
      } else {
        const downloads = path.join(tools, 'downloads');
        fs.mkdirSync(downloads, { recursive: true });
        file = path.join(downloads, info.asset.name);
        onProgress({ step: 'download', pct: 0, text: `Downloading ${label}` });
        await this.gh.downloadAsset(info.asset, file, (got, total) => onProgress({ step: 'download', pct: total ? got / total : 0, text: `Downloading ${label}` }));
        onProgress({ step: 'unpack', text: 'Unpacking' });
        await extractInto(file, fresh, m);
      }
      await this.place(m, fresh, target, stamp, { version: info.version, repo: info.repo, asset: info.asset.name }, onProgress);
    } catch (e) {
      fs.rmSync(fresh, { recursive: true, force: true });
      throw e;
    }
    if (file) { try { fs.unlinkSync(file); } catch { /* keep going */ } }

    if (m.setup) {
      onProgress({ step: 'setup', text: 'Running first-time setup' });
      await runCommand(m.setup, target, this.log, 120000).catch((e) => this.log(`Setup for ${m.id} failed:`, e.message));
    }
    writeDesktopEntry(this.findInstalled(id), this.cacheDir());
    onProgress({ step: 'done', pct: 1, text: `${m.name} ${info.version} installed` });
    return this.findInstalled(id);
  }

  // Puts an unpacked build (`fresh`) in place of `target`, carrying the app's data folders across.
  async place(m, fresh, target, stamp, meta, onProgress) {
    const tools = this.toolsDir();
    // The repo's manifest wins (it may be newer than one inside the build).
    fs.writeFileSync(path.join(fresh, MANIFEST), JSON.stringify({ ...readJson(path.join(fresh, MANIFEST)), ...stripRuntime(m), version: meta.version }, null, 2));
    fs.writeFileSync(path.join(fresh, STATE), JSON.stringify({ ...meta, at: new Date().toISOString() }, null, 2));

    // Keep settings, logins and logs from the current install.
    if (fs.existsSync(target)) {
      for (const d of m.data) {
        if (d.startsWith('~') || path.isAbsolute(d)) continue;
        const from = path.join(target, d);
        const to = path.join(fresh, d);
        if (fs.existsSync(from)) { fs.rmSync(to, { recursive: true, force: true }); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to); }
      }
    }
    for (const d of m.data) {
      if (d.startsWith('~') || path.isAbsolute(d) || path.extname(d)) continue;
      fs.mkdirSync(path.join(fresh, d), { recursive: true });
    }

    onProgress({ step: 'swap', text: 'Finishing' });
    const old = path.join(tools, `.${m.folder}.old-${stamp}`);
    // If the app is open, its old files stay on disk until it's restarted, so it can't crash mid-stream
    // reading a file that's gone. cleanupOld() removes them once nothing uses them.
    const inUse = fs.existsSync(target) && pidsUnder([target]).length > 0;
    if (fs.existsSync(target)) fs.renameSync(target, old);
    fs.renameSync(fresh, target);
    if (fs.existsSync(old) && !inUse) fs.rmSync(old, { recursive: true, force: true });
  }

  // Process ids of a tool that's open right now (including an older copy left from an update).
  runningPids(id, { fresh = true, oldOnly = false } = {}) {
    const a = typeof id === 'object' ? id : this.findInstalled(id);
    if (!a) return [];
    const tools = this.toolsDir();
    const dirs = oldOnly ? [] : [a.dir];
    try { for (const n of fs.readdirSync(tools)) if (n.startsWith(`.${path.basename(a.dir)}.old-`)) dirs.push(path.join(tools, n)); } catch { /* none */ }
    return dirs.length ? pidsUnder(dirs, fresh) : [];
  }

  // Closes a tool politely, then firmly if it doesn't close within 8 seconds.
  async stopApp(id) {
    let pids = this.runningPids(id);
    if (!pids.length) return false;
    for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch { /* gone */ } }
    for (let i = 0; i < 40 && pids.length; i++) { await new Promise((r) => setTimeout(r, 200)); pids = this.runningPids(id); }
    for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 300));
    return true;
  }

  async restartApp(id, openExternal) {
    await this.stopApp(id);
    this.cleanupOld();
    this.launch(id, openExternal);
  }

  // Removes old copies left by updates once no program is using them.
  cleanupOld() {
    const tools = this.toolsDir();
    let names = [];
    try { names = fs.readdirSync(tools); } catch { return; }
    for (const n of names) {
      if (!/^\..+\.old-\d+$/.test(n)) continue;
      const dir = path.join(tools, n);
      if (pidsUnder([dir]).length) continue;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* try again next time */ }
    }
  }

  // Installs or updates an app from a .zip / .tar.gz / .AppImage / folder on this PC (e.g. one ChatGPT made).
  async installFromFile(file, onProgress = () => {}) {
    const before = process.noAsar;
    process.noAsar = true;
    try { return await this.installFromFileInner(file, onProgress); } finally { process.noAsar = before; }
  }

  async installFromFileInner(file, onProgress) {
    const tools = this.toolsDir();
    fs.mkdirSync(tools, { recursive: true });
    const stamp = Date.now();
    const fresh = path.join(tools, `.import.new-${stamp}`);
    fs.mkdirSync(fresh, { recursive: true });
    try {
      onProgress({ step: 'unpack', text: 'Unpacking' });
      if (fs.statSync(file).isDirectory()) await copyTree(file, fresh);
      else await extractInto(file, fresh, {});
      const raw = readJson(path.join(fresh, MANIFEST));
      if (!raw) throw new Error('There is no streamhub.json in it, so Stream Hub doesn\'t know how to run it. Ask the AI to add one (see the guide).');
      const m = normalizeManifest(raw);
      if (!m.run && !m.open) throw new Error('Its streamhub.json needs a "run" or "open" line.');
      const exe = (m.run || '').match(/^\.\/(\S+)/);
      if (exe) { try { fs.chmodSync(path.join(fresh, exe[1]), 0o755); } catch { /* not a file in the folder */ } }
      const target = path.join(tools, m.folder);
      const now = this.findInstalled(m.id);
      if (now && now.repo && !raw.repo) m.repo = now.repo;
      await this.place(m, fresh, target, stamp, { version: m.version || null, repo: m.repo || null, source: 'file' }, onProgress);
      writeDesktopEntry(this.findInstalled(m.id), this.cacheDir());
      onProgress({ step: 'done', pct: 1, text: `${m.name} installed` });
      return this.findInstalled(m.id);
    } catch (e) {
      fs.rmSync(fresh, { recursive: true, force: true });
      throw e;
    }
  }

  // Removes the app's files. Data folders are kept unless removeData is true.
  uninstall(id, removeData = false) {
    const a = this.findInstalled(id);
    if (!a) return;
    const before = process.noAsar;
    process.noAsar = true;
    try { this.uninstallInner(a, id, removeData); } finally { process.noAsar = before; }
  }

  uninstallInner(a, id, removeData) {
    if (removeData) fs.rmSync(a.dir, { recursive: true, force: true });
    else {
      for (const e of fs.readdirSync(a.dir)) {
        if (a.data.includes(e) || e === MANIFEST) continue;
        fs.rmSync(path.join(a.dir, e), { recursive: true, force: true });
      }
      fs.writeFileSync(path.join(a.dir, STATE), JSON.stringify({ removed: true }));
    }
    try { fs.unlinkSync(desktopPath(id, a.desktopId)); } catch { /* none */ }
  }

  launch(id, openExternal) {
    const a = this.findInstalled(id);
    if (!a) throw new Error('Not installed');
    if (a.run) {
      const child = spawn('sh', ['-c', a.run], { cwd: a.dir, detached: true, stdio: 'ignore', env: { ...process.env, STREAM_HUB: '1', STREAM_TOOLS_DIR: this.toolsDir() } });
      child.unref();
      return;
    }
    if (a.open) { openExternal(/^https?:/.test(a.open) ? a.open : path.join(a.dir, a.open)); return; }
    throw new Error(`${a.name} has nothing to run`);
  }
}

// Finds running programs whose executable or working folder is inside one of these folders (Linux /proc).
// Looks at the program file, working folder and command line (e.g. "python3 /…/Tools/App/main.py").
const NOT_TOOLS = new Set(['bash', 'fish', 'zsh', 'konsole', 'yakuake', 'dolphin', 'kate', 'kwrite', 'code', 'codium', 'nano', 'vim', 'nvim', 'ark', 'less', 'git', 'alacritty', 'kitty', 'gnome-terminal-', 'xterm']);
let procCache = { at: 0, list: [] };
function procList() {
  if (Date.now() - procCache.at < 1500) return procCache.list;
  const list = [];
  let ids = [];
  try { ids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch { ids = []; }
  for (const p of ids) {
    const pid = Number(p);
    if (pid === process.pid || pid === process.ppid) continue;
    // Terminals, shells, editors and file managers just "looking at" a tool's folder aren't the tool.
    let comm = '';
    try { comm = fs.readFileSync(`/proc/${p}/comm`, 'utf8').trim(); } catch { continue; }
    if (NOT_TOOLS.has(comm)) continue;
    const paths = [];
    for (const link of ['exe', 'cwd']) { try { paths.push(fs.readlinkSync(`/proc/${p}/${link}`).replace(/ \(deleted\)$/, '')); } catch { /* not ours */ } }
    try { for (const arg of fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0')) if (arg.startsWith('/')) paths.push(arg); } catch { /* gone */ }
    if (paths.length) list.push({ pid, paths });
  }
  procCache = { at: Date.now(), list };
  return list;
}
function pidsUnder(dirs, fresh = true) {
  if (fresh) procCache.at = 0;
  const pre = dirs.map((d) => path.resolve(d));
  return procList().filter((pr) => pr.paths.some((t) => pre.some((x) => t === x || t.startsWith(x + path.sep)))).map((pr) => pr.pid);
}

// Identifies the Electron runtime in an app folder by the sizes of files every Electron build has.
// If a new release has the same runtime, only the app's own files (app.asar, a few hundred KB) need downloading.
const RUNTIME_FILES = ['resources.pak', 'icudtl.dat', 'v8_context_snapshot.bin', 'libffmpeg.so'];
function runtimeId(dir) {
  const parts = [];
  for (const f of RUNTIME_FILES) {
    let st; try { st = fs.statSync(path.join(dir, f)); } catch { return null; }
    parts.push(`${f}:${st.size}`);
  }
  return parts.join(' ');
}

function copyTree(src, dest) {
  // cp -a keeps permissions and symlinks, and isn't fooled by Electron treating .asar files as folders.
  return waitExit(spawn('cp', ['-a', `${src}/.`, dest], { stdio: ['ignore', 'ignore', 'pipe'] }), 'Copying');
}

function stripRuntime(m) { const { repo, ...rest } = m; return rest; }

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// Unpacks a build into `dest`. If everything sits in one top folder, that folder's contents go to `dest`.
async function extractInto(file, dest, manifest) {
  const lower = file.toLowerCase();
  if (lower.endsWith('.appimage')) {
    const name = path.basename(file);
    fs.copyFileSync(file, path.join(dest, name));
    fs.chmodSync(path.join(dest, name), 0o755);
    if (!manifest.run) manifest.run = `./${name}`;
    return;
  }
  const tmp = `${dest}.x`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    if (lower.endsWith('.zip')) {
      // bsdtar (libarchive) ships with Arch/Garuda; unzip or Python are fallbacks. GNU tar can't read zips.
      const tries = [['bsdtar', ['-xf', file, '-C', tmp]], ['unzip', ['-q', '-o', file, '-d', tmp]], ['python3', ['-m', 'zipfile', '-e', file, tmp]]];
      let done = false; let lastErr = null;
      for (const [cmd, args] of tries) {
        try { await waitExit(spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }), 'Unzipping'); done = true; break; }
        catch (e) { lastErr = e; if (e.code !== 'ENOENT') throw e; }
      }
      if (!done) throw lastErr || new Error('No tool to open .zip files');
      // Python's zipfile drops the "executable" bit; put it back on the command the app runs.
      if (manifest && manifest.run) { const exe = manifest.run.match(/^\.\/(\S+)/); if (exe) { try { fs.chmodSync(path.join(tmp, exe[1]), 0o755); } catch { /* inside a subfolder */ } } }
    } else {
      await waitExit(runTar(['-xzf', file, '-C', tmp]), 'Unpacking');
    }
    let root = tmp;
    const entries = fs.readdirSync(tmp);
    if (entries.length === 1 && fs.statSync(path.join(tmp, entries[0])).isDirectory()) root = path.join(tmp, entries[0]);
    for (const e of fs.readdirSync(root)) fs.renameSync(path.join(root, e), path.join(dest, e));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function runCommand(cmd, cwd, log, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', cmd], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, STREAM_HUB: '1' } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { child.kill(); reject(new Error('Setup took too long')); }, timeout);
    child.on('close', (code) => { clearTimeout(t); if (out.trim()) log(`[setup ${cwd}]`, out.trim().slice(-2000)); code === 0 ? resolve() : reject(new Error(`exit ${code}`)); });
    child.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

// Manifests may set "desktopId" to reuse the menu entry the app makes itself (so it isn't listed twice).
function desktopPath(id, desktopId) { return path.join(os.homedir(), '.local', 'share', 'applications', `${desktopId || `streamhub-${id}`}.desktop`); }

// Adds the app to the KDE application menu.
function writeDesktopEntry(a, cacheDir) {
  if (!a || process.platform !== 'linux' || a.menu === false) return;
  if (!a.run && !a.open) return;
  const q = (s) => `"${String(s).replace(/(["`$\\])/g, '\\$1')}"`;
  const exec = a.run
    ? `sh -c ${q(`cd ${shellQuote(a.dir)} && ${a.run}`)}`
    : `xdg-open ${q(/^https?:/.test(a.open) ? a.open : path.join(a.dir, a.open))}`;
  let icon = 'applications-multimedia';
  const candidates = [a.icon && path.join(a.dir, a.icon), path.join(cacheDir, 'icons', `${a.id}.png`)].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) { icon = c; break; }
  const body = ['[Desktop Entry]', 'Type=Application', `Name=${a.name}`, `Comment=${(a.description || 'Stream tool').replace(/\n/g, ' ')}`,
    `Exec=${exec}`, `Icon=${icon}`, 'Terminal=false', 'Categories=AudioVideo;', ...(a.wmClass ? [`StartupWMClass=${a.wmClass}`] : []), ''].join('\n');
  const file = desktopPath(a.id, a.desktopId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

function shellQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

module.exports = { runtimeId, Apps, normalizeManifest, cmpVersion, pickAsset, extractInto, expandHome, MANIFEST, TOPIC };
