'use strict';

// rws askpass client. Executed by the generated wrapper via the VS Code
// binary with ELECTRON_RUN_AS_NODE=1. Plain node — no vscode dependency.
//
// Contract with ssh: the wrapper is invoked as `$SSH_ASKPASS "<prompt>"`;
// the answer must reach ssh on stdout (the wrapper handles that handoff via
// the RWS_ASKPASS_PIPE temp file). Exit 0 on success, non-zero on any
// failure — ssh then fails the authentication cleanly.

const fs = require('fs');
const http = require('http');

const handle = process.env.RWS_ASKPASS_HANDLE;
const pipe = process.env.RWS_ASKPASS_PIPE;
if (!handle || !pipe) {
  console.error('rws askpass: RWS_ASKPASS_HANDLE / RWS_ASKPASS_PIPE not set');
  process.exit(1);
}

const prompt = process.argv.slice(2).join(' ');
const token = process.env.RWS_ASKPASS_TOKEN || '';
const req = http.request(
  {
    socketPath: handle,
    path: '/askpass',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-rws-askpass-token': token,
    },
  },
  (res) => {
    if (res.statusCode !== 200) {
      console.error(`rws askpass: bridge returned status ${res.statusCode}`);
      res.resume();
      process.exit(1);
    }
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      try {
        const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        fs.writeFileSync(pipe, `${String(answer)}\n`);
        process.exit(0);
      } catch {
        console.error('rws askpass: malformed bridge response');
        process.exit(1);
      }
    });
  }
);
req.on('error', (e) => {
  console.error(`rws askpass: ${e.message}`);
  process.exit(1);
});
// Bound the wait: if the bridge dies silently (e.g. a window reload while a
// prompt is pending), exit instead of hanging ssh's auth forever.
req.setTimeout(15 * 60 * 1000, () => {
  req.destroy(new Error('bridge timeout'));
});
req.write(JSON.stringify({ prompt }));
req.end();