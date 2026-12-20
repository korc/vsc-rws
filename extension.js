'use strict';

const vscode = require('vscode');
const { WebdavFileSystemProvider } = require('./src/webdavProvider');
const { SshFileSystemProvider } = require('./src/sshProvider');
const { AskpassBridge } = require('./src/askpassBridge');
const { redactUserinfo } = require('./src/sanitize');

// All schemes accepted from user input, mapped onto the three canonical
// schemes we register providers for (and write into workspace files).
const SCHEME_ALIASES = {
  webdav: 'http',
  dav: 'http',
  http: 'http',
  webdavs: 'https',
  davs: 'https',
  https: 'https',
  ssh: 'sftp',
  sftp: 'sftp',
};
const WEBDAV_ALIASES = ['webdav', 'dav', 'http', 'webdavs', 'davs', 'https'];
const SSH_ALIASES = ['ssh', 'sftp'];
// Schemes seen in saved workspaces (for the remove command etc.).
const REMOTE_SCHEMES = Object.keys(SCHEME_ALIASES);

function normalizeUri(input, accepted) {
  let s = String(input).trim();
  if (!s) {
    throw new Error('empty input');
  }
  const schemeRe = new RegExp(`^(${accepted.join('|')}):\\/\\/`, 'i');
  const m = schemeRe.exec(s);
  const scheme = (m ? m[1] : accepted[0]).toLowerCase();
  if (!m) {
    s = `${scheme}://` + s.replace(/^\/+/, '');
  }
  const parsed = vscode.Uri.parse(s);
  // Note: the public vscode.Uri API exposes `authority`, not `host`.
  if (!parsed.authority) {
    throw new Error('missing host');
  }
  const uri = parsed.path ? parsed : parsed.with({ path: '/' });
  const canonical = SCHEME_ALIASES[scheme];
  return canonical === uri.scheme ? uri : uri.with({ scheme: canonical });
}

function defaultFolderName(uri) {
  const seg = uri.path.replace(/\/+$/, '').split('/').pop();
  return seg || uri.authority;
}

function addFolder(uri, name) {
  const count = (vscode.workspace.workspaceFolders || []).length;
  vscode.workspace.updateWorkspaceFolders(count, 0, { uri, name });
}

function registerCommands(context, debugChannel) {
  context.subscriptions.push(
    vscode.commands.registerCommand('rws.addWebdavFolder', async () => {
      const input = await vscode.window.showInputBox({
        title: 'Add WebDAV Folder',
        prompt: 'WebDAV folder URL',
        placeHolder: 'http://files.example.com:8080/docs/  (aliases webdav/dav/webdavs/davs accepted)',
        ignoreFocusOut: true,
      });
      if (input === undefined) {
        return;
      }
      let uri;
      try {
        uri = normalizeUri(input, WEBDAV_ALIASES);
      } catch (e) {
        vscode.window.showErrorMessage(`Invalid WebDAV URL: ${e.message}`);
        return;
      }
      const name = await vscode.window.showInputBox({
        title: 'Add WebDAV Folder',
        prompt: 'Workspace folder name',
        value: defaultFolderName(uri),
        ignoreFocusOut: true,
      });
      if (name === undefined) {
        return;
      }
      const finalName = name.trim() || defaultFolderName(uri);
      debugChannel.appendLine(`addWebdavFolder: adding ${redactUserinfo(uri.toString(true))} as "${finalName}"`);
      addFolder(uri, finalName);
      debugChannel.appendLine(
        `addWebdavFolder: workspace now has ${(vscode.workspace.workspaceFolders || []).length} folder(s)`
      );
    }),

    vscode.commands.registerCommand('rws.addSshFolder', async () => {
      const hostInput = await vscode.window.showInputBox({
        title: 'Add SSH Folder',
        prompt: 'Remote host [user@]host[:port]',
        placeHolder: 'user@example.com:2222',
        ignoreFocusOut: true,
      });
      if (hostInput === undefined) {
        return;
      }
      const pathInput = await vscode.window.showInputBox({
        title: 'Add SSH Folder',
        prompt: 'Remote absolute path',
        placeHolder: '/srv/project',
        value: '/',
        ignoreFocusOut: true,
      });
      if (pathInput === undefined) {
        return;
      }
      let uri;
      try {
        uri = normalizeUri(`${hostInput}${pathInput.startsWith('/') ? '' : '/'}${pathInput}`, SSH_ALIASES);
      } catch (e) {
        vscode.window.showErrorMessage(`Invalid SSH target: ${e.message}`);
        return;
      }
      const name = await vscode.window.showInputBox({
        title: 'Add SSH Folder',
        prompt: 'Workspace folder name',
        value: defaultFolderName(uri),
        ignoreFocusOut: true,
      });
      if (name === undefined) {
        return;
      }
      addFolder(uri, name.trim() || defaultFolderName(uri));
    }),

    vscode.commands.registerCommand('rws.removeRemoteFolders', async () => {
      const folders = vscode.workspace.workspaceFolders || [];
      const remote = folders
        .map((f, index) => ({ f, index }))
        .filter(({ f }) => REMOTE_SCHEMES.includes(f.uri.scheme));
      if (remote.length === 0) {
        vscode.window.showInformationMessage('rws: no remote folders in this workspace.');
        return;
      }
      const picks = await vscode.window.showQuickPick(
        remote.map(({ f, index }) => ({
          label: f.name,
          description: f.uri.toString(true),
          index,
        })),
        { canPickMany: true, placeHolder: 'Select remote folders to remove' }
      );
      if (!picks || picks.length === 0) {
        return;
      }
      // Remove from the end so earlier indices stay valid.
      for (const pick of picks.slice().sort((a, b) => b.index - a.index)) {
        vscode.workspace.updateWorkspaceFolders(pick.index, 1);
      }
    })
  );
}

function activate(context) {
  const logChannel = vscode.window.createOutputChannel('rws debug');
  const log = (msg) => logChannel.appendLine(`${new Date().toISOString()} ${msg}`);
  context.subscriptions.push(logChannel);
  log('activating rws extension');
  const askpass = new AskpassBridge(context, log);
  const webdav = new WebdavFileSystemProvider(context, log);
  const ssh = new SshFileSystemProvider(context, log, askpass);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider('http', webdav, { isCaseSensitive: true }),
    vscode.workspace.registerFileSystemProvider('https', webdav, { isCaseSensitive: true }),
    vscode.workspace.registerFileSystemProvider('sftp', ssh, { isCaseSensitive: true }),
    askpass,
    webdav,
    ssh
  );
  registerCommands(context, logChannel);
  // Terminates the ssh process behind a folder when that folder is removed
  // from the workspace (Explorer right-click → Remove Folder from
  // Workspace, the Remove Remote Folders command, or manual file edits).
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const f of e.removed) {
        if (f.uri.scheme === 'sftp') {
          ssh.releaseIfUnused(f.uri);
        }
      }
    })
  );
}
function deactivate() {}

module.exports = { activate, deactivate };
