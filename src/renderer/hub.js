// Stream Hub page logic.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (n) => Icons.svg(n);

let S = null;          // last state from the app
let busy = null;       // current task
let loginUrl = '';

async function call(fn, ...args) {
  const r = await window.hub[fn](...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}
async function safe(fn, ...args) {
  try { return await call(fn, ...args); } catch (e) { toast(e.message, 'err'); return undefined; }
}

function toast(text, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 7000 : 3500);
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}
function fmtWhen(iso) {
  if (!iso) return 'never';
  const d = new Date(iso);
  const mins = Math.round((Date.now() - d) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h} hour${h > 1 ? 's' : ''} ago`;
  return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function fileUrl(p) { return `file://${p.split('/').map(encodeURIComponent).join('/')}`; }

// ---------- navigation ----------
function go(page) {
  $$('#nav [data-page]').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${page}`));
  if (page === 'backups') loadBackups();
}
window.__go = go;
$$('#nav [data-page]').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));
$$('[data-win]').forEach((b) => b.addEventListener('click', () => window.hub.window(b.dataset.win)));
document.addEventListener('click', (e) => {
  const l = e.target.closest('[data-link]');
  if (l) { e.preventDefault(); window.hub.openLink(l.dataset.link); }
  if (e.target.closest('[data-action="login"]')) startLogin();
  if (e.target.closest('[data-close-sheet]')) closeSheets();
  if (!e.target.closest('.menu') && !e.target.closest('[data-menu]')) closeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSheets(); closeMenu(); } });

// ---------- render ----------
function render() {
  if (!S) return;
  const signed = !!S.github.user;
  const acc = $('#account');
  const expired = signed && S.github.expired;
  acc.className = `account${signed ? '' : ' out'}${expired ? ' expired' : ''}`;
  acc.innerHTML = signed
    ? `${S.github.avatar ? `<img src="${esc(S.github.avatar)}" alt="">` : ''}${esc(S.github.user)}${expired ? ' · Reconnect' : ''}`
    : `${icon('github')}${S.github.locked ? 'Keyring locked' : 'Sign in'}`;
  acc.title = expired ? 'GitHub stopped accepting the sign-in. Click to reconnect.' : '';
  acc.onclick = () => (expired ? startLogin() : signed ? go('settings') : startLogin());
  $('#nav-foot').innerHTML = `Stream Hub <b>${esc(S.version)}</b><br>${S.settings.backup.last ? `Backed up ${esc(fmtWhen(S.settings.backup.last))}` : 'Not backed up yet'}`;
  renderApps();
  renderBackupStatus();
  renderSettings();
  renderBusy();
}

function renderApps() {
  const signed = !!S.github.user;
  const list = S.apps;
  $('#welcome').classList.toggle('hidden', signed);
  $('#self-install').classList.toggle('hidden', !(S.selfInstall && S.selfInstall.needed));
  if (S.selfInstall && S.selfInstall.target) $('#self-target').textContent = S.selfInstall.target.replace(/^\/home\/[^/]+/, '~');
  $('#welcome-note').textContent = S.github.clientIdSet ? '' : 'First add the GitHub Client ID in Settings.';
  $('#apps-sub').textContent = `Everything installs into ${S.toolsDir.replace(/^\/home\/[^/]+/, '~')}`;
  const updates = list.filter((a) => a.installed && a.updateAvailable && a.canInstall);
  $('#update-all').classList.toggle('hidden', updates.length < 2);
  const badge = $('#update-count');
  badge.textContent = updates.length; badge.classList.toggle('hidden', !updates.length);
  $('#add-app').classList.toggle('hidden', !signed);

  const box = $('#app-list');
  if (!list.length) {
    box.innerHTML = signed ? '<div class="empty card">No tools found yet. Give a GitHub repo the topic <b>stream-hub</b>, or add one below.</div>' : '';
    return;
  }
  box.innerHTML = list.map((a) => {
    const working = busy && busy.kind === 'install' && busy.id === a.id;
    const iconHtml = a.icon ? `<img class="app-icon" src="${fileUrl(a.icon)}" alt="">` : `<div class="app-icon">${esc(a.name[0] || '?')}</div>`;
    let status = '';
    if (a.installed && a.updateAvailable) status = `<span class="tag update">UPDATE ${esc(a.latestVersion)}</span>`;
    else if (a.installed && a.latestVersion) status = '<span class="tag ok">UP TO DATE</span>';
    if (a.running) status += ' <span class="tag run">RUNNING</span>';
    const ver = a.installed ? `Version ${esc(a.installedVersion || '?')}` : (a.latestVersion ? `Version ${esc(a.latestVersion)} available` : 'No build published yet');
    const self = a.id === 'stream-hub';
    let actions = '';
    if (working) actions = `<span class="progress-text">${esc(busy.text || '')}</span><button class="btn" data-stop-install>Stop</button>`;
    else if (!a.installed) actions = `<button class="btn primary" data-install="${esc(a.id)}" ${a.canInstall && !busy ? '' : 'disabled'}>${icon('download')}Install</button>`;
    else {
      if (a.updateAvailable && a.canInstall) actions += `<button class="btn primary" data-install="${esc(a.id)}" ${busy ? 'disabled' : ''}>${icon('download')}${self ? 'Update & restart' : 'Update'}</button>`;
      if (!self && a.hasRun && a.restartNeeded) actions += `<button class="btn primary" data-restart="${esc(a.id)}" title="It's still running the old version">${icon('play')}Restart to finish update</button>`;
      else if (!self && a.hasRun) actions += `<button class="btn" data-launch="${esc(a.id)}">${icon('play')}Open</button>`;
      actions += `<button class="icon-btn" data-menu="${esc(a.id)}" title="More">${icon('more')}</button>`;
    }
    return `<div class="app">
      ${iconHtml}
      <div><div class="app-name">${esc(a.name)} ${status}</div>
        <div class="app-desc">${esc(a.description)}</div>
        <div class="app-meta">${ver}${a.installed ? ` · ${esc(a.folder)}` : ''}</div></div>
      <div class="app-actions">${actions}</div>
      ${working ? `<div class="progress" style="width:${Math.round((busy.pct || 0) * 100)}%"></div>` : ''}
    </div>`;
  }).join('');
  $$('[data-install]', box).forEach((b) => b.onclick = () => install(b.dataset.install));
  $$('[data-stop-install]', box).forEach((b) => b.onclick = async () => { b.disabled = true; b.textContent = 'Stopping…'; await safe('appsStop'); });
  $$('[data-restart]', box).forEach((b) => b.onclick = async () => { b.disabled = true; const n = S.apps.find((x) => x.id === b.dataset.restart); if (await safe('restartApp', b.dataset.restart) !== undefined) toast(`${n.name} restarted on the new version`, 'ok'); });
  $$('[data-launch]', box).forEach((b) => b.onclick = async () => { const n = S.apps.find((x) => x.id === b.dataset.launch); if (await safe('launch', b.dataset.launch) !== undefined) toast(`Opening ${n.name}`); });
  $$('[data-menu]', box).forEach((b) => b.onclick = (e) => openMenu(e, S.apps.find((x) => x.id === b.dataset.menu)));
}

async function install(id) {
  const a = S.apps.find((x) => x.id === id);
  const r = await safe('install', id);
  if (r !== undefined) toast(`${a.name} is ready`, 'ok');
}

let menuEl = null;
function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
function openMenu(e, a) {
  closeMenu();
  menuEl = document.createElement('div');
  menuEl.className = 'menu';
  const self = a.id === 'stream-hub';
  menuEl.innerHTML = `
    ${a.running && !self ? `<button data-m="restart">${icon('refresh')}Restart</button><button data-m="quit">${icon('close')}Quit</button>` : ''}
    <button data-m="folder">${icon('folder')}Show in folder</button>
    ${a.repo ? `<button data-m="github">${icon('github')}Open on GitHub</button>` : ''}
    ${a.canInstall && !self ? `<button data-m="reinstall">${icon('refresh')}Reinstall</button>` : ''}
    ${self ? '' : `<button data-m="remove" class="red">${icon('trash')}Uninstall…</button>`}`;
  document.body.appendChild(menuEl);
  const r = e.currentTarget.getBoundingClientRect();
  menuEl.style.top = `${r.bottom + 4}px`;
  menuEl.style.left = `${Math.min(window.innerWidth - 210, r.right - 190)}px`;
  menuEl.onclick = async (ev) => {
    const m = ev.target.closest('[data-m]'); if (!m) return;
    closeMenu();
    if (m.dataset.m === 'folder') safe('openFolder', a.id);
    if (m.dataset.m === 'restart') { if (await safe('restartApp', a.id) !== undefined) toast(`${a.name} restarted`, 'ok'); }
    if (m.dataset.m === 'quit') { if (await safe('quitApp', a.id) !== undefined) toast(`${a.name} closed`); }
    if (m.dataset.m === 'github') window.hub.openLink(`https://github.com/${a.repo}`);
    if (m.dataset.m === 'reinstall') install(a.id);
    if (m.dataset.m === 'remove') {
      const ok = await confirmSheet(`Uninstall ${a.name}?`, 'Removes the app and its menu entry. Its settings and login are kept, so reinstalling picks up where you left off.', 'Uninstall', 'Also delete its settings and login');
      if (ok) { await safe('uninstall', a.id, ok.extra); toast(`${a.name} removed`); }
    }
  };
}

