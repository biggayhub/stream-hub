// A paused backup must follow the current setup when it resumes, never redo finished items, and be cancellable.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'shub-resume-'));
process.env.HOME = HOME;
const { Backups } = require('../src/main/backup');
const { FakeGitHub, mkStore } = require('./fake-github');

function setup() {
  const root = fs.mkdtempSync(path.join(HOME, 'case-'));
  const stream = path.join(root, 'Stream');
  const tools = path.join(stream, 'Tools');
  const cache = path.join(root, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const mk = (id, files) => {
    const dir = path.join(tools, id);
    for (const [rel, data] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, 'data', rel)), { recursive: true }); fs.writeFileSync(path.join(dir, 'data', rel), data); }
    return { id, name: id, dir, data: ['data'], backupExclude: [] };
  };
  const cue = mk('cue', { 'settings.json': '{"a":1}' });
  const cat = mk('memphis', { 'settings.json': '{"b":2}', 'engine/blob.bin': crypto.randomBytes(200 * 1024) });
  const apps = { installed: () => [cue, cat] };
  const store = mkStore();
  store.set({ backup: { obs: false, folders: [] } });
  const gh = new FakeGitHub(fs.mkdtempSync(path.join(root, 'gh-')));
  const backups = new Backups({ gh, apps, store, cacheDir: () => cache, log: () => {}, version: 'test', ctx: () => ({ streamRoot: stream, toolsDir: tools }) });
  backups.retryDelays = [1, 1];
  backups.piece = 4096;
  return { gh, backups, store, cue, cat };
}

test('resume follows new excludes and keeps finished items', async () => {
  const { gh, backups, cat } = setup();
  gh.failFrom = 12; // cue finishes, memphis dies partway
  await assert.rejects(backups.run(), /timed out/);
  const p = backups.readPending();
  const cueItem = p.items.find((i) => i.key.includes('cue'));
  const catItem = p.items.find((i) => i.key.includes('memphis'));
  assert.ok(cueItem.parts.length === 1, 'cue finished before the pause');
  assert.ok(catItem.parts.length > 0 && catItem.size > 200 * 1024, 'memphis was partway');

  // Memphis learns to leave engine/ out; the paused backup should notice.
  cat.backupExclude = ['engine'];
  gh.failFrom = 0; gh.names = [];
  const r = await backups.run();
  assert.ok(!gh.names.some((n) => n.startsWith(`${cueItem.key}.`)), 'cue was not uploaded again');
  assert.ok(r.uploaded < 8192, `only the small memphis copy was uploaded (${r.uploaded})`);
  const rel = gh.releases['mike/stream-backups'].find((x) => !x.draft);
  const manifest = JSON.parse(fs.readFileSync(rel.assets.find((a) => a.name === 'backup.json').url, 'utf8'));
  const m = manifest.items.find((i) => i.key === catItem.key);
  const leftovers = rel.assets.filter((a) => a.name.startsWith(`${catItem.key}.shb.`) && !m.parts.includes(a.name));
  assert.deepStrictEqual(leftovers, [], 'old big pieces were removed');
});

test('switching an item off drops it from a paused backup', async () => {
  const { gh, backups, store } = setup();
  gh.failFrom = 12;
  await assert.rejects(backups.run());
  const catKey = backups.readPending().items.find((i) => i.key.includes('memphis')).key;
  store.set({ backup: { skip: [catKey] } });
  gh.failFrom = 0;
  const r = await backups.run();
  assert.strictEqual(r.items, 1);
});

test('cancel stops a stuck upload and throws the unfinished backup away', async () => {
  const { gh, backups, store } = setup();
  gh.hang = true;
  const run = backups.run();
  while (!gh.hanging) await new Promise((res) => setTimeout(res, 10));
  await backups.cancel();
  await assert.rejects(run, /cancelled/);
  assert.strictEqual(backups.readPending(), null);
  assert.deepStrictEqual(gh.releases['mike/stream-backups'], []);
  assert.strictEqual(store.get().backup.lastResult.cancelled, true);
  assert.strictEqual(backups.busy, false);
});

test('cancel a paused backup', async () => {
  const { gh, backups } = setup();
  gh.failFrom = 3;
  await assert.rejects(backups.run());
  assert.ok(backups.readPending());
  const r = await backups.cancel();
  assert.strictEqual(r.running, false);
  assert.strictEqual(backups.readPending(), null);
  assert.deepStrictEqual(gh.releases['mike/stream-backups'], []);
});

test('a backup.json left from an earlier try does not block finishing', async () => {
  const { gh, backups } = setup();
  gh.failFrom = 12;
  await assert.rejects(backups.run());
  const p = backups.readPending();
  const draft = gh.releases['mike/stream-backups'].find((r) => r.id === p.releaseId);
  await gh.uploadText(draft, 'backup.json', '{"old":true}');
  gh.failFrom = 0;
  await backups.run();
  const rel = gh.releases['mike/stream-backups'].find((r) => !r.draft);
  const copies = rel.assets.filter((a) => a.name === 'backup.json');
  assert.strictEqual(copies.length, 1);
  assert.ok(!fs.readFileSync(copies[0].url, 'utf8').includes('"old"'));
});

test('pause keeps what is uploaded and waits; continue finishes it', async () => {
  const { gh, backups } = setup();
  gh.failFrom = 0;
  let n = 0;
  const orig = gh.uploadAsset.bind(gh);
  gh.uploadAsset = async (...a) => { n += 1; if (n === 6) gh.hang = true; return orig(...a); };
  const run = backups.run();
  while (!gh.hanging) await new Promise((res) => setTimeout(res, 10));
  backups.pause();
  await assert.rejects(run, /Paused by you/);
  const info = backups.pendingInfo();
  assert.strictEqual(info.held, true);
  assert.ok(info.done > 0);
  gh.hang = false; gh.hanging = false; gh.uploadAsset = orig;
  const r = await backups.run();
  assert.strictEqual(r.items, 2);
  assert.strictEqual(backups.readPending(), null);
});

test('an empty backup repo gets a first commit so the backup can be published', async () => {
  const { gh, backups } = setup();
  gh.repos['mike/stream-backups'] = { private: true, size: 0, empty: true };
  gh.releases['mike/stream-backups'] = [];
  const r = await backups.run();
  assert.strictEqual(gh.firstCommits, 1);
  assert.strictEqual(r.items, 2);
});
