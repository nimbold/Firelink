#!/usr/bin/env bash
set -euo pipefail

# Build a minimal static FFmpeg binary for Firelink (remuxing, HLS/DASH, and audio extraction).
source_root="$1"
script_dir="$(cd "$(dirname "$0")" && pwd)"
host_os="$(uname -s)"
exe_suffix=""

if command -v cygpath >/dev/null 2>&1; then
  if [[ "${MSYSTEM:-}" != "UCRT64" ]]; then
    echo "Windows FFmpeg builds require the MSYS2 UCRT64 environment (MSYSTEM=UCRT64)." >&2
    exit 1
  fi
  source_root="$(cygpath -u "$source_root")"
  exe_suffix=".exe"
  mingw_prefix=/ucrt64
  export PATH="$mingw_prefix/bin:/usr/bin:$PATH"
  export PKG_CONFIG_PATH="$mingw_prefix/lib/pkgconfig"
fi

cd "$source_root"
mkdir -p firelink-build
cd firelink-build

extra_cflags=()
extra_ldflags=()
platform_flags=()

if command -v nproc >/dev/null 2>&1; then
  jobs="$(nproc)"
elif [[ "$host_os" == Darwin ]]; then
  jobs="$(sysctl -n hw.ncpu)"
else
  jobs=4
fi

if [[ "$host_os" == Darwin ]]; then
  deps_prefix="${FIRELINK_MACOS_DEPS_PREFIX:-$(brew --prefix)}"
  deployment_target="$(/usr/bin/plutil -extract bundle.macOS.minimumSystemVersion raw \
    "$script_dir/../../src-tauri/tauri.macos.conf.json")"
  export MACOSX_DEPLOYMENT_TARGET="$deployment_target"
  sdk_path="$(xcrun --show-sdk-path)"
  static_lib_dir="$source_root/firelink-static-libs"
  mkdir -p "$static_lib_dir"
  for pkg in lame opus libvorbis libogg; do
    pkg_prefix="$deps_prefix"
    [[ -d "$deps_prefix/opt/$pkg" ]] && pkg_prefix="$deps_prefix/opt/$pkg"
    for archive in "$pkg_prefix/lib/"*.a; do
      if [[ -f "$archive" ]]; then
        ln -sf "$archive" "$static_lib_dir/"
      fi
    done
    extra_cflags+=("-I$pkg_prefix/include")
    export PKG_CONFIG_PATH="$pkg_prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  done
  extra_cflags+=("-I$sdk_path/usr/include/libxml2")
  extra_ldflags+=("-L$static_lib_dir" "-Wl,-search_paths_first" "-Wl,-fatal_warnings")
  platform_flags+=(
    --enable-zlib
    --enable-iconv
    --enable-securetransport
    --enable-libxml2
    --extra-libs="-lvorbis -lvorbisenc -logg -lopus -lmp3lame -lxml2 -lz -liconv"
  )
elif [[ "$host_os" == Linux ]]; then
  # AppImage repacking copies the verified engine bytes after linuxdeploy has
  # finished. Link a small private XML build for DASH and keep shared FFmpeg
  # dependencies limited to the baseline system ABI.
  libxml2_source="${2:?Linux builds require the pinned libxml2 source root}"
  libxml2_prefix="$source_root/firelink-libxml2"
  (
    cd "$libxml2_source"
    ./configure --prefix="$libxml2_prefix" --enable-static --disable-shared \
      --without-icu --without-zlib --without-python
    make -j"$jobs"
    make install
  )

  export PKG_CONFIG_PATH="$libxml2_prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
  static_lib_dir="$source_root/firelink-static-libs"
  mkdir -p "$static_lib_dir"
  for name in libmp3lame.a libopus.a libvorbis.a libvorbisenc.a libogg.a libssl.a libcrypto.a libz.a; do
    archive="$(${CC:-cc} -print-file-name="$name")"
    if [[ ! -f "$archive" ]]; then
      echo "Required static FFmpeg library not found: $name" >&2
      exit 1
    fi
    ln -sf "$archive" "$static_lib_dir/$name"
  done
  extra_ldflags+=("-L$libxml2_prefix/lib" "-L$static_lib_dir")
  platform_flags+=(
    --pkg-config-flags="--static"
    --enable-version3
    --enable-zlib
    --enable-openssl
    --enable-libxml2
  )
else
  extra_ldflags+=("-static")
  # UCRT64's static LAME archive uses mpg123 for its decoder interface.
  # FFmpeg's configure probe also needs the archive's Windows system library.
  mpg123_libs="$(pkg-config --static --libs libmpg123 2>/dev/null || printf '%s' '-lmpg123')"
  platform_flags+=(
    --pkg-config-flags="--static"
    --enable-zlib
    --enable-iconv
    --enable-schannel
    --enable-libxml2
    --extra-libs="$mpg123_libs -lshlwapi -liconv -lws2_32 -lbcrypt -lsecur32 -lcrypt32 -lncrypt"
  )
fi

configure_args=(
  --prefix="$source_root/firelink-install"
  --enable-static
  --disable-shared
  --enable-small
  --disable-debug
  --disable-doc
  --disable-ffplay
  --disable-ffprobe
  --disable-x86asm
  --disable-autodetect
  --disable-everything
  --enable-avcodec
  --enable-avformat
  --enable-avutil
  --enable-swresample
  --enable-swscale
  --enable-avfilter
  --enable-avdevice
  --enable-network
  --enable-libmp3lame
  --enable-libopus
  --enable-libvorbis
  --enable-encoder=aac,flac,alac,pcm_s16le,pcm_s24le,pcm_f32le,libmp3lame,libopus,libvorbis,mpeg2video,wrapped_avframe
  --enable-decoder=h264,hevc,vp8,vp9,av1,mpeg2video,aac,mp3,opus,vorbis,flac,alac,pcm_s16le,pcm_s24le,pcm_f32le,eac3,ac3,webvtt,srt,ass,subrip,mjpeg,png,wrapped_avframe
  --enable-demuxer=mov,matroska,webm,mp3,ogg,flac,wav,aac,hls,mpegts,dash,flv,avi,m4v,image2,concat,srt,webvtt,ass
  --enable-muxer=mp4,mov,matroska,webm,mp3,ogg,opus,flac,wav,adts,ipod,hls,mpegts,dash,null,srt,webvtt
  --enable-parser=h264,hevc,vp8,vp9,av1,mpegvideo,aac,mpegaudio,opus,vorbis,flac
  --enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb,extract_extradata,vp9_superframe,vp9_raw_reorder,av1_metadata,dump_extradata
  --enable-protocol=file,http,https,tcp,tls,crypto,pipe,data,concat,subfile
  --enable-filter=aresample,aformat,anull,null,testsrc,testsrc2,sine,color
  --enable-indev=lavfi
  "${platform_flags[@]}"
)

if [[ ${#extra_cflags[@]} -gt 0 ]]; then
  configure_args+=(--extra-cflags="${extra_cflags[*]}")
fi
if [[ ${#extra_ldflags[@]} -gt 0 ]]; then
  configure_args+=(--extra-ldflags="${extra_ldflags[*]}")
fi

if ! "$source_root/configure" "${configure_args[@]}"; then
  if [[ -f ffbuild/config.log ]]; then
    tail -n 60 ffbuild/config.log >&2 || true
  fi
  exit 1
fi

make -j"$jobs" "ffmpeg${exe_suffix}"
strip "ffmpeg${exe_suffix}" || true
