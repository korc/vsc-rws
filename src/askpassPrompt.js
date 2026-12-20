'use strict';

/**
 * Classification of ssh askpass prompt texts. Pure module — no vscode
 * dependency, unit-testable with deno. The bridge uses the kind to pick
 * the right VS Code UI (masked input box vs yes/no quick pick vs plain
 * input box).
 */

// Host-key confirmation prompts contain e.g. "Are you sure you want to
// continue connecting (yes/no/[fingerprint])?" plus a "fingerprint is" line.
const HOSTKEY_RE = /continue connecting|fingerprint/i;
const PASSPHRASE_RE = /passphrase/i;
const PASSWORD_RE = /password/i;
// Smartcard/HW-token prompts such as "Enter PIN for your security key".
// Word-bounded so ordinary words containing "pin" (mapping, shipping) do
// not match.
const PIN_RE = /\bpin\b/i;

/**
 * @param {string} text prompt text as passed by ssh to the askpass program
 * @returns {'passphrase'|'password'|'pin'|'hostkey'|'text'}
 */
function classifyAskpassPrompt(text) {
  const s = String(text ?? '');
  if (HOSTKEY_RE.test(s)) {
    return 'hostkey';
  }
  if (PASSPHRASE_RE.test(s)) {
    return 'passphrase';
  }
  if (PASSWORD_RE.test(s)) {
    return 'password';
  }
  if (PIN_RE.test(s)) {
    return 'pin';
  }
  return 'text';
}

/** First line of the prompt, trimmed and length-capped; used as a dialog label. */
function askpassPromptLabel(text) {
  return String(text ?? '')
    .split('\n')[0]
    .trim()
    .slice(0, 200);
}

module.exports = { classifyAskpassPrompt, askpassPromptLabel };