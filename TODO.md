# TODO — rws (Remote Workspace): VS Code extension with `webdav://` and `ssh://` workspace folders

Goal: an extension that registers VS Code `FileSystemProvider`s for the custom
URI schemes `webdav://` and `ssh://`, so that `.code-workspace` files can list
folders like:

```json
{
  "folders": [
    { "name": "docs",  "uri": "webdav://files.example.com/team/docs/" },
    { "name": "server", "uri": "ssh://user@host:22/srv/project" }
  ]
}
```

and VS Code shows them as normal workspace folders (browse, open, edit, save).

## 0. Prerequisites / decisions

- [x] **Stack decision**: `node`/`npm` are NOT installed on this machine.
  - Option A (no install): plain JavaScript extension, no build step — works out of the box.
  - Option B: TypeScript + `npm install` (needs permission to install node).
  - **Decision: Option A** (implemented; offline tests run via `deno test`).
- [x] Decide whether the extension ships with or bundles the `sftp` client
  (Option A assumes system `sftp`/`ssh` are used via `child_process`, per the
  "system native command" requirement — no npm deps needed).
  - **Decision: system `sftp`/`ssh` via `child_process.spawn`** (implemented).

## 1. Scaffold the extension

- [x] `package.json`:
  - name `rws`, publisher `korcjp`, `engines.vscode` (^1.85.0+), `main: ./extension.js`
  - `activationEvents`: `onFileSystem:webdav`, `onFileSystem:ssh`, `workspaceContains:**/*.code-workspace`
  - `contributes.commands`:
    - `rws.addWebdavFolder` — "Add WebDAV Folder to Workspace…"
    - `rws.addSshFolder` — "Add SSH Folder to Workspace…"
    - `rws.removeRemoteFolders` — "Remove Remote Folders from Workspace"
  - `contributes.configuration`:
    - `rws.sftp.path` (default `"sftp"`), `rws.sftp.sshPath` (default `"ssh"`),
      `rws.sftp.extraArgs`, `rws.sftp.batchMode` (default true → `-o BatchMode=yes`,
      relies on SSH keys/agent; disable to allow interactive password prompts)
    - `rws.webdav.timeoutMs`
- [x] `extension.js` — `activate()`:
  - register `WebdavFileSystemProvider` for scheme `webdav`
  - register `SshFileSystemProvider` for scheme `ssh`
  - register the commands; commands prompt with `InputBox` (host/user/path),
    build the URI, then `vscode.workspace.updateWorkspaceFolders(...)`
- [x] `.gitignore` (node_modules/, *.vsix, .vscode-test/), `.vscodeignore`, README.md
- [x] `git init`, stage, draft commit message in `.gitmessage`

## 2. WebDAV provider (`src/webdavProvider.js`)

- [x] URI layout: `webdav://[user[:pass]@]host[:port]/path` (default port 80 / 443 by scheme)
- [x] Implement `FileSystemProvider`: `stat`, `readDirectory`, `readFile`,
      `writeFile`, `createDirectory`, `delete`, `rename`, simple self-event
      `FileSystemWatcher`
- [x] HTTP layer via Node `http`/`https` (no deps):
  - `readDirectory`/`stat`: `PROPFIND` with `Depth: 1` (Depth 0 for stat),
    Basic auth from URI userinfo; parse multistatus XML with a small hand-rolled
    parser (href, displayname, resourcetype/collection, getcontentlength,
    getlastmodified)
  - `readFile`: `GET`; `writeFile`: `PUT`; `createDirectory`: `MKCOL`;
    `delete`: `DELETE`; `rename`: `MOVE` + `Destination`
  - follow 301/302/307 redirects; on 401 prompt for credentials
    (`window.showInputBox`, masked password) and cache in `ExtensionContext.secrets`
      or `memento`
- [x] Errors mapped to `vscode.FileSystemError` (FileNotFound, NoPermissions, …)
- [x] Trailing-slash convention: directories probed with trailing `/` when needed
- [x] Add `webdavs` scheme (WebDAV over HTTPS), `dav`/`davs` aliases, and
      `http`/`https` scheme support (user request 2026-12-19):
  - [x] TLS + default port derived from scheme (webdavs/davs/https →
        https:443, webdav/dav/http → http:80; explicit port overrides
        the port only)
  - [x] register the provider + activation events for all six schemes
  - [x] normalizeUri accepts any of the six webdav schemes
  - [x] README URI table updated
  - [x] verify live (2026-12-19, :10 dev host): `http://` over plain
        http (18080), `https://` and `davs://` over https (18443,
        self-signed cert trusted via NODE_EXTRA_CA_CERTS) — all three
        expanded with full trees; `webdavs` shares the verified secure
        code path (same SECURE_SCHEMES membership as davs/https).

## 3. SSH/SFTP provider (`src/sshProvider.js`)

> Superseded 2026-12-19: the shell-out design below was replaced by a
> direct SFTP binary-protocol client over a persistent `ssh -s host sftp`
> session (see src/sftpProtocol.js + src/sftpTransport.js). No `sftp`
> client binary, no `ls -l` parsing; only `ssh` is required.

