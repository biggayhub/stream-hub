// After a Linux build, writes dist/app-patch.json and dist/app.asar so apps with the same Electron runtime
// can update by downloading only app.asar instead of the whole build. Used by Stream Hub's updater.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'dist', 'linux-unpacked');
const files = ['resources.pak', 'icudtl.dat', 'v8_context_snapshot.bin', 'libffmpeg.so'];
const runtime = files.map((f) => `${f}:${fs.statSync(path.join(dir, f)).size}`).join(' ');
fs.copyFileSync(path.join(dir, 'resources', 'app.asar'), path.join(dir, '..', 'app.asar'));
const patch = { runtime, files: [{ asset: 'app.asar', path: 'resources/app.asar' }] };
fs.writeFileSync(path.join(dir, '..', 'app-patch.json'), JSON.stringify(patch, null, 2));
console.log(JSON.stringify(patch));
