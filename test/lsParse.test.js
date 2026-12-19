// Unit tests for the sftp `ls -l` line parser.
// Run with: deno test test/
import { assertEquals } from '@std/assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseLsLine } = require('../src/lsParse.js');

Deno.test('parseLsLine: recent file (HH:MM timestamp)', () => {
  const line = '-rw-r--r--   1 user group       1234 Jan  5 12:34 notes.txt';
  const r = parseLsLine(line);
  assertEquals(r.name, 'notes.txt');
  assertEquals(r.isDirectory, false);
  assertEquals(r.size, 1234);
  const d = new Date(r.mtimeMs);
  assertEquals(d.getMonth(), 0); // Jan
  assertEquals(d.getDate(), 5);
  assertEquals(d.getHours(), 12);
  assertEquals(d.getMinutes(), 34);
  assertEquals(d.getFullYear(), new Date().getFullYear());
});

Deno.test('parseLsLine: older file (year timestamp)', () => {
  const line = '-rw-------   1 user group          0 Dec 31  2023 secret.key';
  const r = parseLsLine(line);
  assertEquals(r.name, 'secret.key');
  assertEquals(r.isDirectory, false);
  assertEquals(r.size, 0);
  const d = new Date(r.mtimeMs);
  assertEquals(d.getFullYear(), 2023);
  assertEquals(d.getMonth(), 11); // Dec
  assertEquals(d.getDate(), 31);
});

Deno.test('parseLsLine: directory', () => {
  const line = 'drwxr-xr-x   2 user group       4096 Mar  8 09:00 sub dir';
  const r = parseLsLine(line);
  assertEquals(r.isDirectory, true);
  assertEquals(r.name, 'sub dir'); // trailing text is the full name
});

Deno.test('parseLsLine: name with spaces preserved', () => {
  const line = '-rw-r--r--   1 u g             10 Jun  1 00:00 a file with many words.txt';
  const r = parseLsLine(line);
  assertEquals(r.name, 'a file with many words.txt');
  assertEquals(r.size, 10);
});

Deno.test('parseLsLine: unicode name', () => {
  const line = '-rw-r--r--   1 u g              5 Jan  2 03:04 ünïcode.txt';
  const r = parseLsLine(line);
  assertEquals(r.name, 'ünïcode.txt');
});

Deno.test('parseLsLine: "total N" lines and garbage return null', () => {
  assertEquals(parseLsLine('total 8'), null);
  assertEquals(parseLsLine(''), null);
  assertEquals(parseLsLine('sftp> some banner'), null);
});

Deno.test('parseLsLine: OpenSSH 10 "?" link count column', () => {
  // Real output of OpenSSH_10.0p2 sftp ls -l:
  // -rw-rw-r--    ? user     user           20 Dec 19 15:29 file.txt
  const r = parseLsLine(
    '-rw-rw-r--    ? user     user           20 Dec 19 15:29 /abs/path/file.txt'
  );
  assertEquals(r.isDirectory, false);
  assertEquals(r.size, 20);
  assertEquals(r.name, '/abs/path/file.txt');
  const d = parseLsLine(
    'drwxrwxr-x    ? user     user         4096 Dec 19 14:08 /abs/path/dir with space'
  );
  assertEquals(d.isDirectory, true);
  assertEquals(d.name, '/abs/path/dir with space');
});

Deno.test('parseLsLine: odd file types (link, socket)', () => {
  const link = parseLsLine('lrwxrwxrwx   1 u g             11 Jan  1 00:00 link -> target');
  assertEquals(link.isDirectory, false);
  assertEquals(link.name, 'link -> target');
  const sock = parseLsLine('srwxrwxrwx   1 u g              0 Jan  1 00:00 sock');
  assertEquals(sock.isDirectory, false);
});