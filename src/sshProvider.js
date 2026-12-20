'use strict';

const vscode = require('vscode');
const { SftpSession, SftpError } = require('./sftpTransport.js');
const { ST, isDirectory } = require('./sftpProtocol.js');
const { redactUserinfo } = require('./sanitize.js');

class SshFileSystemProvider {
  /**
   * @param {object} context ExtensionContext
   * @param {function} log optional line logger
   * @param {object} [askpassBridge] optional AskpassBridge for native
   *   password/host-key prompts (only used when batchMode is disabled)
   */
  constructor(context, log = () => {}, askpassBridge = null) {
    this._context = context;
    this._log = log;
    this._askpass = askpassBridge;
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

  async _session(t) {
    const key = this._keyFor(t);
    let s = this._sessions.get(key);
    if (!s || s.dead) {
      const cfg = vscode.workspace.getConfiguration('rws.sftp');
      const batchMode = cfg.get('batchMode', false);
      // The askpass bridge only matters when BatchMode is off: with
      // BatchMode=yes ssh suppresses every prompt (passwords and host keys).
      let askpassEnv = null;
      if (this._askpass && batchMode === false && cfg.get('useVsCodeAskpass', true)) {
        askpassEnv = await this._askpass.sshEnv();
      }
      s = new SftpSession(
        {
          sshPath: cfg.get('sshPath', 'ssh'),
          host: t.host,
          port: t.port,
          portExplicit: t.portExplicit,
          user: t.user,
          extraArgs: cfg.get('extraArgs', []) || [],
          batchMode,
          askpassEnv,
        },
        this._log
      );
      this._sessions.set(key, s);
    }
    return s;
  }

  /** Session key for a target; matches the key used to cache sessions. */
  _keyFor(t) {
    return `${t.user || ''}@${t.host}:${t.port}`;
  }

  /**
   * Close the persistent ssh session serving `uri`'s endpoint unless
   * another workspace folder still uses it. Wired to
   * onDidChangeWorkspaceFolders so that removing a folder from the
   * workspace terminates its ssh process. Termination is PID-scoped: the
   * transport kills only the child process it spawned.
   */
  releaseIfUnused(uri) {
    let key;
    try {
      key = this._keyFor(this._target(uri));
    } catch {
      return;
    }
    for (const f of vscode.workspace.workspaceFolders || []) {
      if (f.uri.scheme !== 'sftp') {
        continue;
      }
      let k;
      try {
        k = this._keyFor(this._target(f.uri));
      } catch {
        continue;
      }
      if (k === key) {
        return; // endpoint still referenced by a remaining folder
      }
    }
    const s = this._sessions.get(key);
    if (s) {
      this._log(`ssh session ${key} released: folder removed from workspace`);
      s.close();
      this._sessions.delete(key);
    }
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
      const a = await (await this._session(t)).stat(t.path);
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
    const entries = await this._guard(uri, () => this._session(t).then((s) => s.readDirectory(t.path)));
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
    return this._guard(uri, () => this._session(t).then((s) => s.readFile(t.path)));
  }

  async writeFile(uri, content) {
    const t = this._target(uri);
    await this._guard(uri, () => this._session(t).then((s) => s.writeFile(t.path, content)));
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Changed }]);
  }

  async createDirectory(uri) {
    const t = this._target(uri);
    await this._guard(uri, () => this._session(t).then((s) => s.mkdir(t.path)));
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Created }]);
  }

  async delete(uri) {
    const t = this._target(uri);
    await this._guard(uri, async () => {
      const s = await this._session(t);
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
    await this._guard(oldUri, async () => {
      const s = await this._session(t);
      await s.rename(t.path, dest.path);
    });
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