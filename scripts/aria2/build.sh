#!/usr/bin/env bash
set -euo pipefail
# Build from a verified source tree and its reviewed patch in a scratch directory.
source_root="$1"
patch_file="$2"
run_tests="${3:-}"
test_patch="${4:-}"
if [[ $# -gt 4 || ( $# -ge 3 && "$run_tests" != "--check" ) ]]; then
  echo "Usage: build.sh SOURCE_ROOT PATCH [--check [TEST_PATCH]]" >&2
  exit 1
fi
host_os="$(uname -s)"
script_dir="$(cd "$(dirname "$0")" && pwd)"
if command -v cygpath >/dev/null 2>&1; then
  if [[ "${MSYSTEM:-}" != "UCRT64" ]]; then
    echo "Windows Aria2 builds require the MSYS2 UCRT64 environment (MSYSTEM=UCRT64)." >&2
    exit 1
  fi
  source_root="$(cygpath -u "$source_root")"
  patch_file="$(cygpath -u "$patch_file")"
  if [[ -n "$test_patch" ]]; then
    test_patch="$(cygpath -u "$test_patch")"
  fi
  mingw_prefix=/ucrt64
  export PATH="$mingw_prefix/bin:/usr/bin:$PATH"
  export ACLOCAL_PATH="$mingw_prefix/share/aclocal:/usr/share/aclocal${ACLOCAL_PATH:+:$ACLOCAL_PATH}"
  export PKG_CONFIG_PATH="$mingw_prefix/lib/pkgconfig"
fi

if [[ "$host_os" == Darwin ]]; then
  brew_prefix="$(brew --prefix)"
  deps_prefix="${FIRELINK_MACOS_DEPS_PREFIX:-$brew_prefix}"
  export MACOSX_DEPLOYMENT_TARGET="$(/usr/bin/plutil -extract bundle.macOS.minimumSystemVersion raw \
    "$script_dir/../../src-tauri/tauri.macos.conf.json")"
  export PATH="$brew_prefix/opt/gettext/bin:$PATH"
  export ACLOCAL_PATH="$brew_prefix/opt/gettext/share/aclocal${ACLOCAL_PATH:+:$ACLOCAL_PATH}"
  export PKG_CONFIG_PATH="$deps_prefix/lib/pkgconfig:$deps_prefix/opt/c-ares/lib/pkgconfig:$deps_prefix/opt/libssh2/lib/pkgconfig:$brew_prefix/opt/cppunit/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
fi

copy_mingw_runtime_dependencies() {
  local binary="$1"
  local runtime_dir="$2"
  local dependency
  local source
  local destination
  local dependencies
  dependencies="$(objdump -p "$binary" | awk '/DLL Name:/{print $3}')"

  while IFS= read -r dependency; do
    [[ -z "$dependency" ]] && continue
    source="$mingw_prefix/bin/$dependency"
    if [[ ! -f "$source" ]]; then
      continue
    fi
    destination="$runtime_dir/$dependency"
    if [[ -e "$destination" ]]; then
      continue
    fi
    cp "$source" "$destination"
    copy_mingw_runtime_dependencies "$destination" "$runtime_dir"
  done <<< "$dependencies"
}

copy_darwin_runtime_dependencies() {
  local binary="$1" runtime_dir="$2" install_prefix="$3"
  local dependency name destination
  local dependencies
  dependencies="$(otool -L "$binary" | awk 'NR > 1 { sub(/^[[:space:]]+/, ""); sub(/ \(compatibility version.*/, ""); print }')"
  while IFS= read -r dependency; do
    case "$dependency" in
      ''|/usr/lib/*|/System/Library/*|@loader_path/*) continue ;;
      "$deps_prefix"/*) ;;
      *)
        echo "Unexpected macOS Aria2 library: $dependency" >&2
        return 1
        ;;
    esac
    name="${dependency##*/}"
    destination="$runtime_dir/$name"
    if [[ "$name" == libcrypto.*.dylib ]]; then
      darwin_openssl_modules="${dependency%/*}/ossl-modules"
    fi
    if [[ "$binary" == "$destination" ]]; then
      continue
    fi
    if [[ ! -f "$destination" ]]; then
      cp -L "$dependency" "$destination"
      chmod u+w "$destination"
      install_name_tool -id "@loader_path/$name" "$destination"
      copy_darwin_runtime_dependencies "$destination" "$runtime_dir" "@loader_path"
    fi
    install_name_tool -change "$dependency" "$install_prefix/$name" "$binary"
  done <<< "$dependencies"
}

cd "$source_root"
patch --batch --forward -p1 < "$patch_file"
if [[ -n "$test_patch" ]]; then
  patch --batch --forward --fuzz=0 -p1 < "$test_patch"
fi
autoreconf -fi
mkdir firelink-build
cd firelink-build
configure_args=(
  --enable-static --disable-shared --disable-nls
  --without-gnutls --without-libxml2 --with-libexpat
  --without-libgmp --without-libnettle --without-libgcrypt
  --with-libssh2 --with-libcares
)
if [[ "$host_os" == Darwin ]]; then
  export LDFLAGS="-Wl,-headerpad_max_install_names ${LDFLAGS:-}"
  configure_args+=(--without-openssl --with-appletls)
elif [[ "$host_os" == Linux ]]; then
  # Aria2 asks libtool for -all-static. -static alone only selects its own
  # static libraries and can still produce an executable with a loader.
  configure_args+=(ARIA2_STATIC=yes --with-openssl)
else
  export LDFLAGS="-static ${LDFLAGS:-}"
  export PKG_CONFIG="pkg-config --static"
  configure_args+=(--with-openssl)
fi
if [[ "$run_tests" == "--check" ]]; then
  pkg-config --exists 'cppunit >= 1.10.2'
elif [[ "$host_os" != Darwin ]]; then
  # Autoconf defaults to -g -O2. The release payload needs the optimized
  # executable, while the comparison build keeps symbols for diagnostics.
  export CFLAGS="${CFLAGS:--O2} -g0"
  export CXXFLAGS="${CXXFLAGS:--O2} -g0"
fi
printf '%s\n' "${configure_args[@]}" > firelink-configure-args.txt
../configure "${configure_args[@]}"
if command -v nproc >/dev/null 2>&1; then
  JOBS="$(nproc 2>/dev/null || echo 4)"
elif [[ -n "${NUMBER_OF_PROCESSORS:-}" ]]; then
  JOBS="$NUMBER_OF_PROCESSORS"
elif command -v sysctl >/dev/null 2>&1; then
  JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
else
  JOBS=4
fi
JOBS="${JOBS//$'\r'/}"
JOBS="${JOBS// /}"
if ! [[ "$JOBS" =~ ^[1-9][0-9]*$ ]]; then
  JOBS=4
fi
make -j"$JOBS"
if [[ "$run_tests" == "--check" ]]; then
  if ! make -j"$JOBS" check; then
    if [[ -f test/test-suite.log ]]; then
      tail -n 80 test/test-suite.log >&2
    fi
    exit 1
  fi
fi

if [[ "$host_os" == Darwin ]]; then
  runtime_dir="$source_root/aria2-libs"
  mkdir "$runtime_dir"
  binary="$source_root/firelink-build/src/aria2c"
  darwin_openssl_modules=""
  copy_darwin_runtime_dependencies "$binary" "$runtime_dir" '@loader_path/aria2-libs'
  if [[ -d "$darwin_openssl_modules" ]]; then
    for module in "$darwin_openssl_modules"/*.dylib; do
      [[ -f "$module" ]] || continue
      destination="$runtime_dir/${module##*/}"
      cp -L "$module" "$destination"
      chmod u+w "$destination"
      install_name_tool -id "@loader_path/${module##*/}" "$destination"
      copy_darwin_runtime_dependencies "$destination" "$runtime_dir" '@loader_path'
    done
  fi
  for library in "$runtime_dir"/*.dylib; do
    codesign --force --sign - "$library"
  done
  codesign --force --sign - "$binary"
elif command -v cygpath >/dev/null 2>&1; then
  command -v objdump >/dev/null 2>&1 || {
    echo "MinGW objdump is required to collect Aria2 runtime dependencies." >&2
    exit 1
  }
  runtime_dir="$source_root/aria2-libs"
  mkdir -p "$runtime_dir"
  copy_mingw_runtime_dependencies "$source_root/firelink-build/src/aria2c.exe" "$runtime_dir"
  if [[ -d "$mingw_prefix/lib/ossl-modules" ]]; then
    find "$mingw_prefix/lib/ossl-modules" -maxdepth 1 -type f -iname '*.dll' -exec cp {} "$runtime_dir/" \;
  fi
fi
