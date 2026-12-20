# rws — Remote Workspace

A VS Code extension that registers `FileSystemProvider`s for the URI schemes
`http://`, `https://` (WebDAV) and `sftp://` (SSH), so remote locations can
be used as ordinary workspace folders in `.code-workspace` files:

```json
{
  "folders": [
    { "name": "docs",   "uri": "http://files.example.com/team/docs/" },
    { "name": "server", "uri": "sftp://user@host/srv/project" }
  ]
}
```

Only these canonical schemes are registered and activated; the aliases
`webdav://`, `dav://`, `webdavs://`, `davs://` and `ssh://` are accepted as
user input and converted to the canonical scheme (see below).

## Usage

- Command palette → **Add WebDAV Folder to Workspace…** — enter a URL like
  `http://host[:port]/path` or `https://host[:port]/path`; the aliases
  `webdav://`, `dav://`, `webdavs://`, `davs://` are accepted and converted.
  Userinfo `user:pass@` is supported but discouraged; the extension prompts
  and caches credentials on 401 instead.
- Command palette → **Add SSH Folder to Workspace…** — enter the host
  (`user@host[:port]`; the user is optional and `~/.ssh/config` applies)
  and an absolute remote path; `ssh://`-style input is converted to
  `sftp://`. Key-based auth (or agent) works out of the box; by default
  (`rws.sftp.batchMode` off) interactive password/passphrase/PIN prompts and
  host-key confirmation appear as native VS Code dialogs (see
  `rws.sftp.useVsCodeAskpass`). Enable `rws.sftp.batchMode` to restrict ssh
  to non-interactive auth.
- Command palette → **Remove Remote Folders from Workspace** — pick which
  `http://` / `https://` / `sftp://` folders to drop.

## URI syntax

| Canonical scheme | Accepted input aliases | Default port / protocol |
|------------------|------------------------|-------------------------|
| `http`           | `webdav`, `dav`        | 80, HTTP                |
| `https`          | `webdavs`, `davs`      | 443, HTTPS              |
| `sftp`           | `ssh`                  | 22, SSH/SFTP            |

Aliases are converted to the canonical scheme when the folder is written
into a `.code-workspace` file; only the three canonical schemes are
registered and activated. TLS follows the canonical scheme; an explicit
`:port` overrides only the port number. Workspaces saved with legacy
alias schemes (`webdav://`, `davs://`, `ssh://`) are not resolved —
re-add the folder or edit the file to a canonical scheme.

## Settings

- `rws.sftp.path` (default `sftp`) — path to the sftp binary
- `rws.sftp.sshPath` (default `ssh`) — path to the ssh binary (reserved)
- `rws.sftp.extraArgs` (default `[]`) — extra args for every sftp call
- `rws.sftp.batchMode` (default `false`) — pass `-o BatchMode=yes` when
  enabled: restricts ssh to non-interactive auth (keys/agent only) and
  suppresses all prompts, including host-key confirmation
- `rws.sftp.useVsCodeAskpass` (default `true`) — when `batchMode` is
  disabled, route ssh password/passphrase/PIN prompts through VS Code
  input boxes (entered text is masked) and host-key confirmation through
  a yes/no dialog (the extension sets `SSH_ASKPASS` +
  `SSH_ASKPASS_REQUIRE=force` on the ssh processes it spawns). Disable to
  fall back to plain ssh behavior.
- `rws.webdav.timeoutMs` (default `15000`) — HTTP timeout
- `rws.webdav.uriOptions` — per-URI options keyed by the folder `uri`
  value from the `.code-workspace` file (canonical scheme). Options apply
  to requests for that URI and its subpaths (longest match wins,
  same-origin only). Currently supported option: `headers` — extra HTTP
  request headers, accepted as a name→value map, a list of
  `"Name: value"` strings, or a list of `{"name", "value"}` objects:

  ```json
  "rws.webdav.uriOptions": {
    "http://files.example.com/dav": {
      "headers": [{ "name": "X-App-Hdr", "value": "My app header" }]
    }
  }
  ```

## Limitations

- No streaming: `readFile` returns the whole file; `writeFile` buffers the
  content in memory (SSH transfers chunk it at 32 KiB over the protocol).
- No file locks; watchers only report changes made through this extension
  (self-events), not external edits.
- SSH operations use one persistent ssh process per endpoint
  (`ssh -s host sftp`) multiplexing the SFTP binary protocol; the session
  is recycled when it dies. Only the `ssh` binary is required — no `sftp`
  client. No recursive delete.
- WebDAV `DELETE` only removes files and empty directories (no PROPPATCH-based
  recursive delete).
- SSH host keys: with the default settings (`batchMode` off +
  `useVsCodeAskpass` on), host-key confirmation is offered as a yes/no
  dialog. With `rws.sftp.batchMode` enabled (or askpass disabled), `ssh`
  runs with piped stdio and `BatchMode=yes`, so pre-accept the host key
  (e.g. `ssh-keyscan >> ~/.ssh/known_hosts`) or pass
  `-o StrictHostKeyChecking=accept-new` (and `-i <key>`) via
  `rws.sftp.extraArgs`.
- The askpass bridge exposes a local-user-only IPC endpoint: on POSIX the
  unix socket (mode 0600) is bound inside a fresh 0700 directory under
  `$TMPDIR`; on Windows a named pipe. Every request must also carry a
  per-session token (`RWS_ASKPASS_TOKEN`); unauthenticated requests are
  refused without prompting. A process running as the same user can still
  connect and read the token from `/proc` — the same trust boundary as
  VS Code's built-in git askpass. The Windows `.cmd` wrapper is
  implemented but not yet verified on a real Windows host.
- Askpass and WebDAV credential prompts both mask entered text; ssh
  password, passphrase and PIN prompts are masked (user decision
  2026-12-20).
- Removing an sftp folder from the workspace terminates its ssh process
  (the extension kills only the child it spawned, by recorded PID).
- WebDAV credentials are cached in VS Code SecretStorage (OS keyring). In
  environments without a keyring (e.g. headless sessions) they are cached
  per session only and re-prompted after a reload.
- Plain `http://` folders send Basic credentials (when prompted) over the
  network unencrypted — use `https://` for credential-bearing servers.
  Credentials are never forwarded across redirects to other origins, and
  passwords are redacted from logs.