// ---------- busy ----------
function renderBusy() {
  const chip = $('#busy-chip');
  chip.classList.toggle('hidden', !busy);
  if (busy) $('#busy-text').textContent = `${busy.text || 'Working'}${busy.pct ? ` · ${Math.round(busy.pct * 100)}%` : ''}`;
  $('#backup-now').disabled = !!busy || !S || !S.github.user || !S.hasPassword;
  if (S) $('#backup-now').lastChild.textContent = S.pendingBackup ? 'Continue backup' : 'Back up now';
  $('#refresh').disabled = !!busy;
  if (busy && busy.kind === 'install') renderApps();
  renderBackupStatus();
}

// ---------- backups ----------
function renderBackupStatus() {
  if (!S) return;
  const el = $('#backup-status');
  const last = S.settings.backup.last;
  $('#password-card').classList.toggle('hidden', S.hasPassword || !S.github.user);
  if (busy && (busy.kind === 'backup' || busy.kind === 'restore')) {
    el.innerHTML = `<div class="status-dot run">${icon('cloud')}</div><div class="grow"><b>${esc(busy.text || 'Working')}</b><div class="bar"><div style="width:${Math.round((busy.pct || 0) * 100)}%"></div></div></div>`
      + (busy.kind === 'backup' ? '<div class="row"><button class="btn" id="cancel-backup">Stop</button><button class="btn" id="pause-backup">Pause</button></div>' : '');
    if (busy.kind === 'backup') {
      $('#cancel-backup').onclick = cancelBackup;
      $('#pause-backup').onclick = async () => { const b = $('#pause-backup'); b.disabled = true; b.textContent = 'Pausing…'; await safe('backupPause'); };
    }
    return;
  }
  if (!S.github.user) { el.innerHTML = `<div class="status-dot warn">${icon('alert')}</div><div class="grow"><b>Sign in to GitHub to back up</b><div class="muted small">Backups go to a private repo on your account.</div></div><button class="btn primary" data-action="login">Sign in</button>`; return; }
  if (!S.hasPassword) { el.innerHTML = `<div class="status-dot warn">${icon('lock')}</div><div class="grow"><b>Set a recovery password to start backing up</b><div class="muted small">Below. If you're restoring, pick a backup at the bottom instead.</div></div>`; return; }
  const res = S.settings.backup.lastResult;
  const pend = S.pendingBackup;
  if (pend) {
    const pct = pend.total ? Math.round((pend.done / pend.total) * 100) : 0;
    el.innerHTML = `<div class="status-dot warn">${icon('alert')}</div><div class="grow"><b>Backup paused at ${pct}% (${fmtBytes(pend.done)} of ${fmtBytes(pend.total)} uploaded)</b>
      <div class="muted small">${pend.held ? 'Paused by you. What\'s uploaded is kept. It waits until you press Continue.' : `${esc(pend.reason || 'It was interrupted.')} What's uploaded is kept. It carries on by itself within 10 minutes, or now:`}</div>
      <div class="bar"><div style="width:${pct}%"></div></div></div><div class="row"><button class="btn" id="cancel-backup">Stop</button><button class="btn primary" id="resume-backup">Continue</button></div>`;
    $('#resume-backup').onclick = () => $('#backup-now').click();
    $('#cancel-backup').onclick = cancelBackup;
    return;
  }
  if (res && !res.ok && !res.cancelled) {
    el.innerHTML = `<div class="status-dot warn" style="color:var(--red);background:rgba(255,69,58,0.16)">${icon('alert')}</div><div class="grow"><b>Last backup failed ${esc(fmtWhen(res.at))}</b>
      <div class="muted small">${esc(res.error || '')}</div></div><button class="btn primary" id="retry-backup">Try again</button>`;
    $('#retry-backup').onclick = () => $('#backup-now').click();
    return;
  }
  const ok = last && Date.now() - Date.parse(last) < 3 * 86400000;
  el.innerHTML = `<div class="status-dot ${ok ? 'ok' : 'warn'}">${icon(ok ? 'check' : 'alert')}</div><div class="grow"><b>${last ? `Last backup ${esc(fmtWhen(last))}` : 'No backup yet'}</b>
    <div class="muted small">${res && res.ok && res.uploaded != null ? `${fmtBytes(res.uploaded)} uploaded (unchanged files are skipped). ` : ''}${S.settings.backup.auto ? 'Backs up once a day while Stream Hub is running (it sits in the tray).' : 'Automatic backups are off.'} Saved to ${esc(S.github.user)}/stream-backups (private).</div></div>`;
}

async function cancelBackup() {
  if (!confirm('Stop this backup? What it uploaded so far is thrown away. Your earlier backups are not touched.\n\nTo keep it for later, use Pause instead.')) return;
  const b = $('#cancel-backup'); if (b) { b.disabled = true; b.textContent = 'Stopping…'; }
  await safe('backupCancel');
}

let plan = [];
async function loadBackups() {
  if (!S || !S.github.user) { $('#plan').innerHTML = ''; $('#backup-list').innerHTML = '<div class="muted small">Sign in to see your backups.</div>'; }
  plan = (await safe('backupPlan')) || [];
  const kindIcon = { app: 'box', obs: 'monitor', folder: 'film' };
  const on = plan.filter((it) => it.exists && !it.skipped);
  const totalBytes = on.reduce((t, it) => t + (it.bytes || 0), 0);
  $('#plan').innerHTML = (plan.length ? plan.map((it) => `<div class="item ${it.exists && !it.skipped ? '' : 'missing'}">
      <div class="ic">${icon(kindIcon[it.kind] || 'folder')}</div>
      <div><div class="t">${esc(it.label)}</div><div class="s">${!it.exists ? 'Not found on this PC (skipped)' : it.skipped ? 'Not backed up (switched off)' : `${fmtBytes(it.bytes)} · ${it.files} files`} · <span class="mono">${esc(it.restoreTo)}</span></div></div>
      <div class="row">
        <label class="toggle" title="Back this up"><input type="checkbox" data-skip="${esc(it.key)}" ${it.skipped ? '' : 'checked'}><span></span></label>
        ${it.kind === 'folder' ? `<button class="icon-btn" data-unlist="${esc(it.folder || it.label)}" title="Remove from the list">${icon('close')}</button>` : ''}
      </div>
    </div>`).join('') : '<div class="muted small">Nothing to back up yet. Install a tool or add a folder.</div>')
    + (plan.length ? `<div class="plan-total"><span>Total to back up</span><b>${fmtBytes(totalBytes)}</b></div><div class="muted small">Browser caches, crash reports and logs are left out automatically. Only things that changed since the last backup are uploaded again.</div>` : '');
  $$('[data-unlist]').forEach((b) => b.onclick = async () => {
    const folders = S.settings.backup.folders.filter((f) => f !== b.dataset.unlist);
    await safe('setSettings', { backup: { folders } });
    loadBackups();
  });
  $$('[data-skip]').forEach((c) => c.onchange = async () => {
    const skip = new Set(S.settings.backup.skip || []);
    if (c.checked) skip.delete(c.dataset.skip); else skip.add(c.dataset.skip);
    await safe('setSettings', { backup: { skip: [...skip] } });
    loadBackups();
  });
  if (!S || !S.github.user) return;
  $('#backup-list').innerHTML = '<div class="muted small"><span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Loading backups…</div>';
  const list = await safe('backupList');
  if (!list) { $('#backup-list').innerHTML = '<div class="muted small">Could not load backups.</div>'; return; }
  $('#backup-list').innerHTML = list.length ? list.map((b) => `<div class="item">
      <div class="ic">${icon('cloud')}</div>
      <div><div class="t">${esc(new Date(b.created).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }))}</div>
      <div class="s">${esc(b.host)} · ${fmtBytes(b.size)} uploaded</div></div>
      <button class="btn" data-restore="${esc(b.tag)}">Restore…</button></div>`).join('') : '<div class="muted small">No backups yet.</div>';
  $$('[data-restore]').forEach((b) => b.onclick = () => openRestore(b.dataset.restore));
}

$('#backup-now').onclick = async () => {
  const r = await safe('backupRun');
  if (r) { toast(`Backup finished · ${fmtBytes(r.uploaded)} uploaded`, 'ok'); loadBackups(); }
};
$('#pw-save').onclick = async () => {
  const a = $('#pw1').value; const b = $('#pw2').value;
  if (a !== b) { toast('The two passwords don\'t match', 'err'); return; }
  if (await safe('setPassword', a) !== undefined) { $('#pw1').value = ''; $('#pw2').value = ''; toast('Recovery password saved on this PC', 'ok'); }
};
$('#opt-obs').onchange = async (e) => { await safe('setSettings', { backup: { obs: e.target.checked } }); loadBackups(); };
$('#add-folder').onclick = async () => { const f = await safe('addFolder'); if (f) { toast(`Added ${f}`); loadBackups(); } };

// ---------- restore ----------
let restoreTag = null;
async function openRestore(tag) {
  restoreTag = tag;
  const m = await safe('backupDetails', tag);
  if (!m) return;
  $('#restore-title').textContent = `Restore backup from ${new Date(m.created).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  $('#restore-sub').textContent = `Made on ${m.host}. Untick anything you don't want back. Missing apps are installed first.`;
  // Big folders are stored in several pieces; show each folder once.
  const rows = [];
  for (const it of m.items) {
    const key = it.group || it.key;
    const row = rows.find((r) => r.key === key);
    if (row) { row.bytes += it.bytes || 0; continue; }
    rows.push({ key, label: it.label, bytes: it.bytes || 0, restoreTo: it.restoreTo });
  }
  $('#restore-items').innerHTML = rows.map((it) => `<label class="item"><input type="checkbox" value="${esc(it.key)}" checked>
    <div><div class="t">${esc(it.label)}</div><div class="s">${fmtBytes(it.bytes)} · goes to <span class="mono">${esc(it.restoreTo)}</span></div></div><span></span></label>`).join('');
  $('#obs-warn').classList.toggle('hidden', !(S.obsRunning && m.items.some((i) => i.kind === 'obs')));
  $('#restore-pw').value = '';
  $('#restore-pw').classList.remove('hidden');
  $('#restore-items').classList.remove('hidden');
  $('#restore-report').classList.add('hidden');
  $('#restore-go').classList.remove('hidden');
  $('#restore-sheet').classList.remove('hidden');
  $('#restore-pw').focus();
}
$('#restore-go').onclick = async () => {
  const keys = $$('#restore-items input:checked').map((i) => i.value);
  const pw = $('#restore-pw').value;
  if (!pw) { toast('Type your recovery password', 'err'); return; }
  if (!keys.length) { toast('Pick at least one thing to restore', 'err'); return; }
  $('#restore-go').disabled = true;
  const report = await safe('restore', restoreTag, pw, keys);
  $('#restore-go').disabled = false;
  if (!report) return;
  $('#restore-pw').classList.add('hidden');
  $('#restore-items').classList.add('hidden');
  $('#restore-go').classList.add('hidden');
  const box = $('#restore-report');
  box.classList.remove('hidden');
  box.innerHTML = report.map((r) => `<div class="item"><div class="ic" style="color:${r.ok ? 'var(--green)' : 'var(--red)'}">${icon(r.ok ? 'check' : 'alert')}</div>
    <div><div class="t">${esc(r.label)}</div><div class="s">${esc(r.note)}</div></div><span></span></div>`).join('');
  toast(report.every((r) => r.ok) ? 'Everything is restored' : 'Restore finished with problems', report.every((r) => r.ok) ? 'ok' : 'err');
};

