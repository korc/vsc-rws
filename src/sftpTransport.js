'use strict';

/**
 * Persistent SFTP session over `ssh -s <host> sftp`: one ssh process per
 * remote endpoint, kept alive across operations, with SFTP request/response
 * correlation by request id. No vscode dependency — unit/live-testable.
 */
const { spawn } = require('child_process');
const proto = require('./sftpProtocol.js');

const READ_CHUNK = 32 * 1024;
const WRITE_CHUNK = 32 * 1024;

class SftpError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SftpError';
    this.code = code; // sftp status code, when known
  }
}

class SftpSession {
  /**
   * @param {object} opts { sshPath, host, port, portExplicit, user, extraArgs,
   *                        batchMode (opt-in: -o BatchMode=yes only when true),
   *                        askpassEnv? }
   *   askpassEnv: optional env object (SSH_ASKPASS etc.) merged into the child
   *   environment so ssh routes prompts through the VS Code askpass bridge.
   * @param {function} log   optional line logger
   */
  constructor(opts, log = () => {}) {
    this.log = log;
    this.dead = false;
    this._closed = false;
    this.pending = new Map();
    this.nextId = 1;
    this._stderr = '';
    const args = [];
    if (opts.batchMode === true) {
      args.push('-o', 'BatchMode=yes');
    }
    if (opts.portExplicit) {
      args.push('-p', String(opts.port));
    }
    args.push(...(opts.extraArgs || []));
    args.push('-T');
    args.push('-s', opts.user ? `${opts.user}@${opts.host}` : opts.host, 'sftp');
    const env = opts.askpassEnv ? { ...process.env, ...opts.askpassEnv } : process.env;
    this.child = spawn(opts.sshPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.parser = new proto.PacketParser((body) => this._onPacket(body));
    this.child.stdout.on('data', (c) => {
      try {
        this.parser.feed(c);
      } catch (e) {
        this._failAll(e);
      }
    });
    this.child.stderr.on('data', (c) => {
      this._stderr += c;
    });
    this.child.on('error', (e) => this._failAll(e));
    this.child.on('exit', () =>
      this._failAll(new SftpError(`sftp session exited: ${this._stderr.trim() || 'no output'}`, undefined))
    );
    this.ready = this._handshake();
    this.ready.catch(() => {}); // avoid unhandled rejection before first use
    this.log(`sftp session opened: ${this.child.spawnargs.slice(1).join(' ')}`);
  }

  _failAll(err) {
    if (this.dead) {
      return;
    }
    this.dead = true;
    if (this._handshakeReject) {
      this._handshakeReject(err);
      this._handshakeReject = null;
    }
    for (const p of this.pending.values()) {
      p.reject(err);
    }
    this.pending.clear();
  }

  _onPacket(body) {
    const type = body[0];
    const r = proto.makeReader(body.subarray(1));
    if (type === proto.RE.VERSION && this._handshakeResolve) {
      const version = r.u32();
      this._handshakeResolve(version);
      this._handshakeResolve = null;
      this._handshakeReject = null;
      return;
    }    const id = r.u32();
    const pend = this.pending.get(id);
    if (pend) {
      this.pending.delete(id);
      pend.resolve({ type, reader: r });
    }
  }

  _handshake() {
    return new Promise((resolve, reject) => {
      this._handshakeResolve = (version) => {
        if (version !== 3 && version !== 6) {
          reject(new SftpError(`unsupported sftp protocol version ${version}`, undefined));
          return;
        }
        this.version = version;
        resolve(version);
      };
      this._handshakeReject = reject;
      this.child.stdin.write(proto.requestInit());
    });
  }

  async _request(build) {
    await this.ready;
    if (this.dead) {
      throw new SftpError('sftp session is dead', undefined);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(build(id));
    });
  }

  _statusError(res) {
    const st = proto.parseStatus(res.reader);
    const names = {
      [proto.ST.NO_SUCH_FILE]: 'no such file',
      [proto.ST.PERMISSION_DENIED]: 'permission denied',
      [proto.ST.FAILURE]: 'failure',
      [proto.ST.BAD_HANDLE]: 'bad handle',
    };
    return new SftpError(st.message || names[st.code] || `sftp status ${st.code}`, st.code);
  }

  _checkStatus(res, what) {
    if (res.type === proto.RE.STATUS) {
      const st = proto.parseStatus(res.reader);
      if (st.code !== proto.ST.OK) {
        const names = {
          [proto.ST.NO_SUCH_FILE]: 'no such file',
          [proto.ST.PERMISSION_DENIED]: 'permission denied',
          [proto.ST.FAILURE]: 'failure',
        };
        throw new SftpError(`${what}: ${st.message || names[st.code] || st.code}`, st.code);
      }
      return;
    }
    throw new SftpError(`${what}: unexpected packet type ${res.type}`, undefined);
  }

