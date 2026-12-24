# Third-Party Notices

Firelink distributes separate executable tools. Firelink's MIT license does not replace their licenses.

Exact versions, target hashes, sources, and build descriptions are pinned in
`engines.lock.json` for the packaged macOS payload and `engine-sources.lock.json`
for the provisioned Windows and Linux payloads.

## Bundled fonts

Firelink bundles variable WOFF2 web fonts through Fontsource. Each font is
licensed under the SIL Open Font License, Version 1.1. The corresponding
license and author information are available from the linked project sources.

- Inter: <https://github.com/rsms/inter>
- Outfit: <https://github.com/Outfitio/Outfit-Fonts>
- Roboto: <https://github.com/googlefonts/roboto-classic>
- Vazirmatn: <https://github.com/rastikerdar/vazirmatn>
- Noto Sans Hebrew: <https://github.com/notofonts/hebrew>

Fontsource distribution: <https://github.com/fontsource/font-files>

License text: <https://openfontlicense.org/open-font-license-official-text/>

## aria2

- Project: <https://aria2.github.io/>
- Source: <https://github.com/aria2/aria2>
- License: GNU General Public License version 2 or later

Corresponding source for the distributed version is available from the source
link and release tag listed in the applicable engine lock file. Firelink release
notes must retain that source reference.

Windows and Linux use checksum-pinned upstream aria2 source archives built with
Firelink's reviewed native-DNS, network-target, and allocation-telemetry patch.
The Linux aria2 build also statically links [OpenSSL](https://openssl-library.org/)
compiled from its checksum-pinned Apache-2.0 source archive with embedded providers
(its `openssl-LICENSE.txt` notice is packaged alongside the engine). The archives,
patch checksum, and build provenance are recorded in `engine-sources.lock.json`.

## FFmpeg

- Project and source: <https://ffmpeg.org/>
- License information: <https://ffmpeg.org/legal.html>

Firelink distributes a minimal static FFmpeg build compiled from the checksum-pinned official FFmpeg source archive via `scripts/ffmpeg/build.sh` under GNU LGPL version 2.1 or later on macOS/Windows and GNU LGPL version 3 on Linux (with `libmp3lame`, `libopus`, `libvorbis`, and OpenSSL 3 on Linux). Exact versions and source hashes are recorded in `engines.lock.json` and `engine-sources.lock.json`.

The Linux FFmpeg build statically links [libxml2](https://gitlab.gnome.org/GNOME/libxml2)
for DASH parsing. Its MIT-licensed source and checksum are pinned alongside FFmpeg.

## yt-dlp

- Project and source: <https://github.com/yt-dlp/yt-dlp>
- License: The Unlicense

Firelink uses a self-contained PyInstaller onedir distribution. Embedded Python packages keep their own license files inside `_internal` where supplied.

## QuickJS-NG

- Project and source: <https://github.com/quickjs-ng/quickjs>

The MIT License (MIT)

Copyright (c) 2017-2026 Fabrice Bellard
Copyright (c) 2017-2024 Charlie Gordon
Copyright (c) 2023-2026 Ben Noordhuis
Copyright (c) 2023-2026 Saúl Ibarra Corretgé

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

## OpenSSL and bundled native libraries

Engine payloads may contain OpenSSL, SQLite, c-ares, libssh2, gettext/libintl, zstd, and other runtime libraries. Their copyright and license notices remain part of their source distributions and embedded package metadata.

Release engineering must review each newly added target payload before adding its
hashes to the applicable engine lock file. Missing provenance or license data
blocks release.

## Optional NZBGet engine

Firelink's own code is MIT licensed. When enabled in Network settings, Usenet uses
NZBGet 26.3 as a separate process controlled through its public JSON-RPC API.
The base Firelink installer contains no NZBGet binaries.

- NZBGet executable and license: GNU GPL version 2 or later. The optional payload
  includes `COPYING`. The source for the released binary is pinned to
  [NZBGet commit 674787848dddabf9047b8fc1a75cf92fe6e41c55](https://github.com/nzbgetcom/nzbget/tree/674787848dddabf9047b8fc1a75cf92fe6e41c55),
  including its build recipes.
- The independent `unrar` and `7za` archive helpers retain their upstream terms.
  Their notices are in `license-unrar.txt` and `license-7zip.txt` in the engine
  package. Upstream source projects are [UnRAR](https://www.rarlab.com/rar_add.htm)
  and [7-Zip](https://www.7-zip.org/download.html).
- Firelink does not rebuild these binaries in its repackaging step. It verifies the
  upstream release assets, selects the matching target executables and notices, and
  checks their hashes against [nzbget-engine.lock.json](nzbget-engine.lock.json).
  The repackaging script is [scripts/package-nzbget.py](scripts/package-nzbget.py).
- [Local release preparation](scripts/prepare-nzbget-release.py) collects
  `nzbget-26.3.tar.gz` including the platform build scripts, `7z2602-src.tar.xz`,
  `unrarsrc-6.2.12.tar.gz` for Linux and `unrarsrc-7.2.3.tar.gz` for macOS
  and Windows. Each engine ZIP includes the component license texts.
