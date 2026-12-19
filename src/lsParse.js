'use strict';

// Pure sftp `ls -l` line parsing. No vscode dependency so this module can
// be unit-tested offline (e.g. `deno test`).

const MONTHS = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

/** Parse one `ls -l` line; returns null for "total N" lines etc.
 *  Note: some OpenSSH sftp servers send "?" in the link-count column.
 */
function parseLsLine(line) {
  const m = /^([dlscpp-])([rwxst-]{9})\s+\S+\s+\S+\s+\S+\s+(\d+)\s+([A-Za-z]{3})\s+(\d{1,2})\s+(?:([\d]{1,2}:[\d]{2})|([\d]{4}))\s+(.+)$/.exec(line);
  if (!m) {
    return null;
  }
  const now = new Date();
  let mtimeMs;
  if (m[6]) {
    // "Mon dd HH:MM" — recent file, assume current year
    const [h, min] = m[6].split(':').map(Number);
    mtimeMs = new Date(now.getFullYear(), MONTHS[m[4]], Number(m[5]), h, min).getTime();
  } else {
    // "Mon dd  YYYY" — older file
    mtimeMs = new Date(Number(m[7]), MONTHS[m[4]], Number(m[5])).getTime();
  }
  return {
    name: m[8],
    isDirectory: m[1] === 'd',
    size: Number(m[3]),
    mtimeMs,
  };
}

module.exports = { parseLsLine };