// ---------- settings ----------
function renderSettings() {
  const s = S.settings;
  $('#gh-account').innerHTML = S.github.user
    ? `<div class="row">${S.github.avatar ? `<img src="${esc(S.github.avatar)}" style="width:32px;height:32px;border-radius:50%" alt="">` : ''}<div><b>${esc(S.github.user)}</b><div class="muted small" ${S.github.expired ? 'style="color:var(--orange)"' : ''}>${S.github.expired ? 'Sign-in stopped working. Reconnect to keep backups and updates going.' : 'Signed in'}</div></div></div>
       <div class="row"><button class="btn ${S.github.expired ? 'primary' : ''}" data-action="login">${icon('github')}Reconnect</button><button class="btn ghost" id="logout">${icon('logout')}Sign out</button></div>`
    : S.github.locked ? `<div class="muted">Your desktop keyring is locked, so the saved sign-in can't be read yet. Unlock it or log out and back in.</div><button`
    : `<div class="muted">Not signed in</div><button class="btn primary" data-action="login">${icon('github')}Sign in with GitHub</button>`;
  const lo = $('#logout'); if (lo) lo.onclick = () => safe('logout');
  $('#keyring-note').innerHTML = S.keyring.strong
    ? `Your GitHub sign-in and recovery password are kept in Stream Hub's data folder, locked with your desktop keyring (${esc(S.keyring.backend)}). You can revoke Stream Hub's access any time on <a href="#" data-link="https://github.com/settings/applications">GitHub</a>.`
    : `<span style="color:var(--orange)">Your desktop keyring isn't available, so the GitHub sign-in and recovery password are only protected by file permissions on this PC.</span> You can revoke Stream Hub's access any time on <a href="#" data-link="https://github.com/settings/applications">GitHub</a>.`;
  if (!S.github.clientIdSet) $('#client-id-box').open = true;
  if (document.activeElement !== $('#client-id')) $('#client-id').value = s.githubClientId || '';
  $('#stream-root').textContent = S.streamRoot;
  $('#opt-login').checked = !!s.startAtLogin;
  $('#opt-hidden').checked = !!s.startHidden;
  $('#opt-autobackup').checked = !!s.backup.auto;
  $('#opt-autoupdate').checked = !!s.updates.auto;
  $('#opt-obs').checked = !!s.backup.obs;
  $('#opt-keep').value = String(s.backup.keep);
  $('#about').textContent = `Stream Hub ${S.version} · log: ${S.logFile}`;
}
$('#client-id-save').onclick = async () => { await safe('setSettings', { githubClientId: $('#client-id').value.trim() }); toast('Saved', 'ok'); };
$('#choose-root').onclick = () => safe('chooseStreamRoot');
$('#open-root').onclick = () => safe('openPath', S.streamRoot);
$('#open-log').onclick = () => safe('openPath', S.logFile);
$('#opt-login').onchange = (e) => safe('setSettings', { startAtLogin: e.target.checked });
$('#opt-hidden').onchange = (e) => safe('setSettings', { startHidden: e.target.checked });
$('#opt-autobackup').onchange = (e) => safe('setSettings', { backup: { auto: e.target.checked } });
$('#opt-autoupdate').onchange = (e) => safe('setSettings', { updates: { auto: e.target.checked } });
$('#opt-keep').onchange = (e) => safe('setSettings', { backup: { keep: Number(e.target.value) } });

