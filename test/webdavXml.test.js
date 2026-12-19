// Unit tests for the WebDAV PROPFIND multistatus parser.
// Run with: deno test test/
import { assertEquals } from '@std/assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseMultiStatus, decodeXmlEntities } = require('../src/webdavXml.js');

Deno.test('decodeXmlEntities handles all named entities', () => {
  assertEquals(
    decodeXmlEntities('&lt;a&gt; &quot;q&quot; &apos;s&apos; &amp;'),
    '<a> "q" \'s\' &'
  );
});

Deno.test('parseMultiStatus: real onefile-websrv response (namespace-prefixed)', () => {
  const xml = readFileSync(join(import.meta.dirname, 'fixtures', 'propfind-root.xml'), 'utf8');
  const entries = parseMultiStatus(xml);
  const byHref = new Map(entries.map((e) => [e.href, e]));

  // The directory itself
  const root = byHref.get('/dav/');
  assertEquals(root.isDirectory, true);

  // Files
  const a = byHref.get('/dav/a.txt');
  assertEquals(a.isDirectory, false);
  assertEquals(a.size, 13);
  assertEquals(typeof a.mtimeMs, 'number');

  // Subdirectory (href carries trailing slash)
  const sub = byHref.get('/dav/sub/');
  assertEquals(sub.isDirectory, true);

  // Percent-encoded unicode name is decoded
  const uni = byHref.get('/dav/ünïcode/');
  assertEquals(uni.isDirectory, true);

  // Directory with space
  const spaced = byHref.get('/dav/dir with space/');
  assertEquals(spaced.isDirectory, true);

  // Empty directory present
  assertEquals(byHref.has('/dav/empty/'), true);
});

Deno.test('parseMultiStatus: subdirectory listing', () => {
  const xml = readFileSync(join(import.meta.dirname, 'fixtures', 'propfind-sub.xml'), 'utf8');
  const entries = parseMultiStatus(xml);
  const byHref = new Map(entries.map((e) => [e.href, e]));
  const b = byHref.get('/dav/sub/b.txt');
  assertEquals(b.isDirectory, false);
  assertEquals(b.size, 12); // "nested file\n"
});

Deno.test('parseMultiStatus: unprefixed tags also parse', () => {
  const xml = `<?xml version="1.0"?>
<D:multistatus xmlns:D="DAV:">
  <response>
    <href>/x/f.txt</href>
    <propstat><prop>
      <resourcetype/>
      <getcontentlength>42</getcontentlength>
      <getlastmodified>Sat, 19 Dec 2026 14:08:55 GMT</getlastmodified>
    </prop></propstat>
  </response>
</D:multistatus>`;
  const entries = parseMultiStatus(xml);
  assertEquals(entries.length, 1);
  assertEquals(entries[0].href, '/x/f.txt');
  assertEquals(entries[0].size, 42);
  assertEquals(entries[0].isDirectory, false);
  assertEquals(entries[0].mtimeMs, Date.parse('Sat, 19 Dec 2026 14:08:55 GMT'));
});

Deno.test('parseMultiStatus: href as absolute URL, entity-escaped', () => {
  const xml = `<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>http://host/dav/a%20&amp;b.txt</D:href>
    <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
  </D:response>
</D:multistatus>`;
  const entries = parseMultiStatus(xml);
  assertEquals(entries.length, 1);
  assertEquals(entries[0].href, '/dav/a &b.txt');
  assertEquals(entries[0].isDirectory, true);
});

Deno.test('parseMultiStatus: missing/invalid optional props', () => {
  const xml = `<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>/x/</D:href>
    <D:propstat><D:prop>
      <D:resourcetype><D:collection/></D:resourcetype>
      <D:getlastmodified>not a date</D:getlastmodified>
    </D:prop></D:propstat>
  </D:response>
</D:multistatus>`;
  const entries = parseMultiStatus(xml);
  assertEquals(entries.length, 1);
  assertEquals(entries[0].size, undefined);
  assertEquals(entries[0].mtimeMs, undefined);
  assertEquals(entries[0].isDirectory, true);
});

Deno.test('parseMultiStatus: empty input', () => {
  assertEquals(parseMultiStatus(''), []);
});