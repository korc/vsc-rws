'use strict';

const vscode = require('vscode');
const http = require('http');
const https = require('https');
const { parseMultiStatus } = require('./webdavXml.js');
const { headersFromOption } = require('./headers.js');
const { redactUserinfo } = require('./sanitize.js');

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

// Schemes whose URIs mean "WebDAV over HTTPS" (canonical scheme only;
// aliases are converted before a URI ever reaches the provider).
const SECURE_SCHEMES = new Set(['https']);

/** Percent-encode each path segment for use in an HTTP request path.
 *  uri.path is decoded (e.g. "/dav/dir with space"); Node's http client
 *  rejects raw spaces/unicode, so encode per segment, keeping any query.
 */
function encodePath(p) {
  const qi = p.indexOf('?');
  const pathPart = qi === -1 ? p : p.slice(0, qi);
  const search = qi === -1 ? '' : p.slice(qi);
  return (
    pathPart.split('/').map((s) => encodeURIComponent(s)).join('/') + search
  );
}

class WebdavFileSystemProvider {
  constructor(context, log = () => {}) {
    this._context = context;
    this._log = log;
    this._memSecrets = new Map();
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
  }

  /** Read a secret, falling back to an in-memory map when the OS
   *  keyring / SecretStorage is unavailable (e.g. headless sessions).
   */
  async _getSecret(key) {
    try {
      return await this._context.secrets.get(key);
    } catch {
      return this._memSecrets.get(key);
    }
  }

  async _setSecret(key, value) {
    this._memSecrets.set(key, value);
    try {
      await this._context.secrets.store(key, value);
    } catch {
      // no keyring available; in-memory cache only (session-scoped)
    }
  }

  dispose() {
    this._emitter.dispose();
  }

  get _timeoutMs() {
    return vscode.workspace.getConfiguration('rws').get('webdav.timeoutMs', 15000);
  }

