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

resolve_file_path() {
  local target="$1"
  local dir base
  dir="$(cd "$(dirname "$target")" && pwd)"
  base="$(basename "$target")"
  printf '%s/%s\n' "$dir" "$base"
}

linux_openssl_source=""
if [[ "$host_os" == Linux ]]; then
  linux_openssl_source="${FIRELINK_LINUX_OPENSSL_SOURCE:?Linux Aria2 builds require FIRELINK_LINUX_OPENSSL_SOURCE (pinned OpenSSL source root).}"
  linux_openssl_source="$(cd "$linux_openssl_source" && pwd)"
  if [[ ! -f "$linux_openssl_source/Configure" ]]; then
    echo "Linux Aria2 OpenSSL source root is missing Configure: $linux_openssl_source" >&2
    exit 1
  fi
fi

source_root="$(cd "$source_root" && pwd)"
patch_file="$(resolve_file_path "$patch_file")"
if [[ -n "$test_patch" ]]; then
  test_patch="$(resolve_file_path "$test_patch")"
fi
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
make_args=()
if [[ "$host_os" == Darwin ]]; then
  export LDFLAGS="-Wl,-headerpad_max_install_names ${LDFLAGS:-}"
  configure_args+=(--without-openssl --with-appletls)
elif [[ "$host_os" == Linux ]]; then
  # Build OpenSSL from the checksum-pinned source with no-shared and no-module
  # so the legacy provider (loaded at startup by aria2/src/Platform.cc for
  # BitTorrent MSE RC4) is compiled into libcrypto.a instead of dlopen()ing
  # Ubuntu's hardcoded /usr/lib/x86_64-linux-gnu/ossl-modules/legacy.so.
  # Link third-party libraries and GCC/C++ runtimes statically while keeping
  # baseline glibc dynamic so getaddrinfo()/NSS never mixes static glibc 2.35
  # with a newer host distribution's libnss_*.so modules.
  case "$(uname -m)" in
    x86_64|amd64) openssl_target="linux-x86_64" ;;
    aarch64|arm64) openssl_target="linux-aarch64" ;;
    *)
      echo "Unsupported Linux architecture for Aria2 OpenSSL build: $(uname -m)" >&2
      exit 1
      ;;
  esac
  openssl_prefix="$source_root/firelink-openssl"
  openssl_build="$source_root/firelink-openssl-build"
  mkdir -p "$openssl_build"
  (
    cd "$openssl_build"
    "$linux_openssl_source/Configure" "$openssl_target" \
      --prefix="$openssl_prefix" \
      --libdir=lib \
      --openssldir=/etc/ssl \
      no-shared \
      no-module \
      no-apps \
      no-docs \
      no-tests
    make -j"$JOBS" build_libs
    make install_dev
  )

  static_lib_dir="$source_root/firelink-static-libs"
  mkdir -p "$static_lib_dir"
  linux_static_archives=(
    libcares.a
    libssh2.a
    libgcrypt.a
    libgpg-error.a
    libexpat.a
    libsqlite3.a
    libz.a
  )
  if [[ "$run_tests" == "--check" ]]; then
    linux_static_archives+=(libcppunit.a)
  fi
  for name in "${linux_static_archives[@]}"; do
    archive="$(${CC:-cc} -print-file-name="$name")"
    if [[ ! -f "$archive" ]]; then
      echo "Required static Aria2 library not found: $name" >&2
      exit 1
    fi
    ln -sf "$archive" "$static_lib_dir/$name"
  done

  export PKG_CONFIG="pkg-config --static"
  export PKG_CONFIG_PATH="$openssl_prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  if [[ "$(pkg-config --variable=prefix openssl)" != "$openssl_prefix" ]]; then
    echo "Expected pkg-config to resolve private OpenSSL prefix '$openssl_prefix', got '$(pkg-config --variable=prefix openssl)'." >&2
    exit 1
  fi
  export CPPFLAGS="-I$openssl_prefix/include ${CPPFLAGS:-}"
  export LDFLAGS="-L$openssl_prefix/lib -L$static_lib_dir ${LDFLAGS:-}"
  make_args+=(LDFLAGS="$LDFLAGS -Wc,-static-libstdc++ -Wc,-static-libgcc")
  configure_args+=(--with-openssl)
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
make -j"$JOBS" ${make_args[@]+"${make_args[@]}"}
if [[ "$run_tests" == "--check" ]]; then
  check_env=()
  if [[ "$host_os" == Linux ]]; then
    check_env=(OPENSSL_MODULES="$source_root/firelink-no-openssl-modules")
  fi
  if ! env ${check_env[@]+"${check_env[@]}"} make -j"$JOBS" ${make_args[@]+"${make_args[@]}"} check; then
    if [[ -f test/test-suite.log ]]; then
      tail -n 80 test/test-suite.log >&2
    fi
    exit 1
  fi
fi

if [[ "$host_os" == Linux ]]; then
  linux_binary="$source_root/firelink-build/src/aria2c"
  dynamic_section="$(readelf -d "$linux_binary")"
  needed_libs="$(printf '%s\n' "$dynamic_section" | sed -n 's/.*(NEEDED).*\[\(.*\)\].*/\1/p')"
  if ! printf '%s\n' "$needed_libs" | grep -qx 'libc\.so\.6'; then
    echo "Linux Aria2 must link glibc dynamically (missing libc.so.6 in DT_NEEDED)." >&2
    exit 1
  fi
  while IFS= read -r lib; do
    [[ -z "$lib" ]] && continue
    if ! [[ "$lib" =~ ^(lib(c|m|dl|pthread|rt|resolv)\.so\.[0-9]+|ld-linux-(x86-64\.so\.2|aarch64\.so\.1))$ ]]; then
      echo "Linux Aria2 depends on unexpected shared library: $lib" >&2
      exit 1
    fi
  done <<< "$needed_libs"
  OPENSSL_MODULES="$source_root/firelink-no-openssl-modules" "$linux_binary" --version >/dev/null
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
