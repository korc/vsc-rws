'use strict';

// Pure WebDAV PROPFIND multistatus parsing. No vscode dependency so this
// module can be unit-tested offline (e.g. `deno test`).

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// Tags may carry a namespace prefix (e.g. <D:href>), so match an optional prefix.
const TAG = '(?:[A-Za-z_][\\w.-]*:)?';

/**
 * Minimal hand-rolled PROPFIND multistatus parser.
 * Returns [{ href, isDirectory, size, mtimeMs }].
 */
function parseMultiStatus(xml) {
  const entries = [];
  const responseRe = new RegExp(`<${TAG}response(?:\\s[^>]*)?>([\\s\\S]*?)</${TAG}response>`, 'g');
  let m;
  while ((m = responseRe.exec(xml)) !== null) {
    const block = m[1];
    const hrefRe = new RegExp(`<${TAG}href(?:\\s[^>]*)?>([\\s\\S]*?)</${TAG}href>`);
    const hrefM = hrefRe.exec(block);
    if (!hrefM) {
      continue;
    }
    let href = decodeXmlEntities(hrefM[1]).trim();
    try {
      href = new URL(href).pathname;
    } catch {
      // href is already a path; keep as-is
    }
    try {
      href = decodeURIComponent(href);
    } catch {
      // leave malformed percent-escapes as-is
    }
    let size;
    const lenRe = new RegExp(`<${TAG}getcontentlength(?:\\s[^>]*)?>(\\d+)</${TAG}getcontentlength>`);
    const lenM = lenRe.exec(block);
    if (lenM) {
      size = Number(lenM[1]);
    }
    let mtimeMs;
    const modRe = new RegExp(`<${TAG}getlastmodified(?:\\s[^>]*)?>([\\s\\S]*?)</${TAG}getlastmodified>`);
    const modM = modRe.exec(block);
    if (modM) {
      const t = Date.parse(decodeXmlEntities(modM[1]).trim());
      if (!Number.isNaN(t)) {
        mtimeMs = t;
      }
    }
    const collectionRe = new RegExp(`<${TAG}collection(?:\\s*\\/>|\\s*>|\\s[\\s\\S]*?/>|\\s[\\s\\S]*?>)`);
    entries.push({
      href,
      isDirectory: collectionRe.test(block),
      size,
      mtimeMs,
    });
  }
  return entries;
}

module.exports = { decodeXmlEntities, parseMultiStatus };