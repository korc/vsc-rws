// Unit tests for the uriOptions headers normalizer.
// Run with: deno test --no-check --allow-read test/
import { assertEquals } from '@std/assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { headersFromOption } = require('../src/headers.js');

Deno.test('headersFromOption: map form', () => {
  assertEquals(
    headersFromOption({ 'X-App-Header': 'My app header', 'X-Tenant': 'acme' }),
    { 'X-App-Header': 'My app header', 'X-Tenant': 'acme' }
  );
});

Deno.test('headersFromOption: list of "Name: value" strings', () => {
  assertEquals(
    headersFromOption(['X-App-Hdr: My app header', 'X-Tenant: acme']),
    { 'X-App-Hdr': 'My app header', 'X-Tenant': 'acme' }
  );
});

Deno.test('headersFromOption: list of {name, value} objects', () => {
  assertEquals(
    headersFromOption([
      { name: 'X-App-Hdr', value: 'My app header' },
      { name: 'X-Tenant', value: 'acme' },
    ]),
    { 'X-App-Hdr': 'My app header', 'X-Tenant': 'acme' }
  );
});

Deno.test('headersFromOption: values keep colons, names/values trimmed', () => {
  assertEquals(headersFromOption(['X-Date: Sat, 19 Dec 2026 10:00:00 GMT']), {
    'X-Date': 'Sat, 19 Dec 2026 10:00:00 GMT',
  });
  assertEquals(headersFromOption(['  X-Pad  :   v  ']), { 'X-Pad': 'v' });
});

Deno.test('headersFromOption: malformed entries skipped', () => {
  assertEquals(headersFromOption(['no-colon', '', { nope: 1 }, null, 42]), {});
  assertEquals(headersFromOption([{ name: 'X-Ok' }]), { 'X-Ok': '' });
});

Deno.test('headersFromOption: non-objects yield empty', () => {
  assertEquals(headersFromOption(undefined), {});
  assertEquals(headersFromOption(null), {});
  assertEquals(headersFromOption('X-Only: string'), {});
  assertEquals(headersFromOption(7), {});
});

Deno.test('headersFromOption: map values stringified', () => {
  assertEquals(headersFromOption({ 'X-Num': 42 }), { 'X-Num': '42' });
});

Deno.test('headersFromOption: prototype-pollution keys skipped', () => {
  assertEquals(
    headersFromOption({ __proto__: 'x', constructor: 'y', prototype: 'z', 'X-Ok': '1' }),
    { 'X-Ok': '1' }
  );
  assertEquals(headersFromOption([{ name: '__proto__', value: 'x' }, { name: 'X-Ok', value: '1' }]), {
    'X-Ok': '1',
  });
  assertEquals(headersFromOption(['__proto__: x', 'X-Ok: 1']), { 'X-Ok': '1' });
});