// End-to-end: install an app from a fake GitHub, back it up with OBS + a folder, wipe everything, restore.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'shub-flow-'));
process.env.HOME = HOME; // os.homedir() follows HOME on Linux
const { Apps } = require('../src/main/apps');
const { Backups } = require('../src/main/backup');

class FakeGitHub {
  constructor(dir) { this.dir = dir; this.releases = {}; this.files = {}; this.repos = {}; this.n = 1; }
  async listMyRepos() { return Object.keys(this.repos).map((full) => ({ full_name: full, name: full.split('/')[1], topics: [], pushed_at: 'x' })); }
  async getRepo(full) { return this.repos[full] || null; }
  async createPrivateRepo(name) { this.repos[`mike/${name}`] = { private: true }; this.releases[`mike/${name}`] = []; }
  async getFile(full, p) { return (this.files[full] || {})[p] || null; }
  async downloadFile() { return false; }
  async latestRelease(full) { const r = (this.releases[full] || []).filter((x) => !x.draft); return r[r.length - 1] || null; }
  async listReleases(full) { return JSON.parse(JSON.stringify(this.releases[full] || [])); }
  async createRelease(full, tag, name, body, draft) { const r = { id: this.n++, tag_name: tag, name, body, draft, assets: [], created_at: new Date().toISOString(), full }; (this.releases[full] ||= []).push(r); return r; }
  rel(release) { return Object.values(this.releases).flat().find((r) => r.id === release.id); }
  async updateRelease(full, id, patch) { Object.assign(this.rel({ id }), patch); }
  async deleteRelease(full, release) { this.releases[full] = this.releases[full].filter((r) => r.id !== release.id); }
  addAssetFile(release, name, src, start = 0, end) {
    const buf = fs.readFileSync(src).subarray(start, end == null ? undefined : end + 1);
    const p = path.join(this.dir, `${this.n++}-${name}`); fs.writeFileSync(p, buf);
    this.rel(release).assets.push({ name, size: buf.length, url: p });
  }
  async uploadAsset(release, name, file, { start = 0, end } = {}) { this.addAssetFile(release, name, file, start, end); }
  async uploadText(release, name, text) { const p = path.join(this.dir, `${this.n++}-${name}`); fs.writeFileSync(p, text); this.rel(release).assets.push({ name, size: text.length, url: p }); }
  async downloadAsset(asset, dest) { fs.copyFileSync(asset.url, dest); return dest; }
  async assetText(asset) { return fs.readFileSync(asset.url, 'utf8'); }
}

function mkStore() {
  let data = { extraRepos: [], backup: { obs: true, folders: ['Stingers'], keep: 2, auto: true, last: null } };
  let secrets = { githubUser: 'mike', recoveryPassword: 'hunter2hunter2' };
  return { get: () => data, set: (p) => { data = { ...data, ...p, backup: { ...data.backup, ...(p.backup || {}) } }; return data; }, getSecrets: () => secrets, setSecrets: (p) => { secrets = { ...secrets, ...p }; } };
}

