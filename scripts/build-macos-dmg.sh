#!/usr/bin/env bash
set -euo pipefail

app_path="$1"
image_path="$2"
if [[ ! -d "$app_path" || ! "$app_path" = *.app || ! "$image_path" = *.dmg ]]; then
  echo "Usage: build-macos-dmg.sh SIGNED_APP OUTPUT.dmg" >&2
  exit 1
fi

image_dir="$(dirname "$image_path")"
mkdir -p "$image_dir"
workspace="$(mktemp -d "$image_dir/.firelink-dmg.XXXXXX")"
trap 'rm -rf "$workspace"' EXIT
mkdir "$workspace/content"

# Copy the complete signed app, including bundle metadata. Populate the drag
# target before image creation so headless builds need no writable mount or
# Finder/SetFile operations.
/usr/bin/ditto "$app_path" "$workspace/content/$(basename "$app_path")"
ln -s /Applications "$workspace/content/Applications"
/usr/bin/hdiutil create -srcfolder "$workspace/content" -volname Firelink \
  -fs HFS+ -format UDZO -imagekey zlib-level=9 "$workspace/Firelink.dmg"
mv "$workspace/Firelink.dmg" "$image_path"