// ---------- apps page actions ----------
$('#refresh').onclick = async () => {
  if (!S.github.user) { startLogin(); return; }
  $('#refresh').disabled = true;
  const r = await safe('refresh');
  $('#refresh').disabled = false;
  if (r) { const n = r.filter((a) => a.updateAvailable && a.installed).length; toast(n ? `${n} update${n > 1 ? 's' : ''} available` : 'Everything is up to date'); }
};
$('#update-all').onclick = () => safe('updateAll');
$('#install-file').onclick = async () => { const n = await safe('installFile'); if (n) toast(`${n} is installed. Find it in your app menu too.`, 'ok'); };
$('#add-repo-btn').onclick = async () => {
  const name = await safe('addRepo', $('#add-repo').value);
  if (name) { $('#add-repo').value = ''; toast(`Added ${name}`, 'ok'); }
};

$('#self-install-btn').onclick = async () => {
  $('#self-install-btn').disabled = true;
  $('#self-install-btn').textContent = 'Installing…';
  const r = await safe('selfInstall');
  if (r === undefined) { $('#self-install-btn').disabled = false; $('#self-install-btn').textContent = 'Install'; }
};

// ---------- sign-in ----------
async function startLogin() {
  if (S && !S.github.clientIdSet) { go('settings'); $('#client-id-box').open = true; $('#client-id').focus(); toast('Add the GitHub Client ID first', 'err'); return; }
  const r = await safe('login');
  if (!r) return;
  loginUrl = r.url;
  $('#login-code').textContent = r.code;
  $('#login-sheet').classList.remove('hidden');
}
$('#copy-code').onclick = () => { navigator.clipboard.writeText($('#login-code').textContent); toast('Code copied'); };
$('#open-device').onclick = () => window.hub.openLink(loginUrl || 'https://github.com/login/device');

