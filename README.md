<p align="center">
  <img src="src/assets/app-icon.png" alt="Firelink app icon" width="128" height="128" />
</p>

# Firelink

> A fast, focused desktop download manager for macOS, Windows, and Linux.

[![Latest release](https://img.shields.io/github/v/release/nimbold/Firelink?style=flat-square)](https://github.com/nimbold/Firelink/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/nimbold/Firelink/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/nimbold/Firelink/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/nimbold/Firelink?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20silicon-333333?style=flat-square&logo=apple&logoColor=white)](#installation)
[![Windows](.github/badges/windows.svg)](#installation)
[![Linux](https://img.shields.io/badge/Linux-x64-FCC624?style=flat-square&logo=linux&logoColor=black)](#installation)
[![RustyStore](https://img.shields.io/badge/RustyStore-Verified-F74C00?style=flat-square&logo=rust&logoColor=white)](https://rustystore.aivaultpro.com/en/)
[![Donate](.github/badges/donate.svg)](#donate)

<p align="center">
  <img src="Screenshots/Dark%20theme%20-%20main.png" width="24%" alt="Firelink dark theme main window" />
  <img src="Screenshots/Dark%20theme%20-%20add%20window.png" width="24%" alt="Firelink dark theme add window" />
  <img src="Screenshots/Light%20theme%20-%20main.png" width="24%" alt="Firelink light theme main window" />
  <img src="Screenshots/Light%20theme%20-%20add%20window.png" width="24%" alt="Firelink light theme add window" />
</p>

## What is Firelink?

Firelink handles direct files, BitTorrent, media, playlists, and optional Usenet. Organize transfers in queues and groups or send them from your browser.

The app bundles its core download and media engines, so you can start downloading right after installation.

## Features

### Transfers & media

- ⚡ **Segmented downloads** — HTTP/HTTPS acceleration with dynamic segment stealing, outlier recovery, retries, speed limits, and live connection controls.
- 🌐 **Multi-mirror downloads** — Split segments across active sources, probe mirrors before starting, and edit mirrors in Properties.
- 🎬 **Media, playlists & post-processing** — Bundled yt-dlp, FFmpeg, and QuickJS-ng with subtitles, multi-audio track selection, metadata/thumbnail/chapter embedding, SponsorBlock, persistent Media Defaults, browser-discovered streams, and custom cookie profiles.
- 🧲 **BitTorrent** — `.torrent` files, magnet links, and browser handoffs with file selection, one-click sequential preview, web seeds, and seeding controls.
- 📰 **Optional Usenet** — Install NZBGet on demand or connect a saved server, with direct `.nzb` file associations, drag-and-drop, and browser handoff.

### Organization & workflow

- ➕ **Add window** — Preview metadata, configure media options, resolve duplicates, pick destinations, or drop links, text, `.torrent`, and `.nzb` files directly into Firelink.
- 📋 **Persistent queues** — Pause, resume, retry, redownload, and schedule transfers with categories and custom save locations.
- 📁 **Reusable download groups** — Group batches into named folders in the Add window, assign existing transfers, and pause or resume entire groups at once.
- 🔍 **Search & bulk actions** — Press **Cmd/Ctrl+F** to search downloads, logs, or Settings; multi-select transfers to resume, pause, retry failed, copy URLs, or remove together.
- 📊 **Properties & checksum verifier** — Live transfer details, allocation and resume status, Torrent diagnostics, data relocation, and local `SHA-256`/`SHA-512`/`SHA-384`/`SHA-1`/`MD5` verification.
- 📈 **Live status bar & Turtle Mode** — Track total down/up speeds, active counts, free disk space, and Scheduler/Proxy pills, or toggle saved speed-limit presets in one click.

### Desktop & integration

- 🔄 **In-app updates** — Ed25519-verified updates with skipped-release notes, automatic transfer pausing, database backups, and Linux AppImage `.zsync` metadata.
- 🧩 **Browser handoff & live popup** — Capture downloads, media, Torrents, and `.nzb` files from Firefox, Edge, Chromium, and Safari (macOS preview) with capture/exclusion rules, auto-start, and live popup transfer controls.
- 🎨 **Customizable display** — Toggleable, sortable, and reorderable table columns, 4 themes (Light, Dark, Dracula, Nord), window styles, multilingual fonts, localized dates, and RTL support.
- 🖥️ **Desktop & network controls** — Launch at login, rich tray and macOS menu-bar-only mode, notifications, sleep prevention, SOCKS5/HTTP proxies with bypass lists and reachability testing, and secure credential storage.

<details>
<summary><strong>Optional Usenet setup</strong></summary>

Usenet is off by default. Open **Settings → Engine → Usenet downloads** to choose how you want to use NZBGet:

- **Managed by Firelink** — Install NZBGet on demand (or from a verified ZIP) and enter your provider's server, TLS port, credentials, and connections. Firelink manages the process and queue; Windows Portable keeps its files in `data/`.
- **Existing server** — Save, test, and send `.nzb` files to a server you already run (HTTPS for remote servers, HTTP allowed for loopback). Saved passwords are stored in your system credential store.
- **Cleanup & safety** — Disabling Usenet keeps your records and settings; you can uninstall the engine, forget saved passwords, or clear settings independently. If sending an NZB to an existing server times out, check that server's queue before retrying.

</details>

## Status

Firelink `1.6.5` adds media subtitles, multi-audio track selection, post-processing, and Media Defaults, an interactive live status bar, a built-in checksum verifier, Settings search, proxy bypass and testing, first-class `.nzb` support, and live browser popup controls.

Use the [latest Firelink Companion](https://github.com/nimbold/Firelink-Extension/releases/latest). Firelink 1.6.5 pairs with [Companion 2.2.11](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.11).

Current stack and engine baseline:

- **Desktop**: Tauri 2.13, Rust (Edition 2024), React 19, TypeScript, Zustand, and SQLite.
- **Bundled engines**: `aria2 1.37.0` (Firelink native-async DNS, network target policy, and connection-pool patch set), `yt-dlp 2026.12.12`, `QuickJS-ng 0.19.0`, and `FFmpeg 9.1`.
- **Platforms & CI**: Maintained for macOS Apple silicon, Windows 10 22H2+ x64, and Linux x64, with frontend checks on Node 22, 24, and 26.

See the [changelog](CHANGELOG.md) for release history.

Translations are available for English, Simplified Chinese, Hebrew, Persian, Ukrainian, and Russian. Translation corrections are welcome.

## Installation

Download the [latest Firelink release](https://github.com/nimbold/Firelink/releases/latest).

| Platform | Package | Notes |
| --- | --- | --- |
| macOS 14+ on Apple silicon | `.dmg` | Ad-hoc signed and not notarized. macOS may require approval in **System Settings -> Privacy & Security**. |
| Windows x64 | NSIS `.exe` | Windows 10 22H2 or newer. Unsigned; SmartScreen may display a warning. |
| Windows x64 portable | `.zip` | Windows 10 22H2 or newer. Extract to a writable folder and launch `firelink.exe`. |
| Linux x64 | `.deb`, `.rpm`, or `.AppImage` | The current AppImage requires host glibc 2.35 or newer. |

All packages include aria2, yt-dlp, FFmpeg, QuickJS-ng, and SQLite support. No separate engine installation is required.

In-app updates work on writable macOS `.app` installs, Windows NSIS and portable ZIP installs (keeping `data/` intact), and Linux AppImages using Ed25519-verified GitHub releases. Linux `.deb`/`.rpm` and read-only installs download the verified package and open your installer or folder cleanly.

<details>
<summary><strong>Linux graphics and blank windows</strong></summary>

Run Firelink as your normal desktop user. Firelink leaves the display backend
to GTK and defaults to WebKitGTK's shared-memory buffer transport
(`WEBKIT_DMABUF_RENDERER_FORCE_SHM=1`) to avoid blank windows on affected GPU
drivers while keeping a valid accelerated backing store on WebKitGTK 2.44+.
This can slightly increase CPU use. If you explicitly set
`WEBKIT_DMABUF_RENDERER_FORCE_SHM`, `WEBKIT_DISABLE_DMABUF_RENDERER`, or
`WEBKIT_DISABLE_COMPOSITING_MODE`, Firelink respects your setting. To compare
with WebKit's hardware DMA-BUF auto-selection, quit Firelink completely and run
`WEBKIT_DMABUF_RENDERER_FORCE_SHM=0 firelink` from a terminal (or try
`WEBKIT_DISABLE_DMABUF_RENDERER=1` / `WEBKIT_DISABLE_COMPOSITING_MODE=1` on
older or affected GPU drivers). For an AppImage, substitute its executable path
for `firelink`.

If Firelink still opens to a solid blank window under your normal user account
(even with those environment variables), check for a conflicting user Fontconfig
cache in `~/.cache/fontconfig` (for example, mixed `cache-*` versions or
symlinks left behind by other apps or browsers). Quit Firelink, then clear and
rebuild the Fontconfig cache:

```bash
rm -rf ~/.cache/fontconfig
fc-cache -f
```

If the window still appears blank, include the Firelink package and version,
desktop session (Wayland or X11), WebKitGTK version, GPU and driver in your
report. Remove private paths and download URLs from terminal output.

</details>

<details>
<summary><strong>macOS security warning and first launch</strong></summary>

Firelink's macOS release is ad-hoc signed but not notarized by Apple. A paid Apple Developer Program account is required for Apple's Developer ID signing and notarization, so macOS may warn that it cannot verify Firelink or check that it is free of malware. This warning does not by itself mean that the app contains malware.

Only use these steps for Firelink downloaded from the [official GitHub release page](https://github.com/nimbold/Firelink/releases/latest). After moving `Firelink.app` to Applications, use one of these methods to approve the first launch:

1. In Finder, Control-click or right-click `Firelink.app`, choose **Open**, then choose **Open** again.
2. Try opening Firelink once, then open **System Settings -> Privacy & Security**, scroll down, and choose **Open Anyway** for Firelink.
3. In Terminal, remove only the downloaded-file quarantine flag:

   ```bash
   xattr -dr com.apple.quarantine /Applications/Firelink.app
   ```

   If Firelink is stored somewhere else, replace the path with the actual path to `Firelink.app`. The approval is normally needed only once.

</details>

<details>
<summary><strong>Windows portable ZIP notes</strong></summary>

- Keep the folder writable. Avoid `Program Files` and read-only media.
- Settings, queues, logs, and WebView data are stored beside the executable in `data/`.
- Close Firelink before moving or copying the folder.
- Treat the folder as sensitive because it contains the extension pairing credential.
- The installer remains the supported path for `firelink://` browser launch registration.

</details>

## Browser integration

Firelink Companion sends browser downloads, links, detected media, magnets, `.torrent`, and `.nzb` files to Firelink across Firefox, Edge, Chromium, and Safari (macOS preview), with live transfer controls in the popup. Get the [latest Companion release](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension).

Captured links open Firelink's Add window for review by default, or start automatically when enabled in **Settings → Downloads**.

The Add window recognizes direct `.m3u8`, `.mpd`, `.ism`, and `.ism/manifest` URLs for media routing.
Clear or non-DRM encrypted HLS (such as AES-128) is supported when accessible; DRM and protected-key workflows are unsupported.

<p>
  <a href="https://microsoftedge.microsoft.com/addons/detail/firelink-companion/kflenjkpdoamjkalhfcllhflgahledbc"><img src=".github/badges/edge-addons.svg" alt="Install from Microsoft Edge Add-ons" height="26" /></a>&nbsp;
  <a href="https://addons.mozilla.org/en-US/firefox/addon/firelink-companion/"><img src="https://img.shields.io/badge/Firefox-Add--ons-FF7139?style=for-the-badge&logo=firefox-browser&logoColor=white" alt="Install from Firefox Add-ons" height="26" /></a>&nbsp;
  <a href="https://github.com/nimbold/Firelink-Extension#manual-chromium-installation"><img src="https://img.shields.io/badge/Chromium-Manual-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Manual install for Chromium browsers" height="26" /></a>&nbsp;
  <a href="https://github.com/nimbold/Firelink-Extension#safari-installation-macos-preview"><img src="https://img.shields.io/badge/Safari-Preview-006CFF?style=for-the-badge&logo=safari&logoColor=white" alt="Preview install for Safari" height="26" /></a>
</p>

See the [Companion README](https://github.com/nimbold/Firelink-Extension#readme) for browser installation, pairing, and privacy details.

## Development

### Requirements

- Node.js 22.12 or newer (CI tests Node 22, 24, and 26)
- npm
- Rust 1.97 or newer and Cargo (required by the locked build dependencies)
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/)
- Windows engine builds also need [MSYS2 UCRT64 and the Aria2 build dependencies](RELEASE.md#windows-source-build-prerequisites).

### Quick start

```sh
git clone --recurse-submodules https://github.com/nimbold/Firelink.git
cd Firelink
npm install
npm run tauri dev
```

Run the main checks with:

```sh
node --test scripts/*.node-test.js
npm test -- --run
npm run build
npm run check:i18n
cd src-tauri && cargo test --all-targets
```

See [RELEASE.md](RELEASE.md) for engine provisioning, packaging, and release verification.

## Contributing and support

- Report bugs and request features in [GitHub Issues](https://github.com/nimbold/Firelink/issues).
- Open focused pull requests with tests for behavior changes.
- Report translation corrections in an issue or pull request.
- Read [CHANGELOG.md](CHANGELOG.md) for release history.

## Donate

If you find Firelink useful and would like to support its development, thank you.

<details>
<summary><strong>Donate — view crypto addresses</strong></summary>

| Network | Address |
| --- | --- |
| **Ethereum Mainnet (ETH)** | `0x35C2985cC1Be1122E20817e87FCa49D8196f89B8` |
| **Bitcoin mainnet (BTC)** | `bc1qy7u658csk6ycza5ej5w0m4f3aqg677rtkvv2mx` |
| **TRON (TRX)** | `THAHkJXTsZPF9oTrq96khFJPsv6zLhPEb8` |
| **Base (ETH)** | `0x35C2985cC1Be1122E20817e87FCa49D8196f89B8` |

For Tether (USDT), use the Ethereum address on Ethereum (ERC-20) or the TRON address on TRON (TRC-20).

</details>

## Credits

Core technologies:

- [Tauri 2](https://v2.tauri.app/), [Rust](https://www.rust-lang.org/), [Tokio](https://tokio.rs/)
- [React](https://react.dev/), [TypeScript](https://www.typescriptlang.org/), [Zustand](https://zustand-demo.pmnd.rs/)
- [SQLite](https://www.sqlite.org/)

Bundled engines:

- [aria2](https://aria2.github.io/)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp)
- [FFmpeg](https://ffmpeg.org/)
- [QuickJS-ng](https://github.com/quickjs-ng/quickjs)

Optional engine:

- [NZBGet](https://github.com/nzbgetcom/nzbget) — GPL-2.0-or-later. Distributed separately and installed on request for Usenet support. See [third-party notices](THIRD_PARTY_NOTICES.md#optional-nzbget-engine) for source and license details.

Font licenses, engine versions, source references, and third-party notices are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Listed on:

<p>
  <a href="https://rustystore.aivaultpro.com/en/"><img src="https://rustystore.aivaultpro.com/badge-listed.png" alt="Verified Rust on RustyStore" width="150" /></a>
</p>

## License

Firelink is available under the [MIT License](LICENSE). Bundled tools and fonts retain their own licenses.
