// Installing from a file, small (patch) updates, and uninstalling.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'shub-local-'));
process.env.HOME = HOME;
const { Apps, runtimeId } = require('../src/main/apps');

const tools = path.join(HOME, 'Stream/Tools');
const cache = path.join(HOME, '.cache/StreamHub');
fs.mkdirSync(cache, { recursive: true });

test('install from a zip, update from a newer zip, uninstall', async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'shub-src-'));
  const appDir = path.join(src, 'chat-wheel');
  fs.mkdirSync(appDir);
  fs.writeFileSync(path.join(appDir, 'streamhub.json'), JSON.stringify({ name: 'Chat Wheel', version: '1.0.0', run: 'python3 main.py' }));
  fs.writeFileSync(path.join(appDir, 'main.py'), 'print(1)');
  execFileSync('zip', ['-qr', path.join(src, 'wheel.zip'), 'chat-wheel'], { cwd: src });
  const apps = new Apps({ gh: null, toolsDir: () => tools, cacheDir: () => cache, log: () => {}, extraRepos: () => [] });
  const a = await apps.installFromFile(path.join(src, 'wheel.zip'));
  assert.strictEqual(a.id, 'chat-wheel');
  assert.ok(fs.existsSync(path.join(tools, 'Chat Wheel', 'main.py')));
  fs.writeFileSync(path.join(tools, 'Chat Wheel', 'data', 'settings.json'), '{"mine":1}');
  assert.ok(fs.existsSync(path.join(HOME, '.local/share/applications/streamhub-chat-wheel.desktop')));

  fs.writeFileSync(path.join(appDir, 'streamhub.json'), JSON.stringify({ name: 'Chat Wheel', version: '1.1.0', run: 'python3 main.py' }));
  execFileSync('tar', ['-czf', path.join(src, 'wheel.tar.gz'), '-C', src, 'chat-wheel']);
  const b = await apps.installFromFile(path.join(src, 'wheel.tar.gz'));
  assert.strictEqual(b.installedVersion, '1.1.0');
  assert.strictEqual(fs.readFileSync(path.join(tools, 'Chat Wheel', 'data', 'settings.json'), 'utf8'), '{"mine":1}');

  fs.mkdirSync(path.join(src, 'bad'));
  fs.writeFileSync(path.join(src, 'bad', 'x.txt'), 'x');
  execFileSync('tar', ['-czf', path.join(src, 'bad.tar.gz'), '-C', src, 'bad']);
  await assert.rejects(apps.installFromFile(path.join(src, 'bad.tar.gz')), /streamhub.json/);
  assert.deepStrictEqual(fs.readdirSync(tools).filter((n) => n.startsWith('.')), []);

  apps.uninstall('chat-wheel');
  assert.strictEqual(apps.installed().length, 0);
  assert.ok(fs.existsSync(path.join(tools, 'Chat Wheel', 'data', 'settings.json')), 'settings kept');
  assert.ok(!fs.existsSync(path.join(HOME, '.local/share/applications/streamhub-chat-wheel.desktop')));
  // Reinstall picks the settings back up.
  await apps.installFromFile(path.join(src, 'wheel.tar.gz'));
  assert.strictEqual(fs.readFileSync(path.join(tools, 'Chat Wheel', 'data', 'settings.json'), 'utf8'), '{"mine":1}');
  apps.uninstall('chat-wheel', true);
  assert.ok(!fs.existsSync(path.join(tools, 'Chat Wheel')));
});