  async stat(path) {
    const res = await this._request((id) => proto.requestStat(id, path));
    if (res.type !== proto.RE.ATTRS) {
      throw this._statusError(res);
    }
    return proto.parseAttrs(res.reader, this.version || 3);
  }

  /** List a directory via OPENDIR/READDIR/CLOSE. */
  async readDirectory(path) {
    const h = await this._request((id) => proto.requestOpendir(id, path));
    if (h.type !== proto.RE.HANDLE) {
      throw this._statusError(h);
    }
    const handle = proto.parseHandle(h.reader).handle;
    const entries = [];
    try {
      for (;;) {
        const res = await this._request((id) => proto.requestReaddir(id, handle));
        if (res.type === proto.RE.NAME) {
          entries.push(...proto.parseName(res.reader, this.version || 3).entries);
          continue;
        }
        if (res.type === proto.RE.STATUS) {
          const st = proto.parseStatus(res.reader);
          if (st.code === proto.ST.EOF) {
            break;
          }
          throw new SftpError(st.message || `readdir status ${st.code}`, st.code);
        }
        throw new SftpError(`readdir: unexpected packet type ${res.type}`, undefined);
      }
    } finally {
      await this._closeQuiet(handle);
    }
    return entries;
  }

  async readFile(path) {
    const h = await this._request((id) => proto.requestOpen(id, path, proto.PFLAG.READ));
    if (h.type !== proto.RE.HANDLE) {
      throw this._statusError(h);
    }
    const handle = proto.parseHandle(h.reader).handle;
    const chunks = [];
    let offset = 0;
    try {
      for (;;) {
        const res = await this._request((id) =>
          proto.requestRead(id, handle, offset, READ_CHUNK)
        );
        if (res.type === proto.RE.DATA) {
          const d = proto.parseData(res.reader).data;
          if (d.length === 0) {
            break;
          }
          offset += d.length;
          chunks.push(d);
          continue;
        }
        if (res.type === proto.RE.STATUS) {
          const st = proto.parseStatus(res.reader);
          if (st.code === proto.ST.EOF) {
            break;
          }
          throw new SftpError(st.message || `read status ${st.code}`, st.code);
        }
        throw new SftpError(`read: unexpected packet type ${res.type}`, undefined);
      }
    } finally {
      await this._closeQuiet(handle);
    }
    return Buffer.concat(chunks);
  }

  async writeFile(path, content) {
    const h = await this._request((id) =>
      proto.requestOpen(id, path, proto.PFLAG.CREAT | proto.PFLAG.TRUNC | proto.PFLAG.WRITE)
    );
    if (h.type !== proto.RE.HANDLE) {
      throw this._statusError(h);
    }
    const handle = proto.parseHandle(h.reader).handle;
    try {
      for (let off = 0; off < content.length; off += WRITE_CHUNK) {
        const chunk = content.subarray(off, Math.min(off + WRITE_CHUNK, content.length));
        await this._checkStatus(
          await this._request((id) => proto.requestWrite(id, handle, off, chunk)),
          'write'
        );
      }
    } finally {
      await this._closeQuiet(handle);
    }
  }

  async mkdir(path) {
    await this._checkStatus(await this._request((id) => proto.requestMkdir(id, path)), 'mkdir');
  }

  async rmdir(path) {
    await this._checkStatus(await this._request((id) => proto.requestRmdir(id, path)), 'rmdir');
  }

  async remove(path) {
    await this._checkStatus(await this._request((id) => proto.requestRemove(id, path)), 'remove');
  }

  async rename(oldPath, newPath) {
    await this._checkStatus(
      await this._request((id) => proto.requestRename(id, oldPath, newPath)),
      'rename'
    );
  }

  async _closeQuiet(handle) {
    try {
      await this._request((id) => proto.requestClose(id, handle));
    } catch {
      // closing a dead session is not an error worth surfacing
    }
  }

  close() {
    if (this._closed) {
      return;
    }
    this._closed = true;
    try {
      this.child.stdin.end();
    } catch {
      // stdin may already be closed
    }
    // Terminate exactly the ssh process this session spawned, addressed
    // by its recorded child handle/PID — never a system-wide pattern
    // kill that could hit unrelated ssh processes.
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
    }
  }
}

module.exports = { SftpSession, SftpError };