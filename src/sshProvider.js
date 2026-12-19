'use strict';

const vscode = require('vscode');
const { SftpSession, SftpError } = require('./sftpTransport.js');
const { ST, isDirectory } = require('./sftpProtocol.js');
const { redactUserinfo } = require('./sanitize.js');

class SshFileSystemProvider {
  constructor(context, log = () => {}) {
    this._context = context;
    this._log = log;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
    // Persistent ssh sessions keyed by endpoint; one process per endpoint,
    // reused across operations and recycled when it dies.
    this._sessions = new Map();
  }

  dispose() {
    for (const s of this._sessions.values()) {
      s.close();
    }
    this._sessions.clear();
    this._emitter.dispose();
  }

  _target(uri) {
    let userinfo = '';
    let hostport = uri.authority;
    const at = hostport.lastIndexOf('@');
    if (at !== -1) {
      userinfo = hostport.slice(0, at);
      hostport = hostport.slice(at + 1);
    }
    // Only pass a user to ssh when the URI stated one explicitly; an
    // absent user should fall through to ~/.ssh/config / the local user.
    const user = userinfo ? decodeURIComponent(userinfo) : undefined;
    const pm = /^(.*?)(?::(\d+))?$/.exec(hostport);
    if (!pm || !pm[1]) {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    return {
      uri,
      user,
      host: pm[1],
      // Only pass -p to ssh when the URI stated a port explicitly; an
      // absent port should fall through to ~/.ssh/config / ssh defaults.
      port: pm[2] ? Number(pm[2]) : 22,
      portExplicit: Boolean(pm[2]),
      path: uri.path || '/',
    };
  }

  _session(t) {
    const key = `${t.user || ''}@${t.host}:${t.port}`;
    let s = this._sessions.get(key);
    if (!s || s.dead) {
      const cfg = vscode.workspace.getConfiguration('rws.sftp');
      s = new SftpSession(
        {
          sshPath: cfg.get('sshPath', 'ssh'),
          host: t.host,
          port: t.port,
          portExplicit: t.portExplicit,
          user: t.user,
          extraArgs: cfg.get('extraArgs', []) || [],
          batchMode: cfg.get('batchMode', true),
        },
        this._log
      );
      this._sessions.set(key, s);
    }
    return s;
  }

  _guard(uri, fn) {
    return fn().catch((e) => {
      if (e instanceof SftpError) {
        if (e.code === ST.NO_SUCH_FILE) {
          throw vscode.FileSystemError.FileNotFound(uri);
        }
        if (e.code === ST.PERMISSION_DENIED) {
          throw vscode.FileSystemError.NoPermissions(uri);
        }
      }
      throw e;
    });
  }

  stat(uri) {
    const t = this._target(uri);
    return this._guard(uri, async () => {
      const a = await this._session(t).stat(t.path);
      const mtime = a.mtime !== undefined ? a.mtime : Date.now();
      return {
        type: isDirectory(a) ? vscode.FileType.Directory : vscode.FileType.File,
        ctime: mtime,
        mtime,
        size: a.size !== undefined ? a.size : 0,
      };
    });
  }

  async readDirectory(uri) {
    const t = this._target(uri);
    this._log(`ssh readDirectory ${redactUserinfo(uri.toString(true))} (path=${t.path})`);
    const entries = await this._guard(uri, () => this._session(t).readDirectory(t.path));
    const out = [];
    for (const e of entries) {
      if (!e.filename || e.filename === '.' || e.filename === '..') {
        continue;
      }
      out.push([e.filename, isDirectory(e.attrs) ? vscode.FileType.Directory : vscode.FileType.File]);
    }
    this._log(`ssh readDirectory: returning ${out.length} children`);
    return out;
  }

  readFile(uri) {
    const t = this._target(uri);
    return this._guard(uri, () => this._session(t).readFile(t.path));
  }

  async writeFile(uri, content) {
    const t = this._target(uri);
    await this._guard(uri, () => this._session(t).writeFile(t.path, content));
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Changed }]);
  }

  async createDirectory(uri) {
    const t = this._target(uri);
    await this._guard(uri, () => this._session(t).mkdir(t.path));
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Created }]);
  }

  async delete(uri) {
    const t = this._target(uri);
    await this._guard(uri, async () => {
      const s = this._session(t);
      // SFTP has no recursive delete; non-empty directories fail server-side.
      let dir = false;
      try {
        dir = isDirectory(await s.stat(t.path));
      } catch {
        // fall through and let the server decide
      }
      if (dir) {
        await s.rmdir(t.path);
      } else {
        await s.remove(t.path);
      }
    });
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Changed }]);
  }

  async rename(oldUri, newUri) {
    const t = this._target(oldUri);
    const dest = this._target(newUri);
    await this._guard(oldUri, () => this._session(t).rename(t.path, dest.path));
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

module.exports = { SshFileSystemProvider };