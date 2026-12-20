#!/bin/sh
# Package the rws extension into a .vsix.
#
# This machine has no node/npm. vsce shells out to `npm -v` and
# `npm list --production --parseable ...`, so tools/shim/npm stands in
# for it on PATH (see tools/shim/npm for details).
#
# Requires: deno (fetches @vscode/vsce from npm on first run).
set -eu
cd "$(dirname "$0")/.."

echo "== unit tests"
deno test --no-check --allow-read --allow-write --allow-run --allow-env test/

echo "== packaging with @vscode/vsce"
PATH="$PWD/tools/shim:$PATH" \
  deno run -A npm:@vscode/vsce package --allow-missing-repository

echo "== result"
ls -la rws-*.vsix