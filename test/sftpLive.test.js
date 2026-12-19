// Live SFTP transport test against the local test sshd (port 2222).
// Gated: set RWS_SFTP_LIVE=1 to run.
//   RWS_SFTP_LIVE=1 deno test --no-check --allow-run --allow-read test/sftpLive.test.js
import { assertEquals } from '@std/assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SftpSession } = require('../src/sftpTransport.js');

let LIVE = null;
try {
  LIVE = Deno.env.get('RWS_SFTP_LIVE');
} catch {
  // no --allow-env: live test stays ignored
}
const ROOT = Deno.cwd();

Deno.test({
  name: 'live: persistent sftp session over ssh -s',
  ignore: !LIVE,
  fn: async () => {
    const s = new SftpSession({
      sshPath: 'ssh',
      host: '127.0.0.1',
      port: 2222,
      portExplicit: true,
      user: 'user',
      extraArgs: [
        '-i', `${ROOT}/test-sshd/id_ed25519`,
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
      ],
      batchMode: true,
    });
    try {
      const base = `${ROOT}/test-dav`;
      const entries = await s.readDirectory(base);
      const names = entries.map((e) => e.filename).sort();
      assertEquals(names.includes('a.txt'), true);
      assertEquals(names.includes('sub'), true);

      const content = await s.readFile(`${base}/sub/b.txt`);
      assertEquals(content.toString(), 'nested file\n');

      // Mutations over the SAME persistent session.
      const tmp = `${base}/livetest.txt`;
      await s.writeFile(tmp, Buffer.from('live roundtrip'));
      assertEquals((await s.readFile(tmp)).toString(), 'live roundtrip');
      const moved = `${base}/livetest2.txt`;
      await s.rename(tmp, moved);
      assertEquals((await s.readFile(moved)).toString(), 'live roundtrip');
      await s.remove(moved);
      let gone = true;
      try {
        await s.readFile(moved);
        gone = false;
      } catch {
        // expected
      }
      assertEquals(gone, true);
    } finally {
      s.close();
    }
  },
});