// Unit tests for the SFTP binary protocol codec.
// Run with: deno test --no-check --allow-read test/
import { assertEquals } from '@std/assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const proto = require('../src/sftpProtocol.js');

function statusPacket(id, code, message = '') {
  return proto.packet(proto.RE.STATUS, Buffer.concat([
    proto.u32(id), proto.u32(code), proto.str(message), proto.str(''),
  ]));
}

Deno.test('PacketParser reassembles split chunks', () => {
  const pkt = statusPacket(7, 0);
  const seen = [];
  const parser = new proto.PacketParser((b) => seen.push(b));
  parser.feed(pkt.subarray(0, 3));
  parser.feed(pkt.subarray(3, 6));
  assertEquals(seen.length, 0);
  parser.feed(pkt.subarray(6));
  assertEquals(seen.length, 1);
  const r = proto.makeReader(seen[0].subarray(1));
  assertEquals(r.u32(), 7);
  assertEquals(r.u32(), 0);
});

Deno.test('PacketParser splits two packets in one chunk', () => {
  const both = Buffer.concat([statusPacket(1, 0), statusPacket(2, 1, 'eof')]);
  const seen = [];
  new proto.PacketParser((b) => seen.push(b)).feed(both);
  assertEquals(seen.length, 2);
});

Deno.test('PacketParser rejects absurd lengths', () => {
  const bad = Buffer.concat([proto.u32(0xffffffff), Buffer.from([1])]);
  let threw = false;
  try {
    new proto.PacketParser(() => {}).feed(bad);
  } catch {
    threw = true;
  }
  assertEquals(threw, true);
});

Deno.test('v3 attrs: size/uidgid/perm + bare u32 times', () => {
  const flags =
    proto.AFLAG_V3.SIZE | proto.AFLAG_V3.UIDGID | proto.AFLAG_V3.PERM | proto.AFLAG_V3.ACMODTIME;
  const payload = Buffer.concat([
    proto.u32(flags),
    proto.u64(1234),
    proto.u32(1000), proto.u32(1000),
    proto.u32(0o100644),
    // OpenSSH sends bare uint32 seconds for atime and mtime.
    proto.u32(1700000000), proto.u32(1700000001),
  ]);
  const a = proto.parseAttrs(proto.makeReader(payload), 3);
  assertEquals(a.size, 1234);
  assertEquals(a.uid, 1000);
  assertEquals(a.gid, 1000);
  assertEquals(a.perm, 0o100644);
  assertEquals(a.atime, 1700000000 * 1000);
  assertEquals(a.mtime, 1700000001 * 1000);
});

Deno.test('v6 attrs: subsecond times + owngroup', () => {
  const flags = proto.AFLAG_V6.SIZE | proto.AFLAG_V6.PERM |
    proto.AFLAG_V6.MODIFYTIME | proto.AFLAG_V6.OWNERGROUP | proto.AFLAG_V6.SUBSECOND_TIMES;
  const payload = Buffer.concat([
    proto.u32(flags),
    proto.u64(42),
    proto.u32(0o040755),
    proto.u32(1700000002), proto.u32(500000000),
    proto.u32(2000), proto.u32(2000),
  ]);
  const a = proto.parseAttrs(proto.makeReader(payload), 6);
  assertEquals(a.size, 42);
  assertEquals(a.perm, 0o040755);
  assertEquals(a.mtime, 1700000002 * 1000 + 500);
  assertEquals(a.uid, 2000);
  assertEquals(a.gid, 2000);
});

Deno.test('isDirectory from permission bits', () => {
  assertEquals(proto.isDirectory({ perm: 0o040755 }), true);
  assertEquals(proto.isDirectory({ perm: 0o100644 }), false);
  assertEquals(proto.isDirectory({}), false);
});

Deno.test('parseName yields entries with attrs', () => {
  const payload = Buffer.concat([
    proto.u32(2),
    proto.str('a.txt'), proto.str('-rw-r--r-- 1 u g 13 Jan  1 00:00 a.txt'), proto.u32(0),
    proto.str('sub'), proto.str('drwxr-xr-x 2 u g 1 Jan  1 00:00 sub'),
    proto.u32(proto.AFLAG_V3.PERM), proto.u32(0o040755),
  ]);
  const { entries } = proto.parseName(proto.makeReader(payload), 3);
  assertEquals(entries.length, 2);
  assertEquals(entries[0].filename, 'a.txt');
  assertEquals(entries[1].filename, 'sub');
  assertEquals(proto.isDirectory(entries[1].attrs), true);
});

Deno.test('parseStatus reads code and message', () => {
  const pkt = statusPacket(9, proto.ST.NO_SUCH_FILE, 'no such file');
  const r = proto.makeReader(pkt.subarray(5));
  assertEquals(r.u32(), 9);
  const st = proto.parseStatus(r);
  assertEquals(st.code, proto.ST.NO_SUCH_FILE);
  assertEquals(st.message, 'no such file');
});

Deno.test('request builders carry id and path', () => {
  const pkt = proto.requestStat(7, '/x y');
  const r = proto.makeReader(pkt.subarray(5));
  assertEquals(r.u32(), 7);
  assertEquals(r.str(), '/x y');
});

Deno.test('requestOpen carries flags', () => {
  const flags = proto.PFLAG.CREAT | proto.PFLAG.TRUNC | proto.PFLAG.WRITE;
  const pkt = proto.requestOpen(3, '/p', flags);
  const r = proto.makeReader(pkt.subarray(5));
  assertEquals(r.u32(), 3);
  assertEquals(r.str(), '/p');
  assertEquals(r.u32(), flags);
});