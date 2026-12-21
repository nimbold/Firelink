#!/usr/bin/env bash
# Invoked under a private Xvfb server. Run the shipping defaults on X11
# and require native Wayland (no silent XWayland fallback) inside Weston.
set -euo pipefail
export XDG_RUNTIME_DIR
XDG_RUNTIME_DIR="$(mktemp -d)"
cleanup() {
  if [[ -n "${compositor:-}" ]]; then
    kill "$compositor" 2>/dev/null || true
    wait "$compositor" || true
  fi
  rm -rf -- "$XDG_RUNTIME_DIR"
}
trap cleanup EXIT
unset WAYLAND_DISPLAY GDK_BACKEND WEBKIT_DISABLE_COMPOSITING_MODE WEBKIT_DISABLE_DMABUF_RENDERER WEBKIT_DMABUF_RENDERER_FORCE_SHM
smoke=(node "$(dirname "$0")/smoke-packaged-app.js" --executable "${1:?missing executable}" --assert-linux-paint)
XDG_SESSION_TYPE=x11 "${smoke[@]}"
weston --backend=x11-backend.so --use-pixman --width=1280 --height=800 \
  --shell=kiosk-shell.so --no-config --idle-time=0 --socket=firelink-test &
compositor=$!
for ((i=0; i<100; i++)); do
  kill -0 "$compositor"
  [[ -S "$XDG_RUNTIME_DIR/firelink-test" ]] && break
  sleep 0.1
done
test -S "$XDG_RUNTIME_DIR/firelink-test"
XDG_SESSION_TYPE=wayland WAYLAND_DISPLAY=firelink-test GDK_BACKEND=wayland "${smoke[@]}"
