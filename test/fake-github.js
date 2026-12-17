// A pretend GitHub for tests: releases and assets live in a temp folder.
const fs = require('fs');
const path = require('path');

class FakeGitHub {
  constructor(dir) { this.dir = dir; this.releases = {}; this.files = {}; this.repos = {}; this.n = 1; }
  async listMyRepos() { return Object.keys(this.repos).map((full) => ({ full_name: full, name: full.split('/')[1], topics: [], pushed_at: 'x' })); }
  async getRepo(full) { return this.repos[full] || null; }
  async ensureFirstCommit(full) { if (this.repos[full].empty) { this.repos[full].empty = false; this.firstCommits = (this.firstCommits || 0) + 1; return true; } return false; }
  async createPrivateRepo(name) { this.repos[`mike/${name}`] = { private: true }; this.releases[`mike/${name}`] = []; }
  async getFile(full, p) { return (this.files[full] || {})[p] || null; }
  async downloadFile() { return false; }
  async latestRelease(full) { const r = (this.releases[full] || []).filter((x) => !x.draft); return r[r.length - 1] || null; }
  async listReleases(full) { return JSON.parse(JSON.stringify(this.releases[full] || [])); }
  async createRelease(full, tag, name, body, draft) { const r = { id: this.n++, tag_name: tag, name, body, draft, assets: [], created_at: new Date().toISOString(), full }; (this.releases[full] ||= []).push(r); return r; }
  rel(release) { return Object.values(this.releases).flat().find((r) => r.id === release.id); }
  async updateRelease(full, id, patch) {
    // Like GitHub: publishing needs a commit to tag.
    if (patch.draft === false && this.repos[full] && this.repos[full].empty) { const e = new Error('GitHub: Validation Failed'); e.status = 422; throw e; }
    Object.assign(this.rel({ id }), patch);
  }
  async getRelease(full, id) { const r = this.rel({ id }); return r ? JSON.parse(JSON.stringify(r)) : null; }
  async deleteAsset(full, assetId) { for (const r of Object.values(this.releases).flat()) r.assets = r.assets.filter((a) => a.id !== assetId); }
  async deleteRelease(full, release) { this.releases[full] = this.releases[full].filter((r) => r.id !== release.id); }
  addAssetFile(release, name, src, start = 0, end) {
    const buf = fs.readFileSync(src).subarray(start, end == null ? undefined : end + 1);
    const p = path.join(this.dir, `${this.n++}-${name}`); fs.writeFileSync(p, buf);
    this.rel(release).assets.push({ id: this.n++, name, size: buf.length, url: p, state: 'uploaded' });
  }
  async uploadAsset(release, name, file, { start = 0, end, onRequest } = {}) {
    this.uploads = (this.uploads || 0) + 1;
    (this.names ||= []).push(name);
    if (this.hang) {
      // Never finishes until the request is destroyed (a stuck connection).
      return new Promise((resolve, reject) => { onRequest && onRequest({ destroy: (e) => reject(e) }); this.hanging = true; });
    }
    if (this.failFrom && this.uploads >= this.failFrom) { const e = new Error('Network timed out'); throw e; }
    if (this.flakyEvery && this.uploads % this.flakyEvery === 0) {
      // Leave a half-uploaded piece behind, like a dropped connection does.
      this.rel(release).assets.push({ id: this.n++, name, size: 1, url: '/dev/null', state: 'starter' });
      throw new Error('socket hang up');
    }
    this.addAssetFile(release, name, file, start, end);
  }
  async uploadText(release, name, text) { if (this.rel(release).assets.some((a) => a.name === name)) { const e = new Error('Validation Failed'); e.status = 422; throw e; } const p = path.join(this.dir, `${this.n++}-${name}`); fs.writeFileSync(p, text); this.rel(release).assets.push({ id: this.n++, name, size: text.length, url: p, state: 'uploaded' }); }
  async downloadAsset(asset, dest) { fs.copyFileSync(asset.url, dest); return dest; }
  async assetText(asset) { return fs.readFileSync(asset.url, 'utf8'); }
}

function mkStore() {
  let data = { extraRepos: [], backup: { obs: true, folders: ['Stingers'], keep: 2, auto: true, last: null } };
  let secrets = { githubUser: 'mike', recoveryPassword: 'hunter2hunter2' };
  return { get: () => data, set: (p) => { data = { ...data, ...p, backup: { ...data.backup, ...(p.backup || {}) } }; return data; }, getSecrets: () => secrets, setSecrets: (p) => { secrets = { ...secrets, ...p }; } };
}

module.exports = { FakeGitHub, mkStore };