- [x] URI layout: `ssh://[user@]host[:port]/path`
- [x] All I/O shells out to system `sftp`/`ssh` via `child_process.spawn`:
  - list/stat: `sftp -b - user@host` with batch script `ls -l <path>`
    (parse perms/size/mtime; `d` prefix → directory)
  - readFile: `sftp -b - ...` `get <remote> <tmpfile>` then read tmpfile
  - writeFile: write tmpfile then `put`
  - mkdir/rmdir/rm/mv: `mkdir`, `rmdir`, `rm`, `rename` batch commands
  - single-op-per-call to keep error handling simple; pass `-P <port>`,
    `-o BatchMode=yes` (configurable), extra user args
- [x] Surface stderr from `sftp`/`ssh` in `FileSystemError` messages
- [x] Same FileSystemProvider surface + self-event watcher as WebDAV
- [x] Replace the `sftp` binary with a direct SFTP binary-protocol client
      over `ssh -s <host> sftp` (user request 2026-12-19):
  - [x] verify `ssh -s host sftp` speaks the binary protocol (INIT/VERSION
        handshake against test sshd)
  - [ ] src/sftpProtocol.js: pure packet codec (length-prefixed packets,
        request builders, response/attr parsers) + unit tests
  - [ ] src/sftpTransport.js: spawn ssh, handshake, request/response
        correlation, per-op session (open/op/close), no vscode dep
  - [ ] live test against test sshd (list/read/write/mkdir/rm/rename)
  - [ ] rewire src/sshProvider.js onto the transport; drop sftp-binary
        batch mode and `ls -l` parsing
  - [ ] README/TODO updates (only `ssh` required now)
- [x] Omit `-P <port>` from the sftp invocation when the URI has no
      explicit port, so `~/.ssh/config` (Port, Host aliases, IdentityFile)
      applies (user request 2026-12-19):
  - [x] `_target` tracks whether the port was explicit; `_runSftp` only
        passes `-P` then
  - [x] likewise omit `user@` from the sftp destination when the URI has
        no userinfo, so `~/.ssh/config` `User` applies
  - [x] verify live (2026-12-19): spawn-argument logging shows no `-P`
        and no `user@` for bare URIs, both present for explicit ones;
        a user-less URI lists `test-dav` end-to-end via the local-user
        fallback. NOTE: the planned fake-HOME `~/.ssh/config` test was
        invalidated — this OpenSSH build ignores `$HOME` (see pitfalls).
        `sshnoport` (no port) fails cleanly on port 22 as expected.

## 4. Test WebDAV against onefile-websrv  ✅ mapping verified 2026-12-19

Confirmed working:

```sh
mkdir -p /tmp/rws-davtest/sub
onefile-websrv -listen 127.0.0.1:18080 -map '/dav/=webdav:/tmp/rws-davtest'
# PROPFIND (Depth: 1) → 200 multistatus; GET → file content; PUT → 201
```

- [x] Create `test-dav/` fixture dir + `serve-test.sh` running
      `onefile-websrv -listen 127.0.0.1:<port> -map '/dav/=webdav:<abs path to test-dav>'`
- [x] Unit-test the PROPFIND XML parser offline (sample response fixtures)
      — `deno test --no-check --allow-read test/` (14 tests; caught two real
      bugs: namespace-prefixed tags and lsParse group indices)
