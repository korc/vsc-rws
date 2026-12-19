'use strict';

const { DANGEROUS_HEADER_KEYS } = require('./sanitize.js');

/**
 * Normalize an `rws.webdav.uriOptions.<uri>.headers` setting value into a
 * plain header object. Accepted shapes:
 *
 *   map:                 { "X-App-Header": "My app header" }
 *   list of strings:     [ "X-App-Hdr: My app header" ]
 *   list of objects:     [ { "name": "X-App-Hdr", "value": "My app header" } ]
 *
 * Malformed entries (strings without a colon, objects without a `name`)
 * are skipped. Pure module — no vscode dependency, unit-testable offline.
 */
function headersFromOption(headers) {
  const out = {};
  if (Array.isArray(headers)) {
    for (const item of headers) {
      if (typeof item === 'string') {
        const ci = item.indexOf(':');
        if (ci > 0) {
          const name = item.slice(0, ci).trim();
          if (!DANGEROUS_HEADER_KEYS.has(name)) {
            out[name] = item.slice(ci + 1).trim();
          }
        }
      } else if (
        item &&
        typeof item === 'object' &&
        typeof item.name === 'string' &&
        !DANGEROUS_HEADER_KEYS.has(item.name)
      ) {
        out[item.name] = item.value === undefined ? '' : String(item.value);
      }
    }
    return out;
  }
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (DANGEROUS_HEADER_KEYS.has(k)) {
        continue;
      }
      out[k] = v === undefined ? '' : String(v);
    }
  }
  return out;
}

module.exports = { headersFromOption };