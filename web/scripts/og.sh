#!/bin/sh
# Renders public/og.png (1200x630) from scripts/og.html with local headless Chrome.
set -e
cd "$(dirname "$0")/.."
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1200,630 --allow-file-access-from-files \
  --screenshot="$PWD/public/og.png" "file://$PWD/scripts/og.html"