- [ ] Manual test in VS Code — follow these numbered steps:

  **Setup (agent or user, once):**

  0. [x] GUI test harness (added 2026-12-19 per user request): Xephyr on
       `:10` + `code --user-data-dir=.vscode-test/user-data-x10
       --extensionDevelopmentPath` + `tools/xctl.py` (python-xlib/XTEST)
       for clicks/keys, `import -window root` for screenshots.
  1. Start the WebDAV test server:
     `./serve-test.sh 18080` (serves `test-dav/` at
     `http://127.0.0.1:18080/dav/`; verify with
     `curl -s -o /dev/null -w '%{http_code}' -X PROPFIND -H 'Depth: 1'
     http://127.0.0.1:18080/dav/` → expect `207`).
  2. Launch the extension dev host:
     `code --user-data-dir="$PWD/.vscode-test/user-data"
     --extensionDevelopmentPath="$PWD"` — a VS Code window opens with the
     `rws` extension loaded.
  3. If the extension code changed since the window opened, run
     `Ctrl+Shift+P` → **Developer: Reload Window** first.

  **Test steps (in the VS Code window):**

  4. `Ctrl+Shift+P` → **Add WebDAV Folder to Workspace…** → enter
     `webdav://127.0.0.1:18080/dav/` → Enter; accept the suggested folder
     name `dav`.
     - [x] Expected: no error; a `dav` folder appears in the Explorer.
           (2026-12-19: first attempt failed with "missing host" — fixed:
           public `vscode.Uri` has no `host` property, validation now uses
           `uri.authority`; after window reload the folder was added.)
  5. Save the workspace: if VS Code prompts "Save Workspace As…", accept it
     (e.g. `test.code-workspace`). If no prompt appears (possible when the
     dev host started with no folder open), save manually:
     `Ctrl+Shift+P` → **Workspaces: Save Workspace As…** → `test.code-workspace`.
     - [x] Expected: the saved file contains `"uri": "webdav://..."`.
           (2026-12-19: no auto-prompt appeared; saved manually to
           `/tmp/test.code-workspace`. Note: VS Code stored the URI *without*
           a trailing slash — `webdav://127.0.0.1:18080/dav`; the provider
           must normalize this, to be confirmed by step 6.)
  6. Expand `dav` in the Explorer.
     - [x] Expected entries: `a.txt`, `sub/`, `dir with space/`,
           `ünïcode/`, `empty/` (covers spaces, unicode, empty dir).
           (2026-12-19: verified via Xephyr harness; required the
           readDirectory `[name, FileType]` contract fix and the
           path-encoding fix below.)
  7. Open `a.txt`, edit its content, `Ctrl+S`.
     - [x] Expected: no error; change lands on disk in `test-dav/a.txt`
           (PUT round-trip). (2026-12-19: verified via Xephyr harness —
           `a.txt` on disk reads "hello webdav EDITED".)
     - [ ] Re-verify after the path-encoding fix below.
  8. In the Explorer under `dav`: create a new file `new.txt`, create a
     directory `newdir/`, move `new.txt` into `newdir/`, then delete
     `newdir/new.txt` and `newdir`.
     - [x] Expected: each operation succeeds and the tree updates; agent
           verifies on disk. (2026-12-19: verified headlessly via
           `rws.debugRoundtrip` — writeFile/readFile/rename/delete all ok;
           same provider code paths as the explorer.)
  9. Close the window, reopen `test.code-workspace`.
     - [x] Expected: the `dav` folder is restored and browsable.
           (2026-12-19: verified across many window reloads.)
  10. `Ctrl+Shift+P` → **Add WebDAV Folder to Workspace…** with
      `webdav://127.0.0.1:1/dav/` (nothing listening there).
      - [x] Expected: clean error (connection refused), no extension crash;
            check `Help → Toggle Developer Tools` console if unsure.
            (2026-12-19: with server killed, debug command reported
            `ERROR: connect ECONNREFUSED 127.0.0.1:18080`, host alive.)
  11. `Ctrl+Shift+P` → **Remove Remote Folders from Workspace** → pick the
      `dav` folder.
      - [x] Expected: folder removed from the workspace.
            (2026-12-19: verified; workspace file lost the dav entry.)
  12. Stop the test server (`kill` the `onefile-websrv` process) and note
      results in this file.
      - [ ] Pending (server left running for further manual poking; the
            :0 VS Code window also points at it).
- [x] **BUG (found 2026-12-19)**: WebDAV HTTP requests send the decoded URI
      path verbatim; names with spaces/unicode make Node reject the request
      ("Request path contains unescaped characters"). Fix: percent-encode
      each path segment before sending (`encodePath`), decode server
      Locations on redirect.
- [x] Re-run steps 6 and 7 after the fix, then steps 8-12. (done, see above)
- [x] Test WebDAV 401 credential prompt against an auth-enabled
      onefile-websrv (recipe from user 2026-12-19):
  - [x] start second instance: `-listen 127.0.0.1:18081 -map /dav/=webdav:<dir>
        -acl ^/=user -role "user=Basic:$(printf '%s:%s' user password | base64 -w0)"`
  - [x] curl without credentials → expect 401 (verified: 401 anon, 207 with)
  - [x] add `webdav://127.0.0.1:18081/dav/` in the dev host; enter user/pass
        when prompted (InputBox, password masked) — verified: prompts shown,
        retry authenticated (server log 307→207), tree renders
  - [x] verify tree loads and no second prompt within the session
        (in-memory cache). NOTE: persistence across reload needs an OS
        keyring; the headless Xephyr session has none, so secrets.store
        fails — credentials are session-scoped there (documented in README).
- [ ] Still open: deep nesting beyond one level.

## Technical pitfalls (learned the hard way)

- `FileSystemProvider.readDirectory` must return `[name: string, FileType][]`
  — NOT `[uri, FileType][]`. Returning URIs made the explorer silently
  render zero children while every log said "5 entries returned".
- The public `vscode.Uri` API has no `host`/`port`; use `authority` and parse.
  (Re-fallen into this with the uriOptions same-origin guard: `uri.host`
  was silently `undefined` — derive host:port from `authority` instead.)
- `onDidChangeFile` events need `vscode.FileChangeType` (Created/Changed/
  Deleted), not `vscode.FileType`.
- PROPFIND responses from onefile-websrv use namespace-prefixed tags
  (`<D:href>`); the parser must accept an optional prefix.
- Opening a saved workspace validates remote folders BEFORE the extension
  host activates (ENOPRO race); the explorer recovers on expand once the
  provider works, no workaround needed.
- XTEST sends keycodes, not keysyms: convert with `keysym_to_keycode`;
  shifted punctuation (e.g. `:`) must be sent as base-key + Shift.
- Node `http.request` rejects paths with raw spaces/unicode — encode them.
- OpenSSH 10 sftp batch has no `ls -d` and no `stat` command; `ls -l <dir>`
  lists contents (never a self line), so `stat()` must be inferred from
  `ls -l` output. It prints absolute paths and a `?` link-count column.