// ---------- sheets ----------
function closeSheets() { $$('.sheet-bg').forEach((s) => s.classList.add('hidden')); if (confirmResolve) { confirmResolve(null); confirmResolve = null; } }
let confirmResolve = null;
function confirmSheet(title, body, go, extraLabel) {
  $('#confirm-title').textContent = title;
  $('#confirm-body').textContent = body;
  $('#confirm-go').textContent = go;
  $('#confirm-extra-wrap').classList.toggle('hidden', !extraLabel);
  $('#confirm-extra').checked = false;
  $('#confirm-extra-label').textContent = extraLabel || '';
  $('#confirm-sheet').classList.remove('hidden');
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $('#confirm-go').onclick = () => { const v = { extra: $('#confirm-extra').checked }; confirmResolve = null; $('#confirm-sheet').classList.add('hidden'); resolve(v); };
  });
}

// ---------- events from the app ----------
window.hub.on('state', (s) => { S = s; busy = s.busy; render(); });
window.hub.on('busy', (b) => { const was = busy; busy = b; renderBusy(); if (was && !b) renderApps(); });
window.hub.on('login', (r) => {
  $('#login-sheet').classList.add('hidden');
  if (r.ok) toast('Signed in to GitHub', 'ok'); else toast(r.error || 'Sign-in failed', 'err');
});

(async () => {
  S = await call('state');
  busy = S.busy;
  render();
  Icons.fill();
})();
