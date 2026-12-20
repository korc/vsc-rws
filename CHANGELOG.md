# Change Log

All notable changes to the **rws (Remote Workspace)** extension are
documented in this file. This file is included in the packaged `.vsix`
and shown on the Marketplace version page.

## [0.0.3] - 2026-12-20

### Added

- **VS Code-native SSH prompts**: when rws spawns `ssh`, password,
  passphrase and PIN prompts now appear as masked VS Code input boxes,
  and host-key confirmation as a yes/no dialog. Implemented as an
  `SSH_ASKPASS` bridge over a local-user-only IPC endpoint (unix socket
  on POSIX, named pipe on Windows) using `RWS_`-prefixed environment
  variables; new setting `rws.sftp.useVsCodeAskpass` (default `true`).
- Gated integration test for the askpass bridge (runs when a
  node-capable VS Code runtime is available), plus prompt-classifier
  and wrapper-template unit tests.
- Test fixture: passphrase-protected SSH key pair under `test-sshd/`
  for exercising the interactive auth path.

### Changed

- **`rws.sftp.batchMode` now defaults to `false`**: interactive prompts
  work out of the box. Enable it to opt into `-o BatchMode=yes`
  (non-interactive key/agent auth only; all prompts, including
  host-key confirmation, are suppressed).
- **Removing an sftp folder from the workspace terminates its `ssh`
  process** (`onDidChangeWorkspaceFolders` → `releaseIfUnused`); the
  session is kept only while another workspace folder still references
  the same endpoint. Termination is PID-scoped: only the child process
  the extension spawned is killed, never a system-wide pattern match.
- The askpass IPC endpoint is hardened: the POSIX socket is bound
  inside a fresh 0700 directory and every request must carry a
  per-session token (`RWS_ASKPASS_TOKEN`); unauthenticated requests are
  refused without prompting.

### Fixed

- The askpass client bounds its wait with a 15-minute timeout, so a
  dead bridge can no longer hang an ssh authentication forever.

## [0.0.2] - 2026-12-19

- Canonical `http`/`https`/`sftp` schemes with alias conversion
  (`webdav`/`dav`/`webdavs`/`davs`/`ssh` accepted as input);
  direct SFTP binary protocol over a persistent `ssh -s host sftp`
  session (no `sftp` client binary required); `rws.webdav.uriOptions`
  per-URI headers; security-review fixes (credential redaction in
  logs, no cross-origin credential forwarding on redirects,
  prototype-pollution header guards, 0600 temp files).

## [0.0.1] - 2026-12-19

- Initial release: WebDAV and SSH workspace folder providers with
  native VS Code Explorer integration.