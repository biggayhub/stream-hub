// Stream Hub: installs, updates and backs up Mike's stream tools. Lives in Stream/Tools/StreamHub.
const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, dialog, Notification, safeStorage } = require('electron');

// ---------- Portable mode (same idea as OneScreen) ----------
// When Hub runs from a folder with "data" next to it, settings and sign-in live there.
const APP_DIR = path.dirname(process.execPath);
const PORTABLE_DATA = path.join(APP_DIR, 'data');
const INSTALLING = process.argv.includes('--install');
if (app.isPackaged && process.platform === 'linux' && !process.env.APPIMAGE) {
  if (INSTALLING) fs.mkdirSync(PORTABLE_DATA, { recursive: true });
  if (fs.existsSync(PORTABLE_DATA)) {
    app.setPath('userData', PORTABLE_DATA);
    app.setPath('sessionData', path.join(app.getPath('cache'), 'StreamHub'));
    app.setPath('crashDumps', path.join(app.getPath('cache'), 'StreamHub', 'crashes'));
  }
}
app.setName('Stream Hub');

const { log, logFile } = require('./log');
const { Store } = require('./store');
const { GitHub } = require('./github');
const { Apps, expandHome } = require('./apps');
const { Backups } = require('./backup');
const config = require('./config');

process.on('uncaughtException', (err) => log('Uncaught error:', err));
process.on('unhandledRejection', (err) => log('Unhandled promise error:', err));

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const ICON = path.join(__dirname, '..', '..', 'assets', 'icon.png');
const TRAY_ICON = path.join(__dirname, '..', '..', 'assets', 'tray.png');

let win = null;
let tray = null;
let quitting = false;
let store; let gh; let apps; let backups;
let busy = null; // { kind, id, text, pct }

// ---------- paths ----------
function streamRoot() {
  const s = store.get().streamRoot;
  if (s) return path.resolve(expandHome(s));
  // Running from <Stream>/Tools/StreamHub? Then <Stream> is two folders up.
  if (app.isPackaged && path.basename(path.dirname(APP_DIR)) === 'Tools') return path.dirname(path.dirname(APP_DIR));
  return path.resolve(expandHome(config.DEFAULT_STREAM_ROOT));
}
function toolsDir() { return path.join(streamRoot(), 'Tools'); }
function cacheDir() { const d = path.join(app.getPath('cache'), 'StreamHub'); fs.mkdirSync(d, { recursive: true }); return d; }
function clientId() { return store.get().githubClientId || config.GITHUB_CLIENT_ID; }

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 820, minHeight: 560, show: false, frame: false,
    backgroundColor: '#1c1c1e', title: 'Stream Hub', icon: ICON,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => { if (!quitting && tray) { e.preventDefault(); win.hide(); } });
  win.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); openLink(url); } });
}

function showWindow() {
  if (!win) createWindow();
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => { win.show(); win.focus(); });
  else { win.show(); win.focus(); }
}

function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }

function buildTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(TRAY_ICON).resize({ width: 22, height: 22 }));
    tray.setToolTip('Stream Hub');
    tray.on('click', showWindow);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Stream Hub', click: showWindow },
      { label: 'Back up now', click: () => runBackup('tray') },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ]));
  } catch (e) { log('Tray failed:', e.message); tray = null; }
}

// Opens a link in the default browser (KDE first, like OneScreen).
function openLink(url) {
  const { spawn } = require('child_process');
  if (process.platform !== 'linux') { shell.openExternal(url); return; }
  const tries = [['kde-open', [url]], ['xdg-open', [url]]];
  const next = (i) => {
    if (i >= tries.length) { shell.openExternal(url); return; }
    const c = spawn(tries[i][0], tries[i][1], { detached: true, stdio: 'ignore' });
    c.on('error', () => next(i + 1));
    c.unref();
  };
  next(0);
}

function notify(title, body) {
  try { if (Notification.isSupported()) new Notification({ title, body, icon: ICON }).show(); } catch { /* ignore */ }
}

