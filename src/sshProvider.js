'use strict';

const vscode = require('vscode');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseLsLine } = require('./lsParse.js');
const { redactUserinfo } = require('./sanitize.js');

/** Quote a path for use inside an sftp batch script line. Newlines would
 *  terminate the quoted string and inject batch commands — reject them. */
function quote(pathStr) {
  if (/[\r\n]/.test(pathStr)) {
    throw new Error('rws: newlines in sftp paths are not supported');
  }
  return '"' + String(pathStr).replace(/(["\\$`])/g, '\\$1') + '"';
}

class SshFileSystemProvider {
  constructor(context, log = () => {}) {
    this._context = context;
    this._log = log;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeFile = this._emitter.event;
  }

  dispose() {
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
    // Only pass a user to sftp when the URI stated one explicitly; an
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
      // Only pass -P to sftp when the URI stated a port explicitly; an
      // absent port should fall through to ~/.ssh/config / sftp defaults.
      port: pm[2] ? Number(pm[2]) : 22,
      portExplicit: Boolean(pm[2]),
      path: uri.path || '/',
    };
  }

  /** Run an sftp batch script (one line per op) against the target host.
   *  Always resolves with { stdout, stderr, code }; spawn errors reject.
   *  Callers check `code` via _checkSftp().
   */
  _runSftp(t, scriptLines) {
    const cfg = vscode.workspace.getConfiguration('rws.sftp');
    const sftpPath = cfg.get('path', 'sftp');
    const extraArgs = cfg.get('extraArgs', []) || [];
    const args = [];
    if (cfg.get('batchMode', true)) {
      args.push('-o', 'BatchMode=yes');
    }
    if (t.portExplicit) {
      args.push('-P', String(t.port));
    }
    args.push(...extraArgs);
    args.push('-b', '-', t.user ? `${t.user}@${t.host}` : t.host);

    return new Promise((resolve, reject) => {
      let child;
      try {
        this._log(`ssh spawn: ${sftpPath} ${args.join(' ')} < ${t.user ? `${t.user}@${t.host}` : t.host}`);
        child = spawn(sftpPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        reject(new Error(`Failed to start ${sftpPath}: ${e.message}`));
        return;
      }
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (err) => {
        reject(new Error(`Failed to run ${sftpPath}: ${err.message}`));
      });
      child.on('close', (code) => {
        resolve({ stdout, stderr, code });
      });
      child.stdin.end(scriptLines.join('\n') + '\n');
    });
  }

  /** Throw a mapped FileSystemError/Error if an sftp run failed. */
  _checkSftp(t, res) {
    if (res.code === 0) {
      return;
    }
    const detail = (res.stderr || res.stdout).trim();
    if (/no such file|not found/i.test(detail)) {
      throw vscode.FileSystemError.FileNotFound(t.uri);
    }
    if (/permission denied/i.test(detail)) {
      throw vscode.FileSystemError.NoPermissions(t.uri);
    }
    throw new Error(
      `sftp failed (exit ${res.code}) for ${redactUserinfo(t.uri.toString(true))}: ${detail}`
    );
  }

  async stat(uri) {
    const t = this._target(uri);
    // sftp batch has no stat/`ls -d`; infer from `ls -l <path>`:
    //  - a file yields exactly one line naming itself
    //  - a directory yields its contents (never a self line)
    //  - an empty directory yields zero lines
    //  - a missing path exits non-zero
    const res = await this._runSftp(t, [`ls -l ${quote(t.path)}`]);
    this._checkSftp(t, res);
    const lines = res.stdout.split('\n').filter((l) => l.trim() && !/^total\s/.test(l));
    const base = t.path.replace(/\/+$/, '').split('/').pop();
    for (const line of lines) {
      const parsed = parseLsLine(line);
      if (parsed && (parsed.name === t.path || parsed.name === `${t.path}/` ||
          parsed.name.endsWith(`/${base}`))) {
        return {
          type: parsed.isDirectory ? vscode.FileType.Directory : vscode.FileType.File,
          ctime: parsed.mtimeMs,
          mtime: parsed.mtimeMs,
          size: parsed.size,
        };
      }
    }
    return {
      type: vscode.FileType.Directory,
      ctime: Date.now(),
      mtime: Date.now(),
      size: 0,
    };
  }

  async readDirectory(uri) {
    const t = this._target(uri);
    this._log(`ssh readDirectory ${redactUserinfo(uri.toString(true))} (path=${t.path})`);
    const res = await this._runSftp(t, [`ls -l ${quote(t.path)}`]);
    this._checkSftp(t, res);
    const dirPath = t.path.endsWith('/') ? t.path : t.path + '/';
    const out = [];
    for (const line of res.stdout.split('\n')) {
      if (!line.trim() || /^total\s/.test(line)) {
        continue;
      }
      const parsed = parseLsLine(line);
      if (!parsed || parsed.name === '.' || parsed.name === '..') {
        continue;
      }
      // sftp `ls -l` prints absolute remote paths; make them relative to
      // the queried directory.
      let rel = parsed.name;
      if (rel.startsWith(dirPath)) {
        rel = rel.slice(dirPath.length);
      }
      if (!rel) {
        continue;
      }
      out.push([
        rel,
        parsed.isDirectory ? vscode.FileType.Directory : vscode.FileType.File,
      ]);
    }
    this._log(`ssh readDirectory: returning ${out.length} children`);
    return out;
  }

  async readFile(uri) {
    const t = this._target(uri);
    const tmp = path.join(os.tmpdir(), `rws-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
      const res = await this._runSftp(t, [`get ${quote(t.path)} ${quote(tmp)}`]);
      this._checkSftp(t, res);
      // Remote content lands in a world-writable /tmp; lock it down.
      fs.chmodSync(tmp, 0o600);
      return fs.readFileSync(tmp);
    } finally {
      fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async writeFile(uri, content) {
    const t = this._target(uri);
    const tmp = path.join(os.tmpdir(), `rws-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try {
      const res = await this._runSftp(t, [`put ${quote(tmp)} ${quote(t.path)}`]);
    this._checkSftp(t, res);
    } finally {
      fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Changed }]);
  }

  async createDirectory(uri) {
    const t = this._target(uri);
    const res = await this._runSftp(t, [`mkdir ${quote(t.path)}`]);
    this._checkSftp(t, res);
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Created }]);
  }

  async delete(uri) {
    const t = this._target(uri);
    // sftp has no recursive delete; non-empty directories will fail server-side.
    let isDir = false;
    try {
      const st = await this.stat(uri);
      isDir = st.type === vscode.FileType.Directory;
    } catch {
      // fall through and let the server decide
    }
    const res = await this._runSftp(t, [isDir ? `rmdir ${quote(t.path)}` : `rm ${quote(t.path)}`]);
    this._checkSftp(t, res);
    this._emitter.fire([{ uri, type: vscode.FileChangeType.Changed }]);
  }

  async rename(oldUri, newUri) {
    const t = this._target(oldUri);
    const dest = this._target(newUri);
    const res = await this._runSftp(t, [`rename ${quote(t.path)} ${quote(dest.path)}`]);
    this._checkSftp(t, res);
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