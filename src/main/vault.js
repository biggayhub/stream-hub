// Packs folders into encrypted archives and unpacks them again. No Electron here, so it can be tested with plain Node.
//
// Encrypted file format:
//   "SHB2" | log2(N) (1 byte) | salt (16) | iv (12) | AES-256-GCM ciphertext of a .tar.gz | tag (16)
//   "SHB1" | salt (16) | iv (12) | ciphertext | tag (16)          (0.1.x, N = 2^15; still readable)
// The key is scrypt(recovery password, salt, N, r=8, p=1). Nothing leaves the PC unencrypted.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const MAGIC1 = Buffer.from('SHB1');
const MAGIC2 = Buffer.from('SHB2');
// N = 2^17 (128 MB of memory per guess), the OWASP-recommended minimum for scrypt.
const LOG_N = 17;
const LOG_N_V1 = 15;

function deriveKey(password, salt, logN = LOG_N) {
  if (logN < 14 || logN > 20) throw new Error('Backup file has bad key settings');
  return crypto.scryptSync(String(password).normalize('NFC'), salt, 32, { N: 2 ** logN, r: 8, p: 1, maxmem: 2 ** logN * 8 * 128 * 2 });
}

// A small check value stored with each backup, so a wrong password is caught before anything is restored.
function makeKeyCheck(password) {
  const salt = crypto.randomBytes(16);
  const key = deriveKey(password, salt);
  return { logN: LOG_N, salt: salt.toString('base64'), check: crypto.createHmac('sha256', key).update('stream-hub-keycheck').digest('base64') };
}
function verifyKeyCheck(password, kc) {
  if (!kc) return true;
  const key = deriveKey(password, Buffer.from(kc.salt, 'base64'), kc.logN || LOG_N_V1);
  const want = Buffer.from(kc.check, 'base64');
  const got = crypto.createHmac('sha256', key).update('stream-hub-keycheck').digest();
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function runTar(args, opts = {}) {
  return spawn('tar', args, { stdio: ['ignore', opts.stdout || 'pipe', 'pipe'], ...opts.spawn });
}

function waitExit(child, what) {
  return new Promise((resolve, reject) => {
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      // GNU tar exits 1 when a file changed while it was read (OBS writing its config). The archive is still fine.
      if (code === 0 || code === 1) resolve(err);
      else reject(new Error(`${what} failed (tar exit ${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

function counter(onBytes) {
  let n = 0;
  return new Transform({ transform(chunk, _e, cb) { n += chunk.length; if (onBytes) onBytes(n); cb(null, chunk); } });
}

// Packs `srcPath` (a folder) into an encrypted file at `outFile`.
// excludes: tar --exclude patterns (relative names like "logs").
// With `entries`, packs just those names from inside srcPath, without the folder itself.
async function packEncrypted(srcPath, outFile, password, { excludes = [], onBytes, entries } = {}) {
  const parent = path.dirname(srcPath);
  const name = path.basename(srcPath);
  const args = ['-czf', '-', '--warning=no-file-changed', '--warning=no-file-removed'];
  // Patterns without "/" match a name at any depth; with "/" they're paths from the top of srcPath.
  const top = entries ? '.' : name;
  for (const e of excludes) args.push(e.includes('/') ? `--exclude=${top}/${e}` : `--exclude=${e}`);
  if (entries) args.push('-C', srcPath, '--', ...entries.map((x) => `./${x}`));
  else args.push('-C', parent, name);
  const tar = runTar(args);
  const tarDone = waitExit(tar, 'Packing');

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(password, salt), iv);
  const out = fs.createWriteStream(outFile, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC2, Buffer.from([LOG_N]), salt, iv]));
  await pipeline(tar.stdout, counter(onBytes), cipher, out, { end: false }).catch((e) => { tar.kill(); throw e; });
  await tarDone;
  await new Promise((resolve, reject) => out.end(cipher.getAuthTag(), (e) => (e ? reject(e) : resolve())));
  return fs.statSync(outFile).size;
}

// Decrypts one or more files (the parts of one archive, in order) to a plain .tar.gz, checking the tag at the end.
async function decryptParts(parts, password, outFile) {
  const total = parts.reduce((s, p) => s + fs.statSync(p).size, 0);
  if (total < 48) throw new Error('Backup file is too small or damaged');
  const head = Buffer.alloc(33);
  const fd = fs.openSync(parts[0], 'r');
  fs.readSync(fd, head, 0, 33, 0);
  fs.closeSync(fd);
  let logN; let off;
  if (head.subarray(0, 4).equals(MAGIC2)) { logN = head[4]; off = 5; }
  else if (head.subarray(0, 4).equals(MAGIC1)) { logN = LOG_N_V1; off = 4; }
  else throw new Error('Not a Stream Hub backup file');
  const salt = head.subarray(off, off + 16);
  const iv = head.subarray(off + 16, off + 28);
  const bodyStart = off + 28;
  // Read the tag from the last 16 bytes across the parts.
  const tag = readTail(parts, 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(password, salt, logN), iv);
  decipher.setAuthTag(tag);
  const out = fs.createWriteStream(outFile, { mode: 0o600 });
  const body = rangeStream(parts, bodyStart, total - 16 - 1);
  try {
    await pipeline(body, decipher, out);
  } catch (e) {
    try { fs.unlinkSync(outFile); } catch { /* ignore */ }
    if (/auth|unable to authenticate/i.test(String(e.message))) throw new Error('Wrong recovery password, or the backup is damaged');
    throw e;
  }
  return outFile;
}

function readTail(parts, n) {
  const bufs = [];
  let need = n;
  for (let i = parts.length - 1; i >= 0 && need > 0; i--) {
    const size = fs.statSync(parts[i]).size;
    const take = Math.min(size, need);
    const b = Buffer.alloc(take);
    const fd = fs.openSync(parts[i], 'r');
    fs.readSync(fd, b, 0, take, size - take);
    fs.closeSync(fd);
    bufs.unshift(b);
    need -= take;
  }
  return Buffer.concat(bufs);
}

// A readable stream over bytes [start, end] (inclusive) of several files laid end to end.
function rangeStream(parts, start, end) {
  const { PassThrough } = require('stream');
  const out = new PassThrough();
  (async () => {
    let offset = 0;
    for (const p of parts) {
      const size = fs.statSync(p).size;
      const a = Math.max(start, offset);
      const b = Math.min(end, offset + size - 1);
      if (a <= b) await pipeline(fs.createReadStream(p, { start: a - offset, end: b - offset }), out, { end: false });
      offset += size;
    }
    out.end();
  })().catch((e) => out.destroy(e));
  return out;
}

// Unpacks a plain .tar.gz made by packEncrypted into `destParent`. Returns the top folder name inside it.
async function unpack(tarGz, destParent) {
  fs.mkdirSync(destParent, { recursive: true });
  const list = runTar(['-tzf', tarGz]);
  let names = '';
  list.stdout.on('data', (d) => { names += d.toString(); });
  await waitExit(list, 'Reading backup');
  const tops = new Set(names.split('\n').filter(Boolean).map((n) => n.replace(/^\.\//, '').split('/')[0]));
  for (const n of names.split('\n')) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error('Backup contains an unsafe path');
  }
  const x = runTar(['-xzf', tarGz, '-C', destParent]);
  await waitExit(x, 'Unpacking');
  return [...tops][0];
}

// Unpacks a plain .tar.gz straight into `dir` (for archives made with `entries`).
async function unpackInto(tarGz, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const list = runTar(['-tzf', tarGz]);
  let names = '';
  list.stdout.on('data', (d) => { names += d.toString(); });
  await waitExit(list, 'Reading backup');
  for (const n of names.split('\n')) {
    if (n.startsWith('/') || n.split('/').includes('..')) throw new Error('Backup contains an unsafe path');
  }
  await waitExit(runTar(['-xzf', tarGz, '-C', dir]), 'Unpacking');
}

module.exports = { unpackInto, packEncrypted, decryptParts, unpack, makeKeyCheck, verifyKeyCheck, deriveKey, waitExit, runTar };