// ---------- state for the UI ----------
function state() {
  const sec = store.get();
  const secrets = store.getSecrets();
  return {
    version: app.getVersion(),
    settings: sec,
    streamRoot: streamRoot(),
    toolsDir: toolsDir(),
    github: { user: secrets.githubUser || null, avatar: secrets.githubAvatar || null, clientIdSet: !!clientId(), expired: !!secrets.githubTokenBad, locked: !!store.secretsLocked },
    hasPassword: !!secrets.recoveryPassword,
    apps: apps.list().map((a) => ({ ...(a.id === config.SELF_ID && !a.icon ? { ...a, icon: ICON } : a), restartNeeded: restartNeeded.has(a.id) || !!a.runningOld })),
    busy,
    logFile: logFile(),
    obsRunning: obsRunning(),
    keyring: keyringInfo(),
    selfInstall: selfInstallInfo(),
    pendingBackup: backups.pendingInfo(),
  };
}
function pushState() { send('state', state()); }

// How the GitHub sign-in and recovery password are protected on this PC.
function keyringInfo() {
  let backend = 'unknown';
  try { if (safeStorage.getSelectedStorageBackend) backend = safeStorage.getSelectedStorageBackend(); } catch { /* older Electron */ }
  let available = false;
  try { available = safeStorage.isEncryptionAvailable(); } catch { /* no */ }
  const strong = available && !['basic_text', 'unknown'].includes(backend);
  return { backend, strong };
}

function obsRunning() {
  try {
    return fs.readdirSync('/proc').some((p) => /^\d+$/.test(p) && (() => { try { return fs.readFileSync(`/proc/${p}/comm`, 'utf8').trim() === 'obs'; } catch { return false; } })());
  } catch { return false; }
}

function setBusy(b) { busy = b; send('busy', busy); }

// ---------- GitHub sign-in ----------
let loginAbort = null;
async function startLogin() {
  const id = clientId();
  if (!id) throw new Error('Add the GitHub Client ID in Settings first');
  const d = await GitHub.startDeviceLogin(id);
  openLink(d.verification_uri);
  const abort = { stop: false };
  if (loginAbort) loginAbort.stop = true;
  loginAbort = abort;
  (async () => {
    let interval = (d.interval || 5) * 1000;
    const until = Date.now() + (d.expires_in || 900) * 1000;
    while (!abort.stop && Date.now() < until) {
      await new Promise((r) => setTimeout(r, interval));
      if (abort.stop) return;
      let r;
      try { r = await GitHub.pollDeviceLogin(id, d.device_code); } catch (e) { log('Login poll failed:', e.message); continue; }
      if (r.access_token) {
        store.setSecrets({ githubToken: r.access_token, githubTokenBad: null });
        try {
          const me = await gh.me();
          store.setSecrets({ githubUser: me.login, githubAvatar: me.avatar_url });
          log(`Signed in to GitHub as ${me.login}`);
        } catch (e) { log('Could not read GitHub user:', e.message); }
        send('login', { ok: true });
        refreshApps().catch(() => {});
        pushState();
        return;
      }
      if (r.error === 'slow_down') interval += 5000;
      else if (r.error && r.error !== 'authorization_pending') { send('login', { ok: false, error: r.error_description || r.error }); return; }
    }
    if (!abort.stop) send('login', { ok: false, error: 'The sign-in code expired. Try again.' });
  })();
  return { code: d.user_code, url: d.verification_uri };
}

// ---------- apps ----------
async function refreshApps() {
  if (!store.getSecrets().githubToken) return state().apps;
  try { await apps.refreshRemote(); } catch (e) { log('Refresh failed:', e.message); throw e; } finally { pushState(); }
  return state().apps;
}