test('install, back up, wipe, restore', async () => {
  const stream = path.join(HOME, 'Desktop/projects/Stream');
  const tools = path.join(stream, 'Tools');
  const cache = path.join(HOME, '.cache/StreamHub');
  fs.mkdirSync(cache, { recursive: true });
  const gh = new FakeGitHub(fs.mkdtempSync(path.join(os.tmpdir(), 'shub-gh-')));

  // A fake app build: onescreen-0.4.3/ with a runnable script.
  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'shub-build-'));
  fs.mkdirSync(path.join(build, 'onescreen-0.4.3'));
  fs.writeFileSync(path.join(build, 'onescreen-0.4.3', 'onescreen'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  execFileSync('tar', ['-czf', path.join(build, 'onescreen-0.4.3.tar.gz'), '-C', build, 'onescreen-0.4.3']);
  gh.repos['mike/onescreen'] = { private: true };
  gh.files['mike/onescreen'] = { 'streamhub.json': JSON.stringify({ id: 'onescreen', name: 'OneScreen', folder: 'OneScreen', run: './onescreen', data: ['data'] }) };
  const rel = await gh.createRelease('mike/onescreen', 'v0.4.3', 'OneScreen 0.4.3', '', false);
  gh.addAssetFile(rel, 'onescreen-0.4.3.tar.gz', path.join(build, 'onescreen-0.4.3.tar.gz'));
  gh.addAssetFile(rel, 'onescreen-0.4.3-win.zip', path.join(build, 'onescreen-0.4.3.tar.gz'));

  const store = mkStore();
  const log = () => {};
  const apps = new Apps({ gh, toolsDir: () => tools, cacheDir: () => cache, log, extraRepos: () => [] });
  const backups = new Backups({ gh, apps, store, cacheDir: () => cache, log, version: 'test', ctx: () => ({ streamRoot: stream, toolsDir: tools }) });

  await apps.refreshRemote();
  let list = apps.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].installed, false);
  await apps.install('onescreen');
  assert.ok(fs.existsSync(path.join(tools, 'OneScreen', 'onescreen')));
  assert.ok(fs.existsSync(path.join(tools, 'OneScreen', 'data')));
  fs.writeFileSync(path.join(tools, 'OneScreen', 'data', 'auth.bin'), 'TWITCH-TOKEN');
  list = apps.list();
  assert.strictEqual(list[0].installedVersion, '0.4.3');
  assert.strictEqual(list[0].updateAvailable, false);

  // An update keeps the data folder.
  const rel2 = await gh.createRelease('mike/onescreen', 'v0.4.4', '', '', false);
  gh.addAssetFile(rel2, 'onescreen-0.4.4.tar.gz', path.join(build, 'onescreen-0.4.3.tar.gz'));
  await apps.refreshRemote();
  assert.strictEqual(apps.list()[0].updateAvailable, true);
  await apps.install('onescreen');
  assert.strictEqual(fs.readFileSync(path.join(tools, 'OneScreen', 'data', 'auth.bin'), 'utf8'), 'TWITCH-TOKEN');
  assert.strictEqual(apps.list()[0].installedVersion, '0.4.4');
  assert.deepStrictEqual(fs.readdirSync(tools).filter((n) => n.startsWith('.')), []);

  // OBS + Stingers
  const obs = path.join(HOME, '.config/obs-studio/basic/scenes');
  fs.mkdirSync(obs, { recursive: true });
  fs.writeFileSync(path.join(obs, 'Main.json'), '{"scene":"main"}');
  fs.mkdirSync(path.join(HOME, '.config/obs-studio/basic/profiles/Untitled'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.config/obs-studio/basic/profiles/Untitled/service.json'), '{"settings":{"key":"live_123456789_STREAMKEYSECRET"}}');
  fs.mkdirSync(path.join(HOME, '.config/obs-studio/logs'));
  fs.writeFileSync(path.join(HOME, '.config/obs-studio/logs/x.txt'), 'log');
  fs.mkdirSync(path.join(stream, 'Stingers'), { recursive: true });
  fs.writeFileSync(path.join(stream, 'Stingers', 'wipe.webm'), Buffer.alloc(5000, 7));

  const r1 = await backups.run();
  assert.strictEqual(r1.items, 3);
  const all = await backups.list();
  assert.strictEqual(all.length, 1);
  // No plaintext token in anything uploaded.
  for (const r of gh.releases['mike/stream-backups']) {
    for (const a of r.assets) {
      const bytes = fs.readFileSync(a.url);
      for (const secret of ['TWITCH-TOKEN', 'STREAMKEYSECRET', 'hunter2', 'scene":"main']) assert.ok(!bytes.includes(Buffer.from(secret)), `${secret} found in ${a.name}`);
    }
  }

  // Second backup with nothing changed reuses the first upload; a change re-uploads only that item.
  await new Promise((r) => setTimeout(r, 1100));
  fs.writeFileSync(path.join(obs, 'Main.json'), '{"scene":"main2"}');
  await backups.run();
  const m2 = await backups.details((await backups.list())[0].tag);
  const obsItem = m2.items.find((i) => i.key === 'obs');
  const stingItem = m2.items.find((i) => i.kind === 'folder');
  assert.notStrictEqual(obsItem.tag, stingItem.tag);
  // Third and fourth backups: prune to 2, but keep the release the Stingers item still points at.
  await new Promise((r) => setTimeout(r, 1100)); await backups.run();
  await new Promise((r) => setTimeout(r, 1100)); await backups.run();
  assert.strictEqual((await backups.list()).length, 4); // 2 kept + 2 older ones that still hold unchanged items
  assert.ok(gh.releases['mike/stream-backups'].some((r) => r.tag_name === stingItem.tag));

  // Disaster: wipe the whole PC.
  fs.rmSync(stream, { recursive: true, force: true });
  fs.rmSync(path.join(HOME, '.config/obs-studio'), { recursive: true, force: true });
  apps.remote.clear();

  const latest = (await backups.list())[0].tag;
  await assert.rejects(backups.restore(latest, 'wrong-password', []), /does not match/);
  const report = await backups.restore(latest, 'hunter2hunter2', []);
  assert.ok(report.every((r) => r.ok), JSON.stringify(report));
  assert.strictEqual(fs.readFileSync(path.join(tools, 'OneScreen', 'data', 'auth.bin'), 'utf8'), 'TWITCH-TOKEN');
  assert.ok(fs.existsSync(path.join(tools, 'OneScreen', 'onescreen')));
  assert.strictEqual(fs.readFileSync(path.join(HOME, '.config/obs-studio/basic/scenes/Main.json'), 'utf8'), '{"scene":"main2"}');
  assert.ok(!fs.existsSync(path.join(HOME, '.config/obs-studio/logs')));
  assert.ok(fs.readFileSync(path.join(HOME, '.config/obs-studio/basic/profiles/Untitled/service.json'), 'utf8').includes('STREAMKEYSECRET'));
  assert.strictEqual(fs.statSync(path.join(stream, 'Stingers', 'wipe.webm')).size, 5000);
  // Restoring over something that exists keeps the old copy.
  const again = await backups.restore(latest, 'hunter2hunter2', ['obs']);
  assert.ok(/before-restore/.test(again[0].note));
});
