'use strict';

/**
 * AskpassBridge: lets ssh prompts (passwords, key passphrases, host-key
 * confirmation) appear as native VS Code dialogs.
 *
 * Replicates the pattern of VS Code's built-in git extension (its
 * dist/askpass-main.js + ssh-askpass.sh), but with rws's own IPC server and
 * RWS_-prefixed environment variables. The bridge runs an HTTP server over
 * a unix socket (POSIX, chmod 0600) or a named pipe (Windows); the
 * generated wrapper script (see src/askpassFiles.js) launches the VS Code
 * binary as node with src/askpassMain.js, which POSTs {prompt} here.
 *
 * Threat model: the socket is local-user-only; any process running as the
 * same user could connect and phish a password — the same exposure the
 * built-in git askpass has.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');
const { classifyAskpassPrompt, askpassPromptLabel } = require('./askpassPrompt.js');
const files = require('./askpassFiles.js');

class AskpassBridge {
  /**
   * @param {object} context ExtensionContext (for globalStorageUri)
   * @param {function} log   optional line logger
   */
  constructor(context, log = () => {}) {
    this._context = context;
    this._log = log;
    this._server = null;
    this._socketPath = null;
    this._ipcDir = null;
    this._wrapperPath = null;
    this._mainPath = path.join(__dirname, 'askpassMain.js');
    // Per-session shared secret: the wrapper/client present it as the
    // x-rws-askpass-token header; the bridge refuses requests without it.
    // Defense-in-depth only — a same-user attacker could read it from
    // /proc (documented in README).
    this._token = crypto.randomBytes(24).toString('hex');
  }

  /**
   * Environment to add to an ssh child process so every prompt it raises
   * goes through a VS Code dialog. Starts the IPC server lazily on first
   * use. Returns null when the bridge cannot be started (caller falls back
   * to plain ssh behavior).
   * @returns {Promise<object|null>}
   */
  async sshEnv() {
    try {
      if (!this._server) {
        await this._start();
      }
      return {
        SSH_ASKPASS: this._wrapperPath,
        SSH_ASKPASS_REQUIRE: 'force',
        RWS_ASKPASS_HANDLE: this._socketPath,
        RWS_ASKPASS_NODE: process.execPath,
        RWS_ASKPASS_MAIN: this._mainPath,
        RWS_ASKPASS_TOKEN: this._token,
      };
    } catch (e) {
      this._log(`askpass bridge unavailable: ${e.message}`);
      return null;
    }
  }

  async _start() {
    // Generate the wrapper at runtime: executable bits are not reliably
    // preserved inside a .vsix, and the file lives in globalStorage.
    const dir = this._context.globalStorageUri.fsPath;
    fs.mkdirSync(dir, { recursive: true });
    this._wrapperPath = path.join(dir, files.askpassWrapperName());
    fs.writeFileSync(this._wrapperPath, files.askpassWrapperScript());
    fs.chmodSync(this._wrapperPath, 0o700);

    const rand = crypto.randomBytes(6).toString('hex');
    this._ipcDir = files.askpassSocketDir(os.tmpdir(), process.pid, rand);
    if (this._ipcDir) {
      // 0700 dir first: other users cannot traverse into it even during
      // the bind; the socket inherits no weaker exposure.
      fs.mkdirSync(this._ipcDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this._ipcDir, 0o700);
    }
    this._socketPath = files.askpassSocketPath(os.tmpdir(), process.pid, rand);
    this._server = http.createServer((req, res) => this._onRequest(req, res));
    await new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen({ path: this._socketPath }, resolve);
    });
    if (this._ipcDir) {
      fs.chmodSync(this._socketPath, 0o600);
    }
    this._log(`askpass bridge listening on ${this._socketPath}`);
  }

  _onRequest(req, res) {
    const url = (req.url || '').split('?')[0];
    if (req.method !== 'POST' || url !== '/askpass') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers['x-rws-askpass-token'] !== this._token) {
      // Unauthenticated: refuse without showing any prompt.
      res.writeHead(403);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let prompt = '';
      try {
        prompt = String(JSON.parse(Buffer.concat(chunks).toString('utf8')).prompt ?? '');
      } catch {
        // treat a malformed body as an empty prompt
      }
      let answer = '';
      try {
        answer = await this._prompt(prompt);
      } catch (e) {
        this._log(`askpass prompt failed: ${e.message}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  }

  async _prompt(prompt) {
    const kind = classifyAskpassPrompt(prompt);
    const label = askpassPromptLabel(prompt);
    this._log(`askpass prompt (${kind}): ${label}`);
    if (kind === 'hostkey') {
      const pick = await vscode.window.showQuickPick(['yes', 'no'], {
        ignoreFocusOut: true,
        title: label,
        placeHolder: 'Are you sure you want to continue connecting?',
      });
      return pick || '';
    }
    const value = await vscode.window.showInputBox({
      ignoreFocusOut: true,
      prompt: label,
      // Passwords, passphrases and PINs are always masked (user decision
      // 2026-12-20).
      password:
        kind === 'password' || kind === 'passphrase' || kind === 'pin',
    });
    return value === undefined ? '' : value;
  }

  dispose() {
    if (this._server) {
      try {
        this._server.close();
      } catch {
        // ignore
      }
      this._server = null;
    }
    if (this._socketPath && process.platform !== 'win32') {
      try {
        fs.unlinkSync(this._socketPath);
      } catch {
        // ignore
      }
    }
    if (this._ipcDir) {
      try {
        fs.rmdirSync(this._ipcDir);
      } catch {
        // ignore
      }
      this._ipcDir = null;
    }
    this._socketPath = null;
  }
}

module.exports = { AskpassBridge };