// Tools that were updated while open (and OBS was running), waiting for a restart.
const restartNeeded = new Set();
function wasRunning(id) { try { return !!id && id !== config.SELF_ID && apps.runningPids(id).length > 0; } catch { return false; } }
// After an update, an open tool still runs the old version. Restart it, unless OBS is open:
// then the stream might be live, so ask instead.
async function afterUpdate(id, running) {
  if (!running) return;
  const a = apps.findInstalled(id);
  const name = a ? a.name : id;
  if (obsRunning()) {
    restartNeeded.add(id);
    notify(`${name} updated`, `It's still running the old version so your stream isn't interrupted. Restart it from Stream Hub when you're ready.`);
    return;
  }
  try {
    await apps.restartApp(id, openLink);
    restartNeeded.delete(id);
    notify(`${name} restarted`, 'It\'s now running the new version.');
  } catch (e) { log(`Restart of ${id} failed:`, e.message); restartNeeded.add(id); }
}

let stoppingInstall = false;
async function installApp(id) {
  if (busy) throw new Error(busy.kind === 'backup' ? 'A backup is running. Pause it on the Backups page first.' : 'Wait for the current task to finish');
  stoppingInstall = false;
  const running = wasRunning(id);
  setBusy({ kind: 'install', id, text: 'Starting', pct: 0 });
  try {
    try {
      await apps.install(id, (p) => {
        if (stoppingInstall) { gh.stopDownloads(); return; }
        setBusy({ kind: 'install', id, text: p.text, pct: p.pct });
      });
    } catch (e) {
      if (stoppingInstall || e.stopped) { log(`Install of ${id} stopped`); throw new Error('Stopped. Nothing was changed.'); }
      throw e;
    }
    log(`Installed ${id}`);
    setBusy(null);
    await afterUpdate(id, running);
    if (id === config.SELF_ID && app.isPackaged) {
      // Hub just replaced its own files: start the new copy.
      notify('Stream Hub updated', 'Restarting the new version.');
      quitting = true;
      app.relaunch({ execPath: launchCommand()[0], args: process.argv.slice(1).filter((a) => a !== '--install' && !a.startsWith('--ozone')) });
      setTimeout(() => app.exit(0), 300);
    }
  } finally { setBusy(null); pushState(); }
}

async function updateAll(auto = false) {
  const list = state().apps.filter((a) => a.installed && a.updateAvailable && a.canInstall && a.id !== config.SELF_ID);
  for (const a of list) {
    try { await installApp(a.id); if (auto) notify('Updated', `${a.name} ${a.latestVersion}`); } catch (e) { log(`Update of ${a.id} failed:`, e.message); }
  }
  const self = state().apps.find((a) => a.id === config.SELF_ID && a.updateAvailable && a.canInstall);
  if (self && !auto) await installApp(self.id);
  else if (self && auto) notify('Stream Hub update ready', `Version ${self.latestVersion} is available. Open Stream Hub to update.`);
}

// ---------- backups ----------
async function runBackup(source) {
  if (busy) { if (source !== 'auto') notify('Stream Hub is busy', busy.text || ''); return null; }
  if (!store.getSecrets().githubToken) { if (source !== 'auto') showWindow(); throw new Error('Sign in to GitHub first'); }
  const resuming = !!backups.readPending();
  setBusy({ kind: 'backup', text: resuming ? 'Continuing the paused backup' : 'Starting backup', pct: 0 });
  if (source !== 'ui') notify(resuming ? 'Continuing your backup' : 'Backing up', 'Stream Hub is backing up in the background. Click the tray icon to see progress.');
  let lastPct = -1;
  try {
    const r = await backups.run((p) => {
      setBusy({ kind: 'backup', text: p.text, pct: p.pct });
      const pct = Math.round((p.pct || 0) * 100);
      if (tray && pct !== lastPct) { lastPct = pct; tray.setToolTip(`Stream Hub: ${p.text}`); }
    });
    log(`Backup ${r.tag} finished (${r.items} items, ${r.uploaded} bytes uploaded)`);
    notify('Backup finished', 'Your tools, OBS settings and stream assets are backed up.');
    return r;
  } catch (e) {
    if (e.cancelled) { log('Backup cancelled'); notify('Backup stopped', 'The unfinished backup was thrown away. Your earlier backups are not touched.'); throw e; }
    if (e.userPaused) { log('Backup paused by user'); notify('Backup paused', 'It waits until you press Continue on the Backups page.'); throw e; }
    log('Backup failed:', e);
    const paused = !!backups.readPending();
    notify(paused ? 'Backup paused' : 'Backup failed', paused ? `${e.message}. What's uploaded is kept; it carries on next time.` : e.message);
    throw e;
  } finally {
    if (tray) tray.setToolTip('Stream Hub');
    setBusy(null); pushState();
  }
}