test('small update downloads only app.asar when the runtime matches', async () => {
  const dir = path.join(tools, 'OneScreen');
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'));
  for (const f of ['resources.pak', 'icudtl.dat', 'v8_context_snapshot.bin', 'libffmpeg.so']) fs.writeFileSync(path.join(dir, f), Buffer.alloc(100 + f.length));
  fs.writeFileSync(path.join(dir, 'onescreen'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'OLD');
  fs.writeFileSync(path.join(dir, 'data', 'auth.bin'), 'TOKEN');
  fs.writeFileSync(path.join(dir, 'streamhub.json'), JSON.stringify({ id: 'onescreen', name: 'OneScreen', folder: 'OneScreen', run: './onescreen', version: '0.4.3' }));
  const assets = { 'app-patch.json': JSON.stringify({ runtime: runtimeId(dir), files: [{ asset: 'app.asar', path: 'resources/app.asar' }] }), 'app.asar': 'NEW' };
  let fullDownloads = 0;
  const gh = {
    assetText: async (a) => assets[a.name],
    downloadAsset: async (a, dest) => { if (a.name.endsWith('.tar.gz')) fullDownloads++; fs.writeFileSync(dest, assets[a.name]); },
  };
  const apps = new Apps({ gh, toolsDir: () => tools, cacheDir: () => cache, log: () => {}, extraRepos: () => [] });
  apps.remote.set('onescreen', { repo: 'mike/onescreen', version: '0.4.4', manifest: { id: 'onescreen', name: 'OneScreen', folder: 'OneScreen', run: './onescreen', data: ['data'] },
    asset: { name: 'onescreen-0.4.4.tar.gz' }, release: { assets: [{ name: 'app-patch.json' }, { name: 'app.asar' }, { name: 'onescreen-0.4.4.tar.gz' }] } });
  await apps.install('onescreen');
  assert.strictEqual(fullDownloads, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'resources', 'app.asar'), 'utf8'), 'NEW');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'data', 'auth.bin'), 'utf8'), 'TOKEN');
  assert.ok(fs.statSync(path.join(dir, 'onescreen')).mode & 0o100, 'still executable');
  assert.strictEqual(apps.findInstalled('onescreen').installedVersion, '0.4.4');
});

test('updating an open tool keeps its old files until it is restarted', async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'shub-run-'));
  const appDir = path.join(src, 'ticker');
  fs.mkdirSync(appDir);
  // "exec sleep" keeps the tool's process alive with its working folder inside the install.
  const write = (v) => { fs.writeFileSync(path.join(appDir, 'streamhub.json'), JSON.stringify({ id: 'ticker', name: 'Ticker', version: v, run: `echo ${v} > data/ran; exec sleep 30` })); execFileSync('tar', ['-czf', path.join(src, `t-${v}.tar.gz`), '-C', src, 'ticker']); };
  write('1.0.0');
  const apps = new Apps({ gh: null, toolsDir: () => tools, cacheDir: () => cache, log: () => {}, extraRepos: () => [] });
  await apps.installFromFile(path.join(src, 't-1.0.0.tar.gz'));
  apps.launch('ticker');
  const waitFor = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 100)); };
  await waitFor(() => apps.runningPids('ticker').length > 0);
  const oldPids = apps.runningPids('ticker');
  assert.ok(oldPids.length > 0, 'running');

  write('1.1.0');
  await apps.installFromFile(path.join(src, 't-1.1.0.tar.gz'));
  const leftovers = () => fs.readdirSync(tools).filter((n) => n.startsWith('.Ticker.old-'));
  assert.strictEqual(leftovers().length, 1, 'old files kept while it runs');
  apps.cleanupOld();
  assert.strictEqual(leftovers().length, 1, 'still in use');

  await apps.restartApp('ticker');
  await waitFor(() => fs.existsSync(path.join(tools, 'Ticker', 'data', 'ran')) && fs.readFileSync(path.join(tools, 'Ticker', 'data', 'ran'), 'utf8').trim() === '1.1.0');
  assert.strictEqual(fs.readFileSync(path.join(tools, 'Ticker', 'data', 'ran'), 'utf8').trim(), '1.1.0');
  for (const p of oldPids) assert.throws(() => process.kill(p, 0), 'old copy closed');
  assert.strictEqual(leftovers().length, 0, 'old files removed');
  await apps.stopApp('ticker');
  assert.strictEqual(apps.runningPids('ticker').length, 0);
});
