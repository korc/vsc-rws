#!/bin/sh
# Serve test-dav/ read/write as WebDAV under /dav/ for manual extension testing.
# Usage: ./serve-test.sh [port]   (default 18080)
set -eu
dir="$(cd "$(dirname "$0")" && pwd)"
port="${1:-18080}"
echo "WebDAV root: http://127.0.0.1:${port}/dav/  (serving ${dir}/test-dav)"
exec onefile-websrv -listen "127.0.0.1:${port}" -map "/dav/=webdav:${dir}/test-dav"