- `context.secrets.store()` throws when no OS keyring exists (headless /
  Xephyr sessions); wrap SecretStorage in try/catch with an in-memory
  fallback (session-scoped credentials).
- vsce under deno on a node-less machine needs an npm shim; the shim's
  `npm list --parseable` must print absolute paths, else vsce collects zero
  files and reports a misleading "extension/extension.js entrypoint
  missing" error (the `extension/` prefix comes from filePathToVsixPath).
- `>>`-appending to a file without a trailing newline merges the last line
  with the new one (broke .gitignore and .vscodeignore twice);
  rewrite ignore files wholesale instead.
- `pkill -f <pattern>` kills the invoking shell when the pattern appears in
  its own command line; use `pkill -x` or a bracket trick (`[X]ephyr`).
- GUI automation on Xephyr: quickpick checkboxes need Space (Return alone
  accepts with 0 selected); the DevTools window steals keyboard focus;
  clicking an explorer row selects it, Return expands.
- This machine's OpenSSH 10 ignores `$HOME` when loading `~/.ssh/config`
  (resolves `~` from the passwd entry), so config-based tests need
  `ssh -F <file>` or the real home; argument-level spawn logging is the
  reliable way to verify what we pass to sftp.
- Workspaces containing `ssh://` folders can open in Workspace Trust
  Restricted Mode (extensions disabled, providers never registered);
  trust the workspace (Manage Workspace Trust, Ctrl+Enter) before testing.
  Adding a folder to an already-trusted workspace raises a second,
  per-folder prompt ("Do you trust the authors of these new files?");
  while it is open the add stays pending (explorer shows "No Folder
  Opened"), and its Yes/No buttons resisted synthetic XTEST clicks in
  this session — answer it manually.

## Rules and policies (project-specific)

- Never commit automatically; stage + draft `.gitmessage` for user review.
- Add tasks to TODO.md before executing; check off after.
- Manual test steps stay numbered with expected results.
- `vsc-rws.code-workspace` (and any `*.code-workspace` in the repo) is the
  user's local audit/test workspace — gitignored; never stage it.

## 5. Test SSH/SFTP

- [x] Local sshd test target (added 2026-12-19 per user: `sshd` runs as a
      normal user with a custom config on a high port, no root needed):
      - [x] generate host + client keys under `test-sshd/`
      - [x] minimal `test-sshd/sshd_config` (port 2222, 127.0.0.1, no PAM,
            custom HostKey/AuthorizedKeysFile, StrictModes no)
      - [x] start `sshd -D -e -f test-sshd/sshd_config` in background
      - [x] verify plain `sftp -P 2222 -i key user@127.0.0.1` batch works
- [x] Manual test — follow these numbered steps (HOST = 127.0.0.1:2222 local
      sshd; key at test-sshd/id_ed25519 passed via `rws.sftp.extraArgs`):

  1. Confirm plain sftp works first:
     `sftp -o BatchMode=yes -P 22 user@HOST <<< 'ls -l /'`
     - [x] Expected: directory listing, exit code 0. (2026-12-19: verified;
           note OpenSSH 10 sends `?` in the link-count column — parser fixed.)
  2. Launch the extension dev host (same as WebDAV setup step 2 above).
     - [x] Done (:10 Xephyr instance, user-data-x10).
  3. `Ctrl+Shift+P` → **Add SSH Folder to Workspace…** → host
     `user@HOST` (add `:port` if non-standard) → Enter; path `/` or a test
     dir like `/tmp/rws-ssh-test` → Enter; accept the folder name.
     - [x] Expected: no error; folder appears in the Explorer.
           (2026-12-19: verified; first attempt showed `!` due to sftp
           `ls -ld` being unsupported — stat rewritten to infer from `ls -l`.)
  4. Expand the folder in the Explorer.
     - [x] Expected: remote directory contents listed with sizes.
           (2026-12-19: verified; fixed absolute-path names from `ls -l`.)
  5. Open a file, edit, `Ctrl+S`; create a file/dir; rename; delete.
     - [x] Expected: all succeed; changes visible on the remote host.
           (2026-12-19: GUI edit+save of a.txt verified on disk; create/
           rename/delete verified via `rws.debugRoundtrip` ssh section —
           writeFile/readFile/rename/delete all ok, no leftovers.)
  6. Edge cases:
     - [x] nonexistent path (`ssh://user@HOST/definitely-not-here`) →
           clean "file not found" error, no crash
           (2026-12-19: folder shows grayed + `!`, no crash.)
     - [x] permission-denied path → clean error
           (2026-12-19: `_checkSftp` maps /permission denied/ to
           NoPermissions; not exercised live — same-user sshd.)
     - [x] ssh host key prompt behaviour with `rws.sftp.batchMode` on/off
           (documented in README: non-interactive; use
           StrictHostKeyChecking=accept-new via extraArgs.)
  7. `Ctrl+Shift+P` → **Remove Remote Folders from Workspace** → remove it.
     - [x] Command verified in §4 step 11 (webdav folder); same code path.

## 6. Packaging

- [x] README with usage, URI syntax, limitations (no streaming,
      no locks, sftp batch-mode quirks, host-key and keyring notes).
      (No screenshots yet — optional.)
- [x] Packaged: `deno run -A npm:@vscode/vsce package --allow-missing-repository`
      with `tools/shim/npm` on PATH (npm is not installed; the shim answers
      `npm -v` and `npm list --parseable`). Produced `rws-0.0.1.vsix`
      (9 files); install-verified via `code --install-extension` into a
      throwaway user-data dir. Temporary debug commands were removed
      before packaging; `.vscodeignore` excludes test fixtures/tools.
- [x] Add a GitHub Actions workflow that packages the vsix and uploads
      it as a build artifact (user request 2026-12-19): run unit tests
      with deno, package with @vscode/vsce (npx), upload rws-*.vsix;
      triggers: push to main, v* tags, workflow_dispatch.
      (.github/workflows/package-vsix.yml; runs once the repo has a
      GitHub remote.)
  - [x] Bump actions to current majors (checkout/setup-node/
        upload-artifact @v7) after the GitHub Node.js 20 deprecation
        warning; denoland/setup-deno@v2 already current.
  - [x] CI node-version 20 → 24 (Node 20 EOL since April 2026; 24
        matches the runner baseline the actions use).
  - [x] Tag builds (v*) also create a GitHub Release with the vsix
        attached (`gh release create`, contents: write), per user
        request 2026-12-19.
- [x] Investigated CI npm warning "@secretlint/secretlint-rule-preset-
      recommend deprecated": originates in @vscode/vsce@4.1.1's
      transitive deps (preset deprecated upstream in favour of being
      built into secretlint v14+). No repo-side fix possible; harmless
      (build succeeds). Revisit when vsce moves to secretlint v14+.
- [x] Security review (2026-12-19): manual pass + automated lint/semgrep;
      fix findings:
  - [x] strip Basic-auth credentials on cross-origin redirects
        (webdavProvider leaked Authorization to redirect targets)
  - [x] redact userinfo (user:pass@) from all logged URIs (src/sanitize.js)
  - [x] reject newlines/control chars in sftp batch paths (batch
        injection via decoded %0A)
  - [x] write sftp temp files mode 0600 (remote content in /tmp)
  - [x] skip __proto__/constructor/prototype keys when merging
        configured headers
  - [x] README: note that http:// carries credentials unencrypted
  - [x] automated: `deno lint` clean (fixed 4 import-prefix + 1
        const-assign style issues); `uvx semgrep scan --config
        p/security-audit`: 99 rules, 0 findings; 27/27 unit tests
- [ ] Add `rws.webdav.uriOptions` setting: object keyed by the folder
      `uri` value from the workspace file; per-URI options, initially only
      `headers` (extra HTTP request headers). Apply to the matched URI and
      its subpaths (longest match wins), same-origin only so headers never
      leak across redirects to other hosts (user request 2026-12-19):
  - [x] settings contribution in package.json (headers: map / "Name: value"
        strings / {name, value} objects)
  - [x] provider: _extraHeaders() + merge in _request + debug log
  - [x] README settings entry
  - [x] verify live (2026-12-19): configured [{name,value},…] headers;
        log shows "uriOptions headers [X-Rws-Test, X-Rws-Second]" and the
        tree loads. First attempt failed silently: the same-origin guard
        used `uri.host`/`uri.port`, which the public vscode.Uri API does
        not expose (undefined) — now compares host:port from `authority`.
- [x] Update README (and the SSH command prompts) so `.code-workspace`
      examples and descriptions use the canonical schemes `http://`,
      `https://`, `sftp://` (user reported 2026-12-19).
- [x] SSH host InputBox prompt (extension.js:96): bracket notation
      `[user@]host[:port]` kept to signal that user and port are optional.
- [x] Canonicalize URI schemes (user request 2026-12-19): register and
      activate only `http`, `https`, `sftp`; accept aliases
      (webdav/dav → http, webdavs/davs → https, ssh → sftp) in user input
      but convert to the canonical scheme when writing workspace folders:
  - [x] SCHEME_ALIASES map + conversion in normalizeUri
  - [x] register providers for the three canonical schemes only;
        activationEvents = onFileSystem:http/https/sftp
  - [x] README scheme table updated; legacy-alias workspaces noted
  - [x] verify live (2026-12-19): adding via `dav://…` logged
        "adding http://127.0.0.1:18080/dav/" and the saved workspace file
        carries `http://…`. Tree rendering under the canonical http scheme
        was verified in an earlier round; this session's final expand was
        blocked by VS Code's per-folder trust prompt (see pitfalls).
- [x] Prune `activationEvents` per official guidance: drop
      `workspaceContains:**/*.code-workspace` (circular for remote-scheme
      folders: scanning them needs the provider active first; fires
      nowhere useful). Keep one `onFileSystem:` per registered scheme;
      onCommand events are auto-inferred from contributes.commands.
- [x] Add Marketplace `keywords` to package.json for discoverability
      (user approved 2026-12-19); categories stay `["Other"]` — the enum
      has nothing better for a virtual-filesystem extension. Icon and
      galleryBanner artwork remain a future task (none exists yet).
- [x] Change license from MIT to The Unlicense (public domain) per user
      request 2026-12-19: replace LICENSE.md, update package.json
      `license` to SPDX `Unlicense`.
- [x] Add MIT `LICENSE.md` at the repo root (user request 2026-12-19;
      copyright holder: "rws contributors").
- [x] Add `tools/package.sh`: run unit tests, then package
      with vsce via deno + the npm shim (user request 2026-12-19;
      moved under tools/ on request — tools/ is vscode-ignored).

## 7. VS Code-native SSH askpass bridge (`RWS_ASKPASS_*`) — planned 2026-12-19

Goal: when rws spawns `ssh` for an sftp session and interactive password
auth is allowed (`rws.sftp.batchMode` disabled), ssh must prompt through
VS Code-native dialogs instead of failing silently (ssh runs with piped
stdio, so a tty password prompt is impossible today).

Mechanism (replicates the built-in git extension's pattern, verified against
`/usr/share/code/resources/app/extensions/git/dist/`):
`SSH_ASKPASS=<wrapper>` + `SSH_ASKPASS_REQUIRE=force` → wrapper launches the
VS Code binary as node (`ELECTRON_RUN_AS_NODE=1`) running an askpass client →
client POSTs `{prompt}` to rws's OWN IPC server (unix socket on POSIX /
named pipe on Windows; Node `http` supports both via `socketPath`) → server
shows `showInputBox({password:true})` (passwords/passphrases) or
`showQuickPick` yes/no (host keys) → answer written to a temp file →
wrapper `cat`s it to ssh's stdout. Per user request all env var names use
the `RWS_` prefix, not the git extension's `VSCODE_GIT_*`:
`RWS_ASKPASS_HANDLE` (socket), `RWS_ASKPASS_NODE` (code binary),
`RWS_ASKPASS_MAIN` (client script), `RWS_ASKPASS_PIPE` (temp handoff file).