async function runRestore(tag, password, keys) {
  if (busy) throw new Error('Wait for the current task to finish');
  setBusy({ kind: 'restore', text: 'Starting restore', pct: 0 });
  try {
    const report = await backups.restore(tag, password, keys, (p) => setBusy({ kind: 'restore', text: p.text, pct: p.pct }));
    // Remember the password on this PC so daily backups keep working.
    if (!store.getSecrets().recoveryPassword) store.setSecrets({ recoveryPassword: password });
    log('Restore finished', report);
    return report;
  } finally { setBusy(null); pushState(); }
}

// Daily backup and update check while Hub runs.
function startTimers() {
  const tick = async () => {
    const s = store.get();
    const secrets = store.getSecrets();
    try { apps.cleanupOld(); } catch { /* next time */ }
    if (!secrets.githubToken) return;
    if (secrets.recoveryPassword && !busy) {
      const last = s.backup.last ? Date.parse(s.backup.last) : 0;
      const pending = backups.readPending();
      const lastTry = s.backup.lastResult ? Date.parse(s.backup.lastResult.at) : 0;
      // A paused backup carries on by itself (every 30 min); otherwise back up once a day.
      if (pending && !pending.held && Date.now() - lastTry > 8 * 60 * 1000) runBackup('auto').catch(() => {});
      else if (!pending && s.backup.auto && Date.now() - last > 23 * 3600 * 1000) runBackup('auto').catch(() => {});
    }
  };
  setTimeout(tick, 2 * 60 * 1000);
  setInterval(tick, 10 * 60 * 1000);
  setInterval(() => refreshApps().then(() => { if (store.get().updates.auto) updateAll(true); }).catch(() => {}), 6 * 3600 * 1000);
}

