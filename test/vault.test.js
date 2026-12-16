const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vault = require('../src/main/vault');
const { fingerprint, toToken, fromToken } = require('../src/main/backup');
const { cmpVersion, pickAsset, normalizeManifest } = require('../src/main/apps');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'shub-')); }

test('pack, split, decrypt and unpack round trip', async () => {
  const root = tmpdir();
  const src = path.join(root, 'obs-studio');
  fs.mkdirSync(path.join(src, 'basic', 'scenes'), { recursive: true });
  fs.mkdirSync(path.join(src, 'logs'));
  fs.writeFileSync(path.join(src, 'basic', 'scenes', 'Main.json'), '{"scenes":[1,2,3]}');
  fs.writeFileSync(path.join(src, 'logs', 'big.txt'), 'x'.repeat(1000));
  const big = crypto.randomBytes(300000);
  fs.writeFileSync(path.join(src, 'blob.bin'), big);
  const enc = path.join(root, 'obs.shb');
  await vault.packEncrypted(src, enc, 'correct horse', { excludes: ['logs'] });
  assert.ok(!fs.readFileSync(enc).includes(Buffer.from('scenes":[1,2,3]')));
  // split into 3 parts like a large upload
  const all = fs.readFileSync(enc);
  const cut = [0, 1000, 200000, all.length];
  const parts = [];
  for (let i = 0; i < 3; i++) { const p = `${enc}.part${i + 1}`; fs.writeFileSync(p, all.subarray(cut[i], cut[i + 1])); parts.push(p); }
  const tgz = path.join(root, 'out.tar.gz');
  await vault.decryptParts(parts, 'correct horse', tgz);
  const dest = path.join(root, 'restore');
  const top = await vault.unpack(tgz, dest);
  assert.strictEqual(top, 'obs-studio');
  assert.strictEqual(fs.readFileSync(path.join(dest, 'obs-studio', 'basic', 'scenes', 'Main.json'), 'utf8'), '{"scenes":[1,2,3]}');
  assert.ok(fs.readFileSync(path.join(dest, 'obs-studio', 'blob.bin')).equals(big));
  assert.ok(!fs.existsSync(path.join(dest, 'obs-studio', 'logs')));
  await assert.rejects(vault.decryptParts(parts, 'wrong', tgz), /Wrong recovery password/);
});

test('key check', () => {
  const kc = vault.makeKeyCheck('pw1');
  assert.ok(vault.verifyKeyCheck('pw1', kc));
  assert.ok(!vault.verifyKeyCheck('pw2', kc));
});

test('fingerprint changes when a file changes', () => {
  const d = tmpdir();
  fs.writeFileSync(path.join(d, 'a'), '1');
  const a = fingerprint(d);
  fs.writeFileSync(path.join(d, 'a'), '22');
  assert.notStrictEqual(a.hash, fingerprint(d).hash);
});

test('path tokens', () => {
  const ctx = { streamRoot: path.join(os.homedir(), 'Desktop/projects/Stream'), toolsDir: path.join(os.homedir(), 'Desktop/projects/Stream/Tools') };
  assert.strictEqual(toToken(path.join(ctx.toolsDir, 'OneScreen/data'), ctx), '@tools/OneScreen/data');
  assert.strictEqual(toToken(path.join(ctx.streamRoot, 'Stingers'), ctx), '@stream/Stingers');
  assert.strictEqual(toToken(path.join(os.homedir(), '.config/obs-studio'), ctx), '~/.config/obs-studio');
  const ctx2 = { streamRoot: '/new/Stream', toolsDir: '/new/Stream/Tools' };
  assert.strictEqual(fromToken('@stream/Stingers', ctx2), '/new/Stream/Stingers');
});

test('versions and assets', () => {
  assert.strictEqual(cmpVersion('0.4.3', '0.4.10'), -1);
  assert.strictEqual(cmpVersion('v1.0.0', '1.0.0'), 0);
  const rel = { assets: [{ name: 'onescreen-0.4.3-win.zip' }, { name: 'OneScreen-0.4.3.AppImage' }, { name: 'onescreen-0.4.3.tar.gz' }, { name: 'onescreen-0.4.3.pacman' }] };
  assert.strictEqual(pickAsset(rel, {}).name, 'onescreen-0.4.3.tar.gz');
  const m = normalizeManifest({ name: 'My Cool Tool' });
  assert.strictEqual(m.id, 'my-cool-tool');
  assert.deepStrictEqual(m.data, ['data']);
});

test('old SHB1 files (0.1.x) still decrypt', async () => {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, 'd'));
  fs.writeFileSync(path.join(root, 'd', 'f.txt'), 'old');
  const tgz = path.join(root, 'in.tar.gz');
  require('child_process').execFileSync('tar', ['-czf', tgz, '-C', root, 'd']);
  const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync('pw-old-format', salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(fs.readFileSync(tgz)), c.final()]);
  const enc = path.join(root, 'old.shb');
  fs.writeFileSync(enc, Buffer.concat([Buffer.from('SHB1'), salt, iv, body, c.getAuthTag()]));
  const out = path.join(root, 'out.tar.gz');
  await vault.decryptParts([enc], 'pw-old-format', out);
  assert.strictEqual(await vault.unpack(out, path.join(root, 'r')), 'd');
  const kcOld = { salt: salt.toString('base64'), check: crypto.createHmac('sha256', key).update('stream-hub-keycheck').digest('base64') };
  assert.ok(vault.verifyKeyCheck('pw-old-format', kcOld));
});

test('new files use scrypt N=2^17', async () => {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, 'x'));
  const enc = path.join(root, 'x.shb');
  await vault.packEncrypted(path.join(root, 'x'), enc, 'some long password');
  const head = fs.readFileSync(enc).subarray(0, 5);
  assert.strictEqual(head.subarray(0, 4).toString(), 'SHB2');
  assert.strictEqual(head[4], 17);
  assert.strictEqual(vault.makeKeyCheck('a').logN, 17);
});