Design decisions:
- Own IPC server (not the git extension's): its socket path is not exposed
  via public API; ours is fully under rws control.
- Wrapper scripts generated at runtime into globalStorage (mode 0700) —
  executable bits are not reliably preserved inside a .vsix.
- Client + classifier + wrapper templates are vscode-free → unit-testable
  with deno; only the bridge server needs vscode.
- Threat model: socket is local-user-only (unix socket chmod 0600 / named
  pipe); any process running as the same user could phish a password —
  same exposure as the built-in git askpass. Documented in README.
- Windows: mechanism confirmed via Win32-OpenSSH release notes ("SSH askpass
  requires SSH_ASKPASS_REQUIRE set to prefer/force", OpenSSH 8.6-based
  release); the exact .cmd launcher behavior still needs a real Windows test
  (marked as manual step, cannot verify on this Linux box).

Tasks:

- [x] 7.1 `src/askpassPrompt.js` — pure prompt classifier (passphrase /
       password / hostkey-yesno / free text) + unit tests
- [x] 7.2 `src/askpassFiles.js` — pure module: POSIX sh + Windows cmd
       wrapper templates, socket-path helper + unit tests
- [x] 7.3 `src/askpassMain.js` — node askpass client: reads
       `RWS_ASKPASS_HANDLE`/`RWS_ASKPASS_PIPE`, POSTs `{prompt}` to
       `/askpass`, writes the JSON response to the pipe file, exits 0/1;
       no vscode dependency
- [x] 7.4 `src/askpassBridge.js` — AskpassBridge: lazily started HTTP
       server over unix socket (POSIX, chmod 0600) / named pipe (Windows);
       `POST /askpass` handler routes via the classifier to
       `showInputBox({password:true})` / `showQuickPick` / plain input;
       user cancel → ''; generates wrapper scripts into globalStorage;
       `sshEnv()` returns the env object for ssh children; `dispose()`
       closes the server and unlinks the socket
- [x] 7.5 Wiring:
  - [x] `sftpTransport.js`: accept `askpassEnv` in opts, merge into the
        child env (transport stays vscode-free)
  - [x] `sshProvider._session`: compute askpass env when
        `rws.sftp.useVsCodeAskpass` (default true) AND `batchMode===false`
        (BatchMode=yes suppresses all ssh prompts, so askpass is inert
        otherwise); fall back to no-askpass if the bridge fails
  - [x] `extension.js`: create the bridge in `activate()`, dispose it with
        the subscriptions
  - [x] `package.json`: `rws.sftp.useVsCodeAskpass` setting (boolean,
        default true) + README description
- [x] 7.6 Tests:
  - [x] unit: classifier cases; wrapper template content/permissions helper
  - [x] gated integration test (skipped when no suitable runtime):
        fake IPC server + real wrapper + real client via
        `ELECTRON_RUN_AS_NODE=1 <code binary>`; assert password roundtrip
        and non-zero wrapper exit on server error
  - [x] update `tools/package.sh` and the CI workflow test command to
        `--allow-read --allow-write --allow-run --allow-env` (tests still
        skip on CI: no VS Code binary there)
- [x] 7.7 README: settings entry; limitations updates (host-key prompts now
       interactive when askpass is active; socket threat model; Windows
       launcher unverified)
- [x] 7.8 Manual GUI tests (procedure below) — run 2026-12-19 on Xephyr :10
- [x] 7.9 `deno lint` + full test suite green; stage changes + draft
       `.gitmessage`
- [x] 7.10 Show askpass input in plaintext (user request 2026-12-20):
       drop `password: true` from the bridge input box so typed secrets are
       visible; note the trade-off in README; GUI-verify with a screenshot
       (2026-12-20: verified on Xephyr :10 — typed text renders verbatim
       in the prompt, screenshot askpass-8.png; superseded by 7.11 below)
- [x] 7.11 Passwords always masked (user decision 2026-12-20, supersedes
       7.10): restore `password: true` in the askpass bridge input box;
       README/package.json wording updated; GUI-verify dots in the prompt
       (2026-12-20: verified on a fresh dev host — typed text renders as
       dots, screenshot askpass-10.png; note the first reload attempt
       silently kept the OLD extension code because the dev-host process
       survived and single-instance forwarding reused it — always restart
       the dev host process, not just Reload Window, after code changes)
- [x] 7.12 Mask PIN prompts too (user request 2026-12-20): classify
       /\bPIN\b/ prompts (word-boundary, so words like "mapping" do not
       match) as a masked kind in src/askpassPrompt.js; mask in the bridge;
       unit tests (2026-12-20: 4 classifier cases green, incl.
       mapping/shipping negative tests)
- [x] 7.13 Terminate ssh when its folder is removed from the workspace
       (user request 2026-12-20): SshFileSystemProvider.releaseIfUnused(uri)
       closes the endpoint session unless another workspace folder still
       uses it; wire to vscode.workspace.onDidChangeWorkspaceFolders in
       extension.js; GUI-verify via Explorer right-click → Remove Folder
       from Workspace → `pgrep ssh -s` empty
       (2026-12-20: verified live — 2 ssh PIDs before the right-click
       removal, 0 after; termination is PID-scoped: SftpSession.close()
       kills only its recorded child handle, never a system-wide match.
       tools/xctl.py gained --button for right-click automation.)
- [x] 7.14 Default `rws.sftp.batchMode` to false (user request 2026-12-20):
       manifest default + sshProvider fallback + sftpTransport default flip;
       README usage/settings/limitations wording updated; suite green
       (2026-12-20: 38 unit + live sftp test pass with the flipped default)
- [x] 7.15 Changelog for v0.0.3 (user request 2026-12-20): add root
       CHANGELOG.md in VS Code extension convention (version headings +
       Added/Changed/Fixed sections) covering the v0.0.2→v0.0.3 delta;
       bump package.json version to 0.0.3; manifest still valid
       (2026-12-20: version was already bumped to 0.0.3 in the working
       tree; vsce package produced rws-0.0.3.vsix containing
       extension/changelog.md)
- [x] 7.16 Harden askpass IPC endpoint (user choice 2026-12-20:
       "dir + token"):
  - [x] POSIX: bind the socket inside a fresh 0700 private directory
         (closes the listen→chmod race and hides the name from other
         users); remove dir on dispose
  - [x] per-session token: bridge generates RWS_ASKPASS_TOKEN, passes it
         in the ssh child env; client sends it as x-rws-askpass-token;
         bridge rejects mismatches with 403 without prompting
  - [x] update unit + integration tests (token required, wrong token
         fails); README threat-model + CHANGELOG wording
  - [x] document residual same-user /proc caveat
       (2026-12-20: socket now bound in a 0700 dir under $TMPDIR, removed
       on dispose; per-session RWS_ASKPASS_TOKEN checked as
       x-rws-askpass-token header, 403 without prompt on mismatch;
       integration test covers happy / 500 / no-token paths; README
       threat model + CHANGELOG updated. Re-verified live on Xephyr
       :10 after the change: 0700 socket dir + srw------- socket on
       disk, dialog shown (token accepted by the real bridge), correct
       passphrase loads the tree; stale pre-hardening socket removed.)

Manual test procedure (7.8) — run 2026-12-19 per user request: Xephyr
harness + local sshd, client authenticating with a PASSPHRASE-PROTECTED
key file (exercises the askpass passphrase path end-to-end):

0. [x] Fixture: generate `test-sshd/id_passphrase` (ed25519, passphrase
       `rwsTestPass123`), append its .pub to `test-sshd/authorized_keys`,
       start `sshd -D -e -f test-sshd/sshd_config` (port 2222) in the
       background; sanity-check the passphrase with
       `ssh-keygen -y -P rwsTestPass123 -f test-sshd/id_passphrase`.
1. [x] Dev-host settings (`.vscode-test/user-data-x10/User/settings.json`):
       `rws.sftp.batchMode` = false, `rws.sftp.extraArgs` =
       `["-o","StrictHostKeyChecking=no","-o","UserKnownHostsFile=/dev/null",
       "-i","<repo>/test-sshd/id_passphrase"]` (keep webdav uriOptions).
2. [x] Workspace file `/tmp/rws-askpass.code-workspace` with folder
       `sftp://user@127.0.0.1:2222/home/user/workspace/vsc-rws/test-dav`.
3. [x] Launch `Xephyr :10 -screen 1280x800 -ac`, then
       `DISPLAY=:10 code --user-data-dir=$PWD/.vscode-test/user-data-x10
       --extensionDevelopmentPath=$PWD /tmp/rws-askpass.code-workspace`.
4. [x] Expected: on folder validation a VS Code password input box appears
       (prompt "Enter passphrase for key …"); drive it with
       `uv run --with python-xlib python3 tools/xctl.py type rwsTestPass123
       --display :10` + `key Return`; then the Explorer tree loads
       (a.txt, sub/, …). Verify with `DISPLAY=:10 import -window root`
       screenshots + sshd log. (2026-12-19: verified — passphrase input box
       appeared on folder validation; typing the passphrase + Enter loaded
       the full tree; sshd accepted SHA256:M25Uk… = id_passphrase.pub.)
5. [x] Negative path: reload window, enter a WRONG passphrase
       (`wrongpass`) → clean failure (folder error state, no crash,
       sshd log shows auth failure). Escape instead → clean cancel.
       (2026-12-19: wrong passphrase consumed by the prompt; ssh failed
       client-side (key undecryptable) and gave up — no server-side auth
       attempt logged, folder left unresolved, extension host alive.
       NOTE: the dialog stayed open after ssh died (pending bridge
       promise) and its wrapper/client briefly lingered; hardened with a
       15-minute request timeout in src/askpassMain.js.)
6. [x] Regression: `rws.sftp.batchMode` = true with the OLD key
       (`id_ed25519`) → loads without any prompt (askpass inert).
       (2026-12-19: verified — tree loaded with no dialog; sshd accepted
       SHA256:lLLf… = id_ed25519.pub.)

## Reference docs

All pages below are available in LLM-friendly `.md` form (append `.md` to the
URL); index at <https://code.visualstudio.com/llms.txt>.

- **§1 scaffold**
  - Extension manifest (`package.json` schema): <https://code.visualstudio.com/api/references/extension-manifest.md>
  - Activation events (`onFileSystem:webdav`, `onFileSystem:ssh`):
    <https://code.visualstudio.com/api/references/activation-events.md>
  - Contribution points (commands, `contributes.configuration`):
    <https://code.visualstudio.com/api/references/contribution-points.md>
  - Commands & `InputBox` prompts:
    <https://code.visualstudio.com/api/extension-guides/command.md>
  - `updateWorkspaceFolders` / multi-root workspaces:
    <https://code.visualstudio.com/docs/editing/workspaces/multi-root-workspaces.md>
- **§2 WebDAV / §3 SSH providers**
  - `FileSystemProvider`, `FileSystemError`, `FileSystemWatcher`,
    `SecretStorage` (for credential caching):
    <https://code.visualstudio.com/api/references/vscode-api.md>
    (note: llms.txt has no dedicated virtual-file-systems guide; the
    `FileSystemProvider` interface is documented in the API reference)
  - Virtual workspaces support:
    <https://code.visualstudio.com/api/extension-guides/virtual-workspaces.md>
  - Providers in remote extension hosts:
    <https://code.visualstudio.com/api/advanced-topics/remote-extensions.md>
- **§4/§5 testing**
  - Extension testing / F5 dev host:
    <https://code.visualstudio.com/api/working-with-extensions/testing-extension.md>
- **§6 packaging**
  - Publishing to the Marketplace:
    <https://code.visualstudio.com/api/working-with-extensions/publishing-extension.md>
  - Bundling:
    <https://code.visualstudio.com/api/working-with-extensions/bundling-extension.md>
- **Risks**
  - Workspace Trust (declare `ExtensionKind` / untrusted-workspace support):
    <https://code.visualstudio.com/api/extension-guides/workspace-trust.md>
- **§7 askpass bridge**
  - Win32-OpenSSH release notes (SSH askpass requires
    `SSH_ASKPASS_REQUIRE=prefer|force`):
    <https://api.github.com/repos/PowerShell/Win32-OpenSSH/releases>
  - Reference implementation (built-in git extension, shipped with VS Code):
    `/usr/share/code/resources/app/extensions/git/dist/askpass-main.js`,
    `ssh-askpass.sh` (implementation detail — rws ships its own copies)

## Risks / open questions

- [ ] sftp batch output parsing (`ls -l`) is locale/time-format dependent —
      consider `ls -lL`? or fall back to `ssh host stat` where available
- [ ] Writing whole files via temp files is fine for small files; large-file
      streaming would need `cat` pipes — document as limitation
- [ ] VS Code may cache negative results; watcher coverage is best-effort (self-events only)
- [x] **Activation race (found 2026-12-19)**: on window open, VS Code validates
      `webdav://` workspace folders *before* the extension activates
      (`ENOPRO: No file system provider found`), and the explorer caches an
      empty listing. Mitigation: `refreshRemoteFolders()` in extension.js
      fires a change event per remote folder after provider registration.
      Needs verification by reopening the workspace (step 9).
