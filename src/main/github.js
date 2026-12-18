// Talks to GitHub: device-code sign-in, repos, releases, and streaming uploads/downloads with progress.
// Uses Node's https module so big files stream from and to disk instead of sitting in memory.
const fs = require('fs');
const https = require('https');
const { URL } = require('url');

const API = 'https://api.github.com';
const UA = 'StreamHub';

// ---------- low-level request ----------
// opts: { method, headers, body (string|Buffer), bodyFile {path,start,end}, toFile, onProgress, redirects }
function request(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = { 'User-Agent': UA, ...(opts.headers || {}) };
    let bodyLen = null;
    if (opts.body != null) { bodyLen = Buffer.byteLength(opts.body); headers['Content-Length'] = bodyLen; }
    if (opts.bodyFile) { bodyLen = opts.bodyFile.end - opts.bodyFile.start + 1; headers['Content-Length'] = bodyLen; }
    const req = https.request({ method: opts.method || 'GET', hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, headers }, (res) => {
      const status = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if ((opts.redirects || 0) > 5) return reject(new Error('Too many redirects'));
        const next = new URL(res.headers.location, url).toString();
        // Signed download links (S3 / release-assets) must not get our GitHub token.
        const h = { ...(opts.headers || {}) };
        if (new URL(next).hostname !== u.hostname) delete h.Authorization;
        const method = status === 303 ? 'GET' : opts.method;
        return resolve(request(next, { ...opts, method, headers: h, redirects: (opts.redirects || 0) + 1 }));
      }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      if (opts.toFile && status >= 200 && status < 300) {
        const out = fs.createWriteStream(opts.toFile);
        res.on('data', (c) => { got += c.length; if (opts.onProgress) opts.onProgress(got, total); });
        res.pipe(out);
        out.on('finish', () => resolve({ status, headers: res.headers, file: opts.toFile }));
        out.on('error', reject);
        res.on('error', reject);
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
        resolve({ status, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (opts.onRequest) opts.onRequest(req);
    req.setTimeout(opts.timeout || 120000, () => req.destroy(new Error('Network timed out')));
    if (opts.bodyFile) {
      let sent = 0;
      const rs = fs.createReadStream(opts.bodyFile.path, { start: opts.bodyFile.start, end: opts.bodyFile.end });
      rs.on('data', (c) => { sent += c.length; if (opts.onProgress) opts.onProgress(sent, bodyLen); });
      rs.on('error', (e) => req.destroy(e));
      // On a slow upload the last few MB can sit in the network buffer for minutes with no events.
      // Once everything is handed over, wait long enough for it to drain (at least 10 KB/s) instead of
      // calling it dead after the short idle timeout.
      rs.on('end', () => { if (opts.drainTimeout) req.setTimeout(opts.drainTimeout, () => req.destroy(new Error('Network timed out'))); });
      rs.pipe(req);
    } else {
      if (opts.body != null) req.write(opts.body);
      req.end();
    }
  });
}

class GitHubError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

class GitHub {
  constructor(getToken) { this.getToken = getToken; this.downloads = new Set(); }

  // Stops every download in progress (used by Stop on an install or update).
  stopDownloads() { for (const r of this.downloads) r.destroy(Object.assign(new Error('Stopped'), { stopped: true })); }

  headers(extra) {
    const h = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(extra || {}) };
    const t = this.getToken();
    if (t) h.Authorization = `Bearer ${t}`;
    return h;
  }

  async api(method, path, body, extraHeaders) {
    const url = path.startsWith('http') ? path : API + path;
    const opts = { method, headers: this.headers(extraHeaders) };
    if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
    const r = await request(url, opts);
    if (r.status === 404) return null;
    if (r.status >= 400) {
      let msg = (r.json && r.json.message) || r.text || `HTTP ${r.status}`;
      // "Validation Failed" alone says nothing; add GitHub's details so the log shows the real reason.
      const det = r.json && Array.isArray(r.json.errors) ? r.json.errors.map((e) => e.message || [e.field, e.code].filter(Boolean).join(' ')).filter(Boolean) : [];
      if (det.length) msg += ` (${det.join('; ')})`;
      if (r.status === 401) {
        if (this.onUnauthorized) { try { this.onUnauthorized(); } catch { /* ignore */ } }
        throw new GitHubError('GitHub sign-in stopped working. Click your name at the top right and choose Reconnect.', 401);
      }
      throw new GitHubError(`GitHub: ${msg}`, r.status);
    }
    return r.json;
  }

  // ---------- sign-in (device flow) ----------
  static async startDeviceLogin(clientId) {
    const r = await request('https://github.com/login/device/code', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, scope: 'repo' }),
    });
    if (!r.json || !r.json.device_code) throw new Error((r.json && (r.json.error_description || r.json.error)) || 'GitHub did not answer the sign-in request');
    return r.json; // { device_code, user_code, verification_uri, interval, expires_in }
  }

  static async pollDeviceLogin(clientId, deviceCode) {
    const r = await request('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    });
    return r.json || {}; // { access_token } or { error: authorization_pending | slow_down | expired_token | access_denied }
  }

  me() { return this.api('GET', '/user'); }

  // ---------- repos ----------
  async listMyRepos() {
    const out = [];
    for (let page = 1; page < 20; page++) {
      const batch = await this.api('GET', `/user/repos?per_page=100&page=${page}&affiliation=owner`);
      if (!batch || !batch.length) break;
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  getRepo(full) { return this.api('GET', `/repos/${full}`); }

  // A release can only be published in a repository with at least one commit. Adds a README if it has none.
  async ensureFirstCommit(full) {
    const r = await request(`${API}/repos/${full}/commits?per_page=1`, { headers: this.headers() });
    if (r.status !== 409) return false; // 409 = "Git Repository is empty"
    const content = Buffer.from('# Stream Hub backups\n\nEncrypted backups made by Stream Hub. Each backup is a release. Keep this repository private.\n').toString('base64');
    await this.api('PUT', `/repos/${full}/contents/README.md`, { message: 'Add README', content });
    return true;
  }

  createPrivateRepo(name, description) {
    return this.api('POST', '/user/repos', { name, description, private: true, auto_init: true });
  }

  async getFile(full, filePath, ref) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const r = await request(`${API}/repos/${full}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}${q}`,
      { headers: this.headers({ Accept: 'application/vnd.github.raw+json' }) });
    if (r.status >= 300) return null;
    return r.text;
  }

  async downloadFile(full, filePath, ref, dest) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const r = await request(`${API}/repos/${full}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}${q}`,
      { headers: this.headers({ Accept: 'application/vnd.github.raw+json' }), toFile: dest });
    return r.status < 300;
  }

  // ---------- releases ----------
  latestRelease(full) { return this.api('GET', `/repos/${full}/releases/latest`); }

  async listReleases(full) {
    const out = [];
    for (let page = 1; page < 20; page++) {
      const batch = await this.api('GET', `/repos/${full}/releases?per_page=100&page=${page}`);
      if (!batch || !batch.length) break;
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  createRelease(full, tag, name, body, draft = false) {
    return this.api('POST', `/repos/${full}/releases`, { tag_name: tag, name, body, draft, make_latest: 'false' });
  }

  getRelease(full, id) { return this.api('GET', `/repos/${full}/releases/${id}`); }

  deleteAsset(full, assetId) { return this.api('DELETE', `/repos/${full}/releases/assets/${assetId}`); }

  updateRelease(full, id, patch) { return this.api('PATCH', `/repos/${full}/releases/${id}`, patch); }

  async deleteRelease(full, release) {
    await this.api('DELETE', `/repos/${full}/releases/${release.id}`);
    if (release.tag_name) await this.api('DELETE', `/repos/${full}/git/refs/tags/${encodeURIComponent(release.tag_name)}`).catch(() => {});
  }

  async uploadAsset(release, name, filePath, { start = 0, end, contentType = 'application/octet-stream', onProgress, idleTimeout = 120000, onRequest } = {}) {
    const size = fs.statSync(filePath).size;
    const last = end == null ? size - 1 : end;
    const base = release.upload_url.replace(/\{.*\}$/, '');
    const r = await request(`${base}?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: this.headers({ 'Content-Type': contentType }), bodyFile: { path: filePath, start, end: last }, onProgress, timeout: idleTimeout, onRequest,
      drainTimeout: Math.max(idleTimeout, 5 * 60000, Math.ceil((last - start + 1) / 10240) * 1000),
    });
    if (r.status >= 300) throw new GitHubError(`Upload of ${name} failed: ${(r.json && r.json.message) || r.status}`, r.status === 422 ? 409 : r.status);
    return r.json;
  }

  async uploadText(release, name, text) {
    const base = release.upload_url.replace(/\{.*\}$/, '');
    const r = await request(`${base}?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: this.headers({ 'Content-Type': 'application/json' }), body: text,
    });
    if (r.status >= 300) throw new GitHubError(`Upload of ${name} failed: ${(r.json && r.json.message) || r.status}`, r.status);
    return r.json;
  }

  async downloadAsset(asset, dest, onProgress) {
    const r = await request(asset.url, { headers: this.headers({ Accept: 'application/octet-stream' }), toFile: dest, onProgress, timeout: 120000,
      onRequest: (req) => { this.downloads.add(req); req.on('close', () => this.downloads.delete(req)); } });
    if (r.status >= 300) throw new GitHubError(`Download of ${asset.name} failed (HTTP ${r.status})`, r.status);
    return dest;
  }

  async assetText(asset) {
    const r = await request(asset.url, { headers: this.headers({ Accept: 'application/octet-stream' }) });
    if (r.status >= 300) throw new GitHubError(`Download of ${asset.name} failed (HTTP ${r.status})`, r.status);
    return r.text;
  }
}

module.exports = { GitHub, GitHubError, request };
