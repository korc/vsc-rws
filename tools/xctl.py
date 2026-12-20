#!/usr/bin/env python3
"""Minimal X input helper for driving VS Code on the Xephyr display.

Usage:
  xctl.py click X Y [--display :10]
  xctl.py key KEYNAME [--display :10]     e.g. Return, Escape, Tab, ctrl+a
  xctl.py type TEXT [--display :10]
  xctl.py move X Y
"""
import argparse
import sys
import time

from Xlib import display as xdisplay
from Xlib.ext import xtest
from Xlib import X
import importlib

# Keysyms are split across Xlib.keysymdef submodules; merge them.
ks = {}
for _mod in ('latin1', 'miscellany', 'special', 'technical',
             'publishing', 'xkb', 'xf86', 'apl', 'arabic', 'cyrillic',
             'greek', 'hebrew', 'katakana', 'korean', 'latin2', 'latin3',
             'latin4', 'thai', 'xk3270'):
    _m = importlib.import_module(f'Xlib.keysymdef.{_mod}')
    for _name in dir(_m):
        if _name.startswith('XK_'):
            ks[_name] = getattr(_m, _name)

# char -> (keysym, needs_shift)
CHAR_MAP = {}
for i in range(26):
    c = chr(ord('a') + i)
    CHAR_MAP[c] = (ks[f'XK_{c}'], False)
    CHAR_MAP[c.upper()] = (ks[f'XK_{c}'], True)
for i in range(10):
    CHAR_MAP[str(i)] = (ks[f'XK_{i}'], False)
CHAR_MAP.update({
    ' ': (ks['XK_space'], False),
    '/': (ks['XK_slash'], False),
    '.': (ks['XK_period'], False),
    # ':' is shift+';' on a US layout — sending the ':' keysym's raw
    # keycode without shift yields ';'.
    ':': (ks['XK_semicolon'], True),
    '-': (ks['XK_minus'], False),
    '_': (ks['XK_minus'], True),
    '@': (ks['XK_2'], True),
    '~': (ks['XK_grave'], True),
    '?': (ks['XK_slash'], True),
})

SPECIAL_KEYS = {
    'Return': ks['XK_Return'], 'Enter': ks['XK_Return'], 'Escape': ks['XK_Escape'],
    'Tab': ks['XK_Tab'], 'BackSpace': ks['XK_BackSpace'], 'Delete': ks['XK_Delete'],
    'Up': ks['XK_Up'], 'Down': ks['XK_Down'], 'Left': ks['XK_Left'], 'Right': ks['XK_Right'],
}


def connect(display_name):
    d = xdisplay.Display(display_name)
    d.sync()
    return d


def warp_and_click(d, x, y, button=1, clicks=1):
    root = d.screen().root
    root.warp_pointer(x, y)
    d.sync()
    time.sleep(0.1)
    for _ in range(clicks):
        xtest.fake_input(d, X.ButtonPress, button)
        d.sync()
        time.sleep(0.05)
        xtest.fake_input(d, X.ButtonRelease, button)
        d.sync()
        time.sleep(0.05)


def send_key(d, keysym, shift=False, ctrl=False, alt=False):
    keycode = d.keysym_to_keycode(keysym)
    if not keycode:
        print(f'warn: no keycode for keysym {keysym:#x}', file=sys.stderr)
        return
    kc_l = d.keysym_to_keycode(ks['XK_Control_L'])
    kc_s = d.keysym_to_keycode(ks['XK_Shift_L'])
    kc_a = d.keysym_to_keycode(ks['XK_Alt_L'])
    # press modifiers
    if ctrl and kc_l:
        xtest.fake_input(d, X.KeyPress, kc_l)
        d.sync()
    if alt and kc_a:
        xtest.fake_input(d, X.KeyPress, kc_a)
        d.sync()
    if shift and kc_s:
        xtest.fake_input(d, X.KeyPress, kc_s)
        d.sync()
    xtest.fake_input(d, X.KeyPress, keycode)
    d.sync()
    time.sleep(0.03)
    xtest.fake_input(d, X.KeyRelease, keycode)
    d.sync()
    if shift and kc_s:
        xtest.fake_input(d, X.KeyRelease, kc_s)
        d.sync()
    if alt and kc_a:
        xtest.fake_input(d, X.KeyRelease, kc_a)
        d.sync()
    if ctrl and kc_l:
        xtest.fake_input(d, X.KeyRelease, kc_l)
        d.sync()


def type_text(d, text):
    for ch in text:
        if ch not in CHAR_MAP:
            print(f'warn: unmapped char {ch!r}', file=sys.stderr)
            continue
        keysym, shift = CHAR_MAP[ch]
        send_key(d, keysym, shift=shift)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('action', choices=['click', 'key', 'type', 'move'])
    ap.add_argument('args', nargs='*')
    ap.add_argument('--display', default=':10')
    ap.add_argument('--clicks', type=int, default=1)
    ap.add_argument('--button', type=int, default=1, help='X button: 1 left, 3 right')
    args = ap.parse_args()
    d = connect(args.display)

    if args.action == 'move':
        x, y = map(int, args.args)
        d.screen().root.warp_pointer(x, y)
        d.sync()
    elif args.action == 'click':
        x, y = map(int, args.args[:2])
        warp_and_click(d, x, y, button=args.button, clicks=args.clicks)
    elif args.action == 'type':
        type_text(d, ' '.join(args.args))
    elif args.action == 'key':
        combo = args.args[0]
        parts = combo.split('+')
        if len(parts) == 1:
            k = parts[0]
            if k in CHAR_MAP:
                keysym, shift = CHAR_MAP[k]
                send_key(d, keysym, shift=shift)
            else:
                send_key(d, SPECIAL_KEYS[k])
        else:
            last = parts[-1]
            if last in SPECIAL_KEYS:
                keysym = SPECIAL_KEYS[last]
            else:
                keysym = ks[f'XK_{last}']
            send_key(d, keysym, ctrl='ctrl' in parts, shift='shift' in parts,
                     alt='alt' in parts)


if __name__ == '__main__':
    main()