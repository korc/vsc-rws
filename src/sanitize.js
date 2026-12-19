'use strict';

/** Replace userinfo credentials (user:pass@) in a URI string with *** so
 *  passwords never reach logs or error messages. Usernames alone (e.g.
 *  sftp://user@host) are not secret and are kept. Pure — unit-testable. */
function redactUserinfo(s) {
  return String(s).replace(/\/\/[^/@\s]*:[^/@\s]*@/, '//***@');
}

/** Header names that must never be taken from configuration data. */
const DANGEROUS_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

module.exports = { redactUserinfo, DANGEROUS_HEADER_KEYS };