// ---------- desktop integration ----------
function launchCommand() {
  if (!app.isPackaged) return [process.execPath, app.getAppPath()];
  const launcher = path.join(APP_DIR, 'streamhub');
  return [fs.existsSync(launcher) ? launcher : process.execPath];
}
function quoteExec(parts) { return parts.map((p) => (/[\s"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p)).join(' '); }

function installDesktop() {
  if (process.platform !== 'linux') return;
  const apps = path.join(os.homedir(), '.local', 'share', 'applications');
  const icons = path.join(os.homedir(), '.local', 'share', 'icons', 'hicolor', '512x512', 'apps');
  fs.mkdirSync(apps, { recursive: true });
  fs.mkdirSync(icons, { recursive: true });
  fs.copyFileSync(ICON, path.join(icons, 'streamhub.png'));
  const entry = (extra) => ['[Desktop Entry]', 'Type=Application', 'Name=Stream Hub', 'Comment=Install, update and back up your stream tools',
    `Exec=${quoteExec([...launchCommand(), ...extra])}`, 'Icon=streamhub', 'Terminal=false', 'Categories=AudioVideo;Utility;', 'StartupWMClass=Stream Hub', ''].join('\n');
  fs.writeFileSync(path.join(apps, 'streamhub.desktop'), entry([]));
  setAutostart(store.get().startAtLogin);
}

function setAutostart(on) {
  if (process.platform !== 'linux') return;
  const dir = path.join(os.homedir(), '.config', 'autostart');
  const file = path.join(dir, 'streamhub.desktop');
  if (!on) { try { fs.unlinkSync(file); } catch { /* none */ } return; }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, ['[Desktop Entry]', 'Type=Application', 'Name=Stream Hub', `Exec=${quoteExec([...launchCommand(), ...(store.get().startHidden ? ['--hidden'] : [])])}`,
    'Icon=streamhub', 'Terminal=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n'));
}

// Hub records its own version so it shows up correctly in its own list.
function recordSelf() {
  if (!app.isPackaged) return;
  try {
    const st = path.join(APP_DIR, '.streamhub-installed.json');
    let cur = {}; try { cur = JSON.parse(fs.readFileSync(st, 'utf8')); } catch { /* new */ }
    if (cur.version !== app.getVersion()) fs.writeFileSync(st, JSON.stringify({ ...cur, version: app.getVersion(), repo: cur.repo || 'biggayhub/stream-hub', at: new Date().toISOString() }, null, 2));
  } catch (e) { log('Could not record version:', e.message); }
}

// ---------- installing Hub itself ----------
// Run straight from an unpacked download, Hub offers a button that copies it into Stream/Tools/StreamHub.
function selfTarget() { return path.join(toolsDir(), 'StreamHub'); }
function selfInstallInfo() {
  if (!app.isPackaged || process.platform !== 'linux') return { needed: false };
  return { needed: path.resolve(APP_DIR) !== path.resolve(selfTarget()), target: selfTarget(), from: APP_DIR };
}

async function selfInstall() {
  const { spawn } = require('child_process');
  const { waitExit } = require('./vault');
  const target = selfTarget();
  const noAsar = process.noAsar;
  process.noAsar = true;
  try {
    fs.mkdirSync(target, { recursive: true });
    // Replace the program files, keep any data folder that's already there.
    for (const e of fs.readdirSync(target)) if (e !== 'data') fs.rmSync(path.join(target, e), { recursive: true, force: true });
    for (const e of fs.readdirSync(APP_DIR)) {
      if (e === 'data') continue;
      await waitExit(spawn('cp', ['-a', path.join(APP_DIR, e), path.join(target, e)], { stdio: ['ignore', 'ignore', 'pipe'] }), 'Copying');
    }
    // Bring settings and sign-in along from where this copy kept them.
    const data = path.join(target, 'data');
    fs.mkdirSync(data, { recursive: true });
    for (const f of ['settings.json', 'secrets.bin']) {
      const from = path.join(app.getPath('userData'), f);
      const to = path.join(data, f);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.copyFileSync(from, to);
    }
  } finally { process.noAsar = noAsar; }
  log(`Installed Stream Hub into ${target}`);
  // Hand over to the installed copy, which removes this one.
  app.releaseSingleInstanceLock();
  const passOn = process.argv.filter((a) => a === '--no-sandbox');
  const child = spawn(path.join(target, 'streamhub'), ['--install', `--cleanup=${APP_DIR}`, ...passOn], { detached: true, stdio: 'ignore' });
  child.unref();
  quitting = true;
  setTimeout(() => app.exit(0), 200);
}

// Deletes the unpacked download a self-install came from, if it really is a Stream Hub folder.
function cleanupOldCopy() {
  const arg = process.argv.find((a) => a.startsWith('--cleanup='));
  if (!arg) return;
  const dir = path.resolve(arg.slice('--cleanup='.length));
  if (dir === path.resolve(APP_DIR) || dir === '/' || dir === os.homedir()) return;
  if (!fs.existsSync(path.join(dir, 'streamhub-bin')) || !fs.existsSync(path.join(dir, 'streamhub.json'))) return;
  setTimeout(() => {
    const noAsar = process.noAsar;
    process.noAsar = true;
    try { fs.rmSync(dir, { recursive: true, force: true }); log(`Removed old copy ${dir}`); } catch (e) { log('Cleanup failed:', e.message); }
    finally { process.noAsar = noAsar; }
  }, 3000);
}

// ---------- IPC ----------
function wire() {
  const h = (name, fn) => ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (e) { log(`${name} failed:`, e.message); return { ok: false, error: e.message }; }
  });
  h('state', () => state());
  h('self:install', () => selfInstall());
  h('login', () => startLogin());
  h('logout', () => { if (loginAbort) loginAbort.stop = true; store.setSecrets({ githubToken: null, githubUser: null, githubAvatar: null }); apps.remote.clear(); pushState(); });
  h('apps:refresh', () => refreshApps());
  h('apps:install', (id) => installApp(id));
  h('apps:updateAll', () => updateAll(false));
  h('apps:installFile', async () => {
    if (busy) throw new Error('Wait for the current task to finish');
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose the app to install (a .zip or .tar.gz)', defaultPath: path.join(os.homedir(), 'Downloads'),
      properties: ['openFile'], filters: [{ name: 'App packages', extensions: ['zip', 'gz', 'tgz'] }, { name: 'All files', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    setBusy({ kind: 'install', id: '', text: 'Installing', pct: 0 });
    const runningBefore = new Set(apps.installed().filter((x) => wasRunning(x.id)).map((x) => x.id));
    try {
      const a = await apps.installFromFile(r.filePaths[0], (p) => setBusy({ kind: 'install', id: '', text: p.text, pct: p.pct }));
      log(`Installed ${a.id} from ${r.filePaths[0]}`);
      setBusy(null);
      await afterUpdate(a.id, runningBefore.has(a.id));
      return a.name;
    } finally { setBusy(null); pushState(); }
  });
  h('apps:launch', (id) => apps.launch(id, openLink));
  h('apps:quit', async (id) => { await apps.stopApp(id); restartNeeded.delete(id); apps.cleanupOld(); pushState(); return true; });
  h('apps:restart', async (id) => { await apps.restartApp(id, openLink); restartNeeded.delete(id); pushState(); return true; });
  h('apps:uninstall', (id, removeData) => { apps.uninstall(id, removeData); pushState(); });
  h('apps:openFolder', (id) => { const a = apps.findInstalled(id); shell.openPath(a ? a.dir : toolsDir()); });
  h('apps:addRepo', async (full) => {
    const m = String(full || '').trim().match(/(?:github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
    if (!m) throw new Error('Type it as owner/repo, for example biggayhub/my-tool');
    const info = await apps.remoteInfo(m[1]);
    if (!info) throw new Error(`${m[1]} has no streamhub.json (or Hub can't see it)`);
    const list = new Set(store.get().extraRepos); list.add(m[1]);
    store.set({ extraRepos: [...list] });
    await refreshApps();
    return info.manifest.name;
  });
  h('backup:plan', () => backups.planWithSizes());
  h('backup:list', () => backups.list());
  h('backup:details', (tag) => backups.details(tag));
  h('backup:run', () => runBackup('ui'));
  h('backup:cancel', async () => { const r = await backups.cancel(); pushState(); return r; });
  h('backup:pause', () => { const r = backups.pause(); pushState(); return r; });
  h('apps:stop', () => { if (busy && busy.kind === 'install') { stoppingInstall = true; gh.stopDownloads(); } return true; });
  h('backup:restore', (tag, password, keys) => runRestore(tag, password, keys));
  h('backup:setPassword', async (pw) => {
    if (!pw || String(pw).length < 12) throw new Error('Use at least 12 characters. A short sentence you can remember works well.');
    // If there are backups already, the password must match them.
    try {
      const list = await backups.list();
      if (list.length) {
        const m = await backups.details(list[0].tag);
        if (!backups.checkPassword(m, pw)) throw new Error('This doesn\'t match the password your existing backups use');
      }
    } catch (e) { if (/match/.test(e.message)) throw e; }
    store.setSecrets({ recoveryPassword: pw });
    pushState();
  });
  h('backup:addFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a folder to back up', defaultPath: streamRoot(), properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const abs = r.filePaths[0];
    const rel = path.relative(streamRoot(), abs);
    const tok = rel && !rel.startsWith('..') ? rel : (abs.startsWith(os.homedir()) ? `~${abs.slice(os.homedir().length)}` : abs);
    const folders = [...new Set([...store.get().backup.folders, tok])];
    store.set({ backup: { folders } });
    pushState();
    return tok;
  });
  h('settings:set', (patch) => {
    store.set(patch);
    if (patch && ('startAtLogin' in patch || 'startHidden' in patch)) setAutostart(store.get().startAtLogin);
    pushState();
  });
  h('settings:chooseStreamRoot', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose your Stream folder', defaultPath: streamRoot(), properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    store.set({ streamRoot: r.filePaths[0] });
    pushState();
    return r.filePaths[0];
  });
  h('openLink', (url) => openLink(url));
  h('openPath', (p) => shell.openPath(p));
  h('window', (action) => {
    if (!win) return;
    if (action === 'close') win.close();
    else if (action === 'min') win.minimize();
    else if (action === 'max') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  });
}

// ---------- start ----------
app.on('second-instance', () => showWindow());
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => { if (!tray) app.quit(); });

app.whenReady().then(async () => {
  store = new Store();
  gh = new GitHub(() => store.getSecrets().githubToken);
  apps = new Apps({ gh, toolsDir, cacheDir, log, extraRepos: () => store.get().extraRepos });
  backups = new Backups({ gh, apps, store, cacheDir, log, version: app.getVersion(), ctx: () => ({ streamRoot: streamRoot(), toolsDir: toolsDir() }) });
  log(`Stream Hub ${app.getVersion()} starting. Stream folder: ${streamRoot()}`);
  // GitHub said the saved sign-in no longer works: remember it and say so, instead of failing quietly.
  gh.onUnauthorized = () => {
    const s = store.getSecrets();
    if (!s.githubToken || s.githubTokenBad) return;
    try { store.setSecrets({ githubTokenBad: true }); } catch { return; }
    log('GitHub rejected the saved sign-in (401)');
    notify('Reconnect GitHub', 'GitHub stopped accepting Stream Hub\'s sign-in. Open Stream Hub and click Reconnect.');
    pushState();
  };
  // Check the sign-in shortly after start and every 6 hours.
  const checkSignIn = () => { if (store.getSecrets().githubToken) gh.me().catch(() => {}); pushState(); };
  setTimeout(checkSignIn, 20 * 1000);
  setInterval(checkSignIn, 6 * 3600 * 1000);
  recordSelf();
  try { apps.cleanupOld(); } catch { /* next time */ }
  // Keep the RUNNING / Restart badges current while the window is open.
  let runSig = '';
  setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    try {
      const sig = apps.list().map((a) => `${a.id}:${a.running ? 1 : 0}${a.runningOld ? 1 : 0}`).join(',');
      if (sig !== runSig) { runSig = sig; pushState(); }
    } catch { /* ignore */ }
  }, 5000);
  // A backup or restore that was cut off can leave files in the cache; remove them.
  for (const d of ['work', 'restore']) { try { fs.rmSync(path.join(cacheDir(), d), { recursive: true, force: true }); } catch { /* ignore */ } }
  log(`Sign-in storage: ${JSON.stringify(keyringInfo())}`);
  wire();
  buildTray();
  createWindow();
  if (INSTALLING) { try { installDesktop(); log('Installed menu entry'); } catch (e) { log('Desktop install failed:', e); } }
  cleanupOldCopy();
  if (!process.argv.includes('--hidden') || !tray) showWindow();
  if (store.get().updates.checkOnStart) refreshApps().then(() => { if (store.get().updates.auto) updateAll(true); }).catch(() => {});
  startTimers();
  if (process.env.STREAMHUB_SNAP) snapAndQuit(process.env.STREAMHUB_SNAP);
  // Dev aid for testing the Install button without clicking.
  if (process.env.STREAMHUB_TEST_SELF_INSTALL && selfInstallInfo().needed) setTimeout(() => selfInstall().catch((e) => log('Self-install failed:', e)), 1500);
});

// Dev aid: STREAMHUB_SNAP=/dir saves screenshots of each page, then quits.
async function snapAndQuit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  await new Promise((r) => setTimeout(r, 2500));
  for (const page of ['apps', 'backups', 'settings']) {
    await win.webContents.executeJavaScript(`window.__go && window.__go(${JSON.stringify(page)})`);
    await new Promise((r) => setTimeout(r, 900));
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `${page}.png`), img.toPNG());
  }
  quitting = true;
  app.exit(0);
}
