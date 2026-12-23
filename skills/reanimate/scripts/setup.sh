#!/usr/bin/env bash
# Installs the script dependencies once (bun) and checks that Chromium and ffmpeg are usable.
# Safe to re-run; it is a no-op when everything is already in place.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
if ! command -v bun >/dev/null; then echo "Missing required dependency: bun (https://bun.sh)" >&2; exit 1; fi
if [ ! -f bun.lock ]; then echo "Missing lockfile: $HERE/bun.lock" >&2; exit 1; fi
if [ ! -f node_modules/playwright/package.json ] || [ ! -f node_modules/pixelmatch/package.json ] || [ ! -f node_modules/pngjs/package.json ] || ! node_modules/ffmpeg-static/ffmpeg -hide_banner -version >/dev/null 2>&1; then
  bun install --frozen-lockfile --silent
fi
if ! bun -e 'const {chromium}=await import("playwright"); const b=await chromium.launch(); console.log("chromium " + b.version()); await b.close();' 2>/dev/null; then
  echo "Chromium missing for this Playwright version, installing it..."
  bunx playwright install chromium
  bun -e 'const {chromium}=await import("playwright"); const b=await chromium.launch(); console.log("chromium " + b.version()); await b.close();'
fi
node_modules/ffmpeg-static/ffmpeg -hide_banner -version | head -1
echo "ready: $HERE"