  /** Extra HTTP headers configured via rws.webdav.uriOptions for the
   *  folder URI owning this request; longest matching prefix wins. */
  _extraHeaders(uri) {
    const opts = vscode.workspace.getConfiguration('rws.webdav').get('uriOptions');
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      return {};
    }
    let best = null;
    let bestLen = -1;
    for (const [key, value] of Object.entries(opts)) {
      const headers = value && value.headers;
      if (!headers) {
        continue;
      }
      let k;
      try {
        k = vscode.Uri.parse(key);
      } catch {
        continue;
      }
      if (k.scheme !== uri.scheme || k.authority !== uri.authority) {
        continue;
      }
      const kp = k.path.replace(/\/+$/, '');
      const rp = uri.path.replace(/\/+$/, '');
      if (rp !== kp && !rp.startsWith(`${kp}/`)) {
        continue;
      }
      if (kp.length > bestLen) {
        bestLen = kp.length;
        best = headersFromOption(headers);
      }
    }
    return best || {};
  }

  /** Split a webdav:// URI into request parameters. */
  _target(uri) {
    let userinfo = '';
    let hostport = uri.authority;
    const at = hostport.lastIndexOf('@');
    if (at !== -1) {
      userinfo = hostport.slice(0, at);
      hostport = hostport.slice(at + 1);
    }
    let user;
    let pass;
    if (userinfo) {
      const ci = userinfo.indexOf(':');
      user = decodeURIComponent(ci === -1 ? userinfo : userinfo.slice(0, ci));
      pass = ci === -1 ? '' : decodeURIComponent(userinfo.slice(ci + 1));
    }
    const pm = /^(.*?)(?::(\d+))?$/.exec(hostport);
    if (!pm || !pm[1]) {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    const secure = SECURE_SCHEMES.has(uri.scheme);
    return {
      uri,
      host: pm[1],
      // TLS follows the scheme (webdavs/davs); an explicit port only
      // overrides the port number, not the protocol.
      port: pm[2] ? Number(pm[2]) : (secure ? 443 : 80),
      secure,
      path: uri.path || '/',
      user,
      pass,
    };
  }

  _absoluteUrl(t, path) {
    const scheme = t.secure ? 'https' : 'http';
    const defaultPort = t.secure ? 443 : 80;
    const portPart = t.port === defaultPort ? '' : `:${t.port}`;
    return `${scheme}://${t.host}${portPart}${path}`;
  }

  /** Single HTTP request; does not follow redirects. */
  _request(t, method, { body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const lib = t.secure ? https : http;
      const reqHeaders = { ...headers };
      if (t.user !== undefined) {
        reqHeaders.Authorization =
          'Basic ' + Buffer.from(`${t.user}:${t.pass}`, 'utf8').toString('base64');
      }
      // Per-folder rws.webdav.uriOptions headers; same-origin only, so
      // configured headers never leak across redirects to other hosts.
      // (Public vscode.Uri has no .host/.port — compare host:port from
      // the authority, stripping any userinfo.)
      const authority = t.uri.authority || '';
      const hostport = authority.slice(authority.lastIndexOf('@') + 1);
      const sameOrigin = hostport === `${t.host}:${t.port}`;
      if (sameOrigin) {
        const extra = this._extraHeaders(t.uri);
        const names = Object.keys(extra);
        if (names.length > 0) {
          this._log(`webdav request: uriOptions headers [${names.join(', ')}]`);
          Object.assign(reqHeaders, extra);
        }
      }
      const req = lib.request(
        {
          hostname: t.host,
          port: t.port,
          path: encodePath(t.path),
          method,
          headers: reqHeaders,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
          );
          res.on('error', reject);
        }
      );
      req.setTimeout(this._timeoutMs, () => {
        req.destroy(new Error(`WebDAV request timed out after ${this._timeoutMs} ms`));
      });
      req.on('error', reject);
      if (body !== undefined && body !== null) {
        req.write(body);
      }
      req.end();
    });
  }

  async _requestWithRedirects(t, method, opts) {
    let target = { ...t };
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const res = await this._request(target, method, opts);
      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }
      const location = res.headers.location;
      if (!location) {
        return res;
      }
      target = { ...target };
      if (/^https?:\/\//i.test(location)) {
        const u = new URL(location);
        const newHost = u.hostname;
        const newPort = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
        const sameOrigin = newHost === target.host && newPort === target.port;
        target.host = newHost;
        target.secure = u.protocol === 'https:';
        target.port = newPort;
        // Server Locations are percent-encoded; keep t.path decoded.
        target.path = decodeURIComponent(u.pathname) + (u.search || '');
        if (!sameOrigin) {
          // Never send Basic credentials to a different origin.
          target.user = undefined;
          target.pass = undefined;
        }
      } else if (location.startsWith('/')) {
        target.path = decodeURIComponent(location);
      } else {
        const base = target.path.replace(/[^/]*$/, '');
        target.path = base + location;
      }
    }
    throw new Error(`WebDAV: too many redirects for ${redactUserinfo(t.uri.toString(true))}`);
  }

  /**
   * Request with one retry after interactive credential entry (401).
   * Credentials are cached in ExtensionContext.secrets when available.
   */
  async _requestWithAuth(t, method, opts) {
    let res = await this._requestWithRedirects(t, method, opts);
    if (res.status !== 401 || t.user !== undefined || !this._context.secrets) {
      return res;
    }
    const key = `rws.webdav.credentials.${t.host}:${t.port}`;
    let cached = await this._getSecret(key);
    if (!cached) {
      const user = await vscode.window.showInputBox({
        title: 'WebDAV authentication',
        prompt: `Username for ${t.host}`,
        ignoreFocusOut: true,
      });
      if (!user) {
        throw vscode.FileSystemError.NoPermissions(t.uri);
      }
      const pass = await vscode.window.showInputBox({
        title: 'WebDAV authentication',
        prompt: `Password for ${user}@${t.host}`,
        password: true,
        ignoreFocusOut: true,
      });
      cached = `${user}:${pass || ''}`;
      await this._setSecret(key, cached);
    }
    const ci = cached.indexOf(':');
    const retry = { ...t };
    retry.user = cached.slice(0, ci);
    retry.pass = cached.slice(ci + 1);
    res = await this._requestWithRedirects(retry, method, opts);
    return res;
  }

  _check(t, res) {
    if (res.status === 404) {
      throw vscode.FileSystemError.FileNotFound(t.uri);
    }
    if (res.status === 401 || res.status === 403) {
      throw vscode.FileSystemError.NoPermissions(t.uri);
    }
    if (res.status >= 400) {
      throw new Error(
        `WebDAV ${res.status} for ${redactUserinfo(t.uri.toString(true))}: ${res.body.toString('utf8').slice(0, 200)}`
      );
    }
  }

  async stat(uri) {
    const t = this._target(uri);
    const res = await this._requestWithAuth(t, 'PROPFIND', {
      headers: { Depth: '0' },
      body: '',
    });
    this._check(t, res);
    const entries = parseMultiStatus(res.body.toString('utf8'));
    const norm = (p) => p.replace(/\/+$/, '');
    const self = entries.find((e) => norm(e.href) === norm(t.path)) || entries[0];
    if (!self) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return {
      type: self.isDirectory ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: self.mtimeMs || Date.now(),
      mtime: self.mtimeMs || Date.now(),
      size: self.size === undefined ? 0 : self.size,
    };
  }

  async readDirectory(uri) {
    const t = this._target(uri);
    const stack = (new Error().stack || '').split('\n').slice(2, 5).join(' | ');
    this._log(`webdav readDirectory ${redactUserinfo(uri.toString(true))} (path=${t.path}) caller=${stack}`);
    let res;
    try {
      res = await this._requestWithAuth(t, 'PROPFIND', {
        headers: { Depth: '1' },
        body: '',
      });
      this._check(t, res);
    } catch (e) {
      this._log(`webdav readDirectory request failed: ${e && e.message}`);
      throw e;
    }
    const entries = parseMultiStatus(res.body.toString('utf8'));
    this._log(`webdav readDirectory: HTTP ${res.status}, ${entries.length} multistatus entries`);
    const dirPath = t.path.endsWith('/') ? t.path : t.path + '/';
    const norm = (p) => p.replace(/\/+$/, '');
    const out = [];
    for (const e of entries) {
      if (norm(e.href) === norm(t.path)) {
        continue; // the directory itself
      }
      if (!e.href.startsWith(dirPath)) {
        continue;
      }
      let rel = e.href.slice(dirPath.length);
      // Directory hrefs carry a trailing slash; strip it before checks.
      if (rel.endsWith('/')) {
        rel = rel.slice(0, -1);
      }
      if (!rel || rel.includes('/')) {
        continue; // skip nested entries and empties
      }
      out.push([
        rel,
        e.isDirectory ? vscode.FileType.Directory : vscode.FileType.File,
      ]);
    }
    this._log(`webdav readDirectory: returning ${out.length} children`);
    return out;
  }

  async readFile(uri) {
    const t = this._target(uri);
    const res = await this._requestWithAuth(t, 'GET', {});
    this._check(t, res);
    return res.body;
  }

  async writeFile(uri, content, options) {
    const t = this._target(uri);
    const overwrite = !options || !options.create || options.overwrite;
    const res = await this._requestWithAuth(t, 'PUT', {
      headers: overwrite ? { 'Content-Length': String(content.length) } : { 'If-None-Match': '*', 'Content-Length': String(content.length) },
      body: content,
    });
    this._check(t, res);
    this._emitter.fire([
      { uri, type: options.create ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed },
    ]);
  }

  async createDirectory(uri) {
    const t = this._target(uri);
    const res = await this._requestWithAuth(t, 'MKCOL', { body: '' });
    this._check(t, res);
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Created }]);
  }

  async delete(uri, options) {
    const t = this._target(uri);
    // Plain WebDAV DELETE removes files and empty directories only;
    // non-empty directories are rejected by the server (no recursive delete).
    void options;
    const res = await this._requestWithAuth(t, 'DELETE', {});
    this._check(t, res);
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Changed }]);
  }

  async rename(oldUri, newUri, options) {
    const t = this._target(oldUri);
    const dest = this._target(newUri);
    const headers = { Destination: this._absoluteUrl(dest, encodePath(dest.path)) };
    if (options && options.overwrite) {
      headers.Overwrite = 'T';
    }
    const res = await this._requestWithAuth(t, 'MOVE', { headers });
    this._check(t, res);
    this._emitter.fire([
      { uri: oldUri, type: vscode.FileChangeType.Deleted },
      { uri: newUri, type: vscode.FileChangeType.Created },
    ]);
  }

  watch(_uri) {
    // Self-event watcher only; external changes are not detected.
    return { dispose: () => {} };
  }
}

module.exports = { WebdavFileSystemProvider };