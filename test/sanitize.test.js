// Unit tests for the URI/userinfo redaction helper.
// Run with: deno test --no-check --allow-read test/
import { assertEquals } from '@std/assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { redactUserinfo, DANGEROUS_HEADER_KEYS } = require('../src/sanitize.js');

Deno.test('redactUserinfo: strips credentials', () => {
  assertEquals(
    redactUserinfo('http://alice:secret@files.example.com/dav'),
    'http://***@files.example.com/dav'
  );
  assertEquals(redactUserinfo('https://user:pw@host:8443/dav/'), 'https://***@host:8443/dav/');
});

Deno.test('redactUserinfo: leaves userinfo-less URIs alone', () => {
  assertEquals(redactUserinfo('http://127.0.0.1:18080/dav'), 'http://127.0.0.1:18080/dav');
  assertEquals(redactUserinfo('sftp://user@host/path'), 'sftp://user@host/path');
  // '@' inside the path must not trigger redaction
  assertEquals(redactUserinfo('http://host/dav/a@b.txt'), 'http://host/dav/a@b.txt');
});

Deno.test('redactUserinfo: non-strings are stringified', () => {
  assertEquals(redactUserinfo(undefined), 'undefined');
});

Deno.test('DANGEROUS_HEADER_KEYS covers prototype pollution vectors', () => {
  assertEquals([...DANGEROUS_HEADER_KEYS], ['__proto__', 'constructor', 'prototype']);
});