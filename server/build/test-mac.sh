#!/bin/bash
# Build the macOS servers from a commit and check that they start and serve their pages, like the
# macOS tests in .github/workflows/release.yml. Run by .githooks/pre-push, or by hand on a Mac:
#
#   server/build/test-mac.sh [COMMIT] [VERSION]      (default: HEAD)
#
# Uses this Mac's Node and codesign, while releases are built on Linux with their own Node and
# rcodesign: this finds macOS problems in our code, not in those.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
commit=${1:-HEAD}
version=${2:-0.0.0-test}
tmp=$(mktemp -d)
pids=()
cleanup() {
  # Pid files, as macOS's bash 3.2 runs no EXIT trap in a background function that could do it there.
  for p in ${pids[@]+"${pids[@]}"} $(cat "$tmp"/*/pid 2>/dev/null); do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

[ -d "$repo/server/node_modules" ] || { echo "Run npm ci in server/ first" >&2; exit 1; }
echo "Building the macOS servers of $(git -C "$repo" rev-parse --short "$commit^{commit}")..."
git -C "$repo" archive "$commit" server | tar -x -C "$tmp"
ln -s "$repo/server/node_modules" "$tmp/server/node_modules"
mkdir -p "$repo/server/dist/.node-cache" "$tmp/server/dist"
ln -s "$repo/server/dist/.node-cache" "$tmp/server/dist/.node-cache" # downloaded Node, kept between runs
(cd "$tmp/server" && VERSION="$version" node build/build.mjs macos-arm64 macos-x64) > "$tmp/build.log" 2>&1 \
  || { cat "$tmp/build.log" >&2; exit 1; }

check() { # arch port
  local bin="$tmp/server/dist/wtflicks-macos-$1" url="http://127.0.0.1:$2" dir="$tmp/$1" pid
  mkdir -p "$dir"
  if curl -s -o /dev/null "$url/"; then echo "macOS $1: port $2 is already in use" >&2; exit 1; fi
  # A home folder of its own, so it can't find this Mac's SABnzbd or real settings.
  HOME="$dir" WTFLICKS_DATA="$dir/data" PORT="$2" HOST=127.0.0.1 DISCOVERY=off GEOIP=off "$bin" > "$dir/log" 2>&1 &
  pid=$!
  echo "$pid" > "$dir/pid"
  # Rosetta translates the Intel one on its first start, which can take 20 seconds.
  for _ in $(seq 1 120); do
    curl -sf -o "$dir/state" "$url/admin/api/state" && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  # Our own server answered, not something else on that port.
  if kill -0 "$pid" 2>/dev/null \
    && grep -qF "\"version\":\"$version\"" "$dir/state" \
    && curl -sf -o "$dir/setup.html" "$url/" && grep -q '<title>WTFlicks setup</title>' "$dir/setup.html" \
    && curl -sf -o "$dir/watch.html" "$url/watch" && grep -q '<title>WTFlicks</title>' "$dir/watch.html" \
    && curl -sf -o /dev/null "$url/watch/hls.min.js" \
    && [ "$(curl -s -o /dev/null -w '%{http_code}' "$url/api/status")" = 401 ] \
    && [ -f "$dir/data/config.json" ]
  then echo "macOS $1: ok"
  else echo "macOS $1: FAILED" >&2; tail -20 "$dir/log" >&2; exit 1
  fi
}
check arm64 32521 & pids+=($!)
check x64 32522 & pids+=($!)
failed=0
for p in "${pids[@]}"; do wait "$p" || failed=1; done
exit $failed
