// Tests for the VS Code-native SSH askpass bridge (TODO.md §7).
//   deno test --no-check --allow-read --allow-write --allow-run --allow-env test/askpass.test.js
// The integration test is gated: it needs a node-capable runtime (VS Code
// binary via ELECTRON_RUN_AS_NODE=1) plus run/write/env permissions, and is
// skipped otherwise (e.g. on CI).
import { assertEquals, assert } from '@std/assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyAskpassPrompt, askpassPromptLabel } = require('../src/askpassPrompt.js');
const files = require('../src/askpassFiles.js');

// --- 7.1 prompt classifier -------------------------------------------------

Deno.test('classifyAskpassPrompt: password prompt', () => {
  assertEquals(classifyAskpassPrompt("user@host's password: "), 'password');
  assertEquals(classifyAskpassPrompt('Password for user@host'), 'password');
});

Deno.test('classifyAskpassPrompt: key passphrase prompt', () => {
  assertEquals(
    classifyAskpassPrompt("Enter passphrase for key '/home/u/.ssh/id_ed25519':"),
    'passphrase'
  );
});

Deno.test('classifyAskpassPrompt: host-key confirmation prompt', () => {
  const prompt = [
    "The authenticity of host '[127.0.0.1]:2222' can't be established.",
    'ED25519 key fingerprint is SHA256:abc123.',
    'This key is not known by any other names.',
    'Are you sure you want to continue connecting (yes/no/[fingerprint])? ',
  ].join('\n');
  assertEquals(classifyAskpassPrompt(prompt), 'hostkey');
});

Deno.test('classifyAskpassPrompt: fallback + edge cases', () => {
  assertEquals(classifyAskpassPrompt('Some other prompt: '), 'text');
  assertEquals(classifyAskpassPrompt(''), 'text');
  assertEquals(classifyAskpassPrompt(undefined), 'text');
});

Deno.test('classifyAskpassPrompt: PIN prompts are a masked kind', () => {
  assertEquals(classifyAskpassPrompt('Enter PIN for your security key:'), 'pin');
  assertEquals(classifyAskpassPrompt('Enter PIN code:'), 'pin');
  // word-boundary: words merely containing "pin" must NOT match
  assertEquals(classifyAskpassPrompt('checking mapping table:'), 'text');
  assertEquals(classifyAskpassPrompt('shipping status update:'), 'text');
});

Deno.test('askpassPromptLabel: first line only, capped', () => {
  assertEquals(askpassPromptLabel("  host's password: \nsecond line"), "host's password:");
  assertEquals(askpassPromptLabel('x'.repeat(500)).length, 200);
});

// --- 7.2 wrapper templates + socket paths -----------------------------------

Deno.test('askpass wrapper templates', () => {
  assert(files.WRAPPER_SH.startsWith('#!/bin/sh'));
  assert(files.WRAPPER_SH.includes('mktemp'));
  assert(files.WRAPPER_SH.includes('"$RWS_ASKPASS_NODE" "$RWS_ASKPASS_MAIN"'));
  assert(files.WRAPPER_SH.includes('cat "$pipe"'));
  assert(files.WRAPPER_SH.includes('exit $status'));
  assert(files.WRAPPER_CMD.includes('type "%RWS_PIPE%"'));
  assert(files.WRAPPER_CMD.includes('exit /b 1'));
  assertEquals(files.askpassWrapperName(), process.platform === 'win32' ? 'rws-askpass.cmd' : 'rws-askpass.sh');
  assert(files.askpassWrapperScript().includes(process.platform === 'win32' ? '@echo off' : 'mktemp'));
});

Deno.test('askpassSocketPath and private dir', () => {
  if (process.platform === 'win32') {
    assertEquals(files.askpassSocketDir(undefined, 42, 'ab'), null);
    assert(files.askpassSocketPath(undefined, 42, 'ab').includes('rws-askpass-42-ab'));
  } else {
    assertEquals(files.askpassSocketDir('/tmp', 42, 'ab'), '/tmp/rws-askpass-42-ab');
    assertEquals(files.askpassSocketPath('/tmp', 42, 'ab'), '/tmp/rws-askpass-42-ab/s');
  }
});

// --- 7.3/7.4 gated integration: wrapper + client + fake IPC server ---------

const FAKE_SERVER_JS = `
'use strict';
const http = require('http');
const [sock, answer, statusArg, token] = process.argv.slice(2);
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.headers['x-rws-askpass-token'] !== token) {
      res.writeHead(403);
      res.end();
      setTimeout(() => process.exit(0), 0);
      return;
    }
    res.writeHead(Number(statusArg), { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
    setTimeout(() => process.exit(0), 0);
  });
});
server.listen({ path: sock });
`;

async function detectRuntime() {
  // Needs: read (stat the binary), run (exec wrapper + node), write (tmp),
  // env (build child env), plus an existing node-capable runtime.
  const perms = ['read', 'run', 'write', 'env'];
  for (const name of perms) {
    try {
      if (Deno.permissions.querySync({ name }).state !== 'granted') {
        return null;
      }
    } catch {
      return null;
    }
  }
  const candidates = [Deno.env.get('RWS_TEST_NODE'), '/usr/share/code/code', '/usr/bin/code'].filter(Boolean);
  for (const bin of candidates) {
    try {
      const st = await Deno.stat(bin);
      if (st.isFile) {
        return bin;
      }
    } catch {
      // try next
    }
  }
  return null;
}

Deno.test({
  name: 'integration: askpass wrapper roundtrip via VS Code node runtime',
  ignore: !(await detectRuntime()),
  fn: async () => {
    const nodeBin = await detectRuntime();
    const tmp = await Deno.makeTempDir({ prefix: 'rws-askpass-test-' });
    const sock = `${tmp}/fake.sock`;
    const mainJs = new URL('../src/askpassMain.js', import.meta.url).pathname;
    const wrapper = `${tmp}/rws-askpass.sh`;
    await Deno.writeTextFile(wrapper, files.WRAPPER_SH);
    await Deno.chmod(wrapper, 0o700);
    const baseEnv = { ...Deno.env.toObject(), ELECTRON_RUN_AS_NODE: '1' };

    const runWrapper = (prompt, env) =>
      new Deno.Command(wrapper, {
        args: [prompt],
        env: { ...baseEnv, ...env },
        stdout: 'piped',
        stderr: 'piped',
      }).output();

    try {
      // Happy path: bridge answers "s3cret" with 200.
      const serverJs = `${tmp}/fake-server.js`;
      await Deno.writeTextFile(serverJs, FAKE_SERVER_JS);
      const srv = new Deno.Command(nodeBin, {
        args: [serverJs, sock, 's3cret', '200', 'testtoken'],
        env: baseEnv,
        stdout: 'null',
        stderr: 'null',
      }).spawn();
      // Wait until the server is listening.
      for (let i = 0; i < 100; i++) {
        try {
          await Deno.stat(sock);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      const ok = runWrapper("user@host's password: ", {
        RWS_ASKPASS_HANDLE: sock,
        RWS_ASKPASS_NODE: nodeBin,
        RWS_ASKPASS_MAIN: mainJs,
        RWS_ASKPASS_TOKEN: 'testtoken',
      });
      const okOut = await ok;
      assertEquals(okOut.success, true);
      assertEquals(new TextDecoder().decode(okOut.stdout), 's3cret\n');
      await srv.status;

      // Failure path: bridge answers 500 → wrapper must exit non-zero with
      // no stdout (ssh then fails the auth cleanly). Remove the stale socket
      // file first so the wait loop can't match the previous server.
      await Deno.remove(sock);
      const srv2 = new Deno.Command(nodeBin, {
        args: [serverJs, sock, 'nope', '500', 'testtoken'],
        env: baseEnv,
        stdout: 'null',
        stderr: 'null',
      }).spawn();
      for (let i = 0; i < 100; i++) {
        try {
          await Deno.stat(sock);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      const bad = runWrapper("user@host's password: ", {
        RWS_ASKPASS_HANDLE: sock,
        RWS_ASKPASS_NODE: nodeBin,
        RWS_ASKPASS_MAIN: mainJs,
        RWS_ASKPASS_TOKEN: 'testtoken',
      });
      const badOut = await bad;
      assertEquals(badOut.success, false);
      assertEquals(new TextDecoder().decode(badOut.stdout), '');
      await srv2.status;

      // Unauthenticated path: no token in the wrapper env → bridge 403 →
      // wrapper fails with empty stdout.
      await Deno.remove(sock);
      const srv3 = new Deno.Command(nodeBin, {
        args: [serverJs, sock, 'nope', '200', 'testtoken'],
        env: baseEnv,
        stdout: 'null',
        stderr: 'null',
      }).spawn();
      for (let i = 0; i < 100; i++) {
        try {
          await Deno.stat(sock);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      const notok = runWrapper("user@host's password: ", {
        RWS_ASKPASS_HANDLE: sock,
        RWS_ASKPASS_NODE: nodeBin,
        RWS_ASKPASS_MAIN: mainJs,
      });
      const notokOut = await notok;
      assertEquals(notokOut.success, false);
      assertEquals(new TextDecoder().decode(notokOut.stdout), '');
      await srv3.status;
    } finally {
      try {
        await Deno.remove(tmp, { recursive: true });
      } catch {
        // best effort
      }
    }
  },
});