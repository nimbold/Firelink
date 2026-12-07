<p align="center">
  <img src="src/assets/app-icon.png" alt="Firelink app icon" width="128" height="128" />
</p>

# Firelink

> A fast, focused desktop download manager for macOS, Windows, and Linux.

[![Latest release](https://img.shields.io/github/v/release/nimbold/Firelink?style=flat-square)](https://github.com/nimbold/Firelink/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/nimbold/Firelink/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/nimbold/Firelink/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/nimbold/Firelink?style=flat-square)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-Apple%20silicon-111111?style=flat-square&logo=apple&logoColor=white)](#installation)
[![Windows](.github/badges/windows.svg)](#installation)
[![Linux](https://img.shields.io/badge/Linux-x64-FCC624?style=flat-square&logo=linux&logoColor=black)](#installation)
[![Donate](.github/badges/donate.svg)](#donate)

<p align="center">
  <img src="Screenshots/Dark%20theme%20-%20main.png" width="24%" alt="Firelink dark theme main window" />
  <img src="Screenshots/Dark%20theme%20-%20add%20window.png" width="24%" alt="Firelink dark theme add window" />
  <img src="Screenshots/Light%20theme%20-%20main.png" width="24%" alt="Firelink light theme main window" />
  <img src="Screenshots/Light%20theme%20-%20add%20window.png" width="24%" alt="Firelink light theme add window" />
</p>

## What is Firelink?

Firelink handles direct files, BitTorrent, media, and playlists. Organize transfers in queues or send them from your browser.

The app bundles its download and media engines, so you can start downloading after installation.

## Status

Firelink `1.6.0` introduces an Ed25519-verified in-app auto-updater, faster HTTP segment stealing, and smoother startup and tray shutdown.

Use the [latest Firelink Companion](https://github.com/nimbold/Firelink-Extension/releases/latest). Firelink 1.6.0 pairs with [Companion 2.2.7](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.7).

Current stack and engine baseline:

- **Desktop**: Tauri 2.13, Rust, React 19, TypeScript, Zustand, and SQLite.
- **Bundled engines**: `aria2 1.37.0` (Firelink native-async DNS and network target policy patch set), `yt-dlp 2026.12.06`, `Deno 2.9.8`, and `FFmpeg 9.1`.
- **Platforms & CI**: Maintained for macOS Apple silicon, Windows 10 22H2+ x64, and Linux x64, with frontend checks on Node 22, 24, and 26.

See the [changelog](CHANGELOG.md) for release history.

Translations are available for English, Simplified Chinese, Hebrew, Persian, Ukrainian, and Russian. Translation corrections are welcome.

## Features

- ⚡ **Segmented downloads** over HTTP and HTTPS, with dynamic segment stealing, retries, speed limits, and live connection controls.
- 🔀 **Multi-mirror downloads** split segments across active sources. Probe mirrors before starting and edit them in Properties.
- 🎬 **Media and playlists** with bundled yt-dlp, FFmpeg, and Deno. Open direct manifests or supported streams found in your browser, and choose a custom browser profile for media cookies.
- 🧲 **BitTorrent** from `.torrent` files, magnet links, and browser handoffs, with file selection, web seeds, and seeding controls.
- 📊 **Download and Torrent Properties** show live transfer details, allocation and resume status, and Torrent diagnostics. Torrent data can be relocated from Properties.
- 📥 **Add window** for previewing metadata, handling duplicates, and choosing where to save. Drop links, text containing URLs, or local `.torrent` files to open it.
- 📅 **Persistent queues** with pause, resume, retry, redownload, and scheduling. Organize files with categories and custom locations.
- 🔎 **Search and bulk actions** in the download table. Find entries in downloads or logs with **Cmd/Ctrl+F**, or select multiple downloads to resume, pause, or remove them.
- 🎨 **Customizable display** with sortable and reorderable columns, window styles, multilingual fonts, localized dates, and RTL support.
- 🔄 **In-app updates** with Ed25519 verification, safe transfer pausing, and automatic database backups before installation.
- 🌐 **Browser handoff** for downloads, media, and Torrents through local pairing and signed requests.
- 🖥️ **Desktop controls** for starting at login, managing downloads from the tray, notifications, sounds, sleep prevention, and secure credential storage.

## Installation

Download the [latest Firelink release](https://github.com/nimbold/Firelink/releases/latest).

| Platform | Package | Notes |
| --- | --- | --- |
| macOS Apple silicon | `.dmg` | Ad-hoc signed and not notarized. macOS may require approval in **System Settings -> Privacy & Security**. |
| Windows x64 | NSIS `.exe` | Windows 10 22H2 or newer. Unsigned; SmartScreen may display a warning. |
| Windows x64 portable | `.zip` | Windows 10 22H2 or newer. Extract to a writable folder and launch `firelink.exe`. |
| Linux x64 | `.deb`, `.rpm`, or `.AppImage` | The current AppImage requires host glibc 2.35 or newer. |

All packages include aria2, yt-dlp, FFmpeg, Deno, and SQLite support. No separate engine installation is required.

In-app updates are supported for macOS `.app` (in writable locations such as `Applications`), Windows NSIS installs, Windows portable ZIP installs (manifest-scoped in-place swap keeping `data/` intact), and Linux AppImage builds using Ed25519-verified GitHub Release payloads. Linux `.deb`/`.rpm`, read-only portable folders, and read-only/translocated macOS launches download verified packages in the background and open your installer or folder cleanly.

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

Firelink Companion sends browser downloads, links, detected media, magnets, and Torrent files to Firelink. Get the [latest Companion release](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension).

Captured links open Firelink's Add window for review before they are started or queued.

The Add window recognizes direct `.m3u8`, `.mpd`, `.ism`, and `.ism/manifest` URLs for media routing.
Clear or non-DRM encrypted HLS (such as AES-128) is supported when accessible; DRM and protected-key workflows are unsupported.

<p>
  <a href="https://microsoftedge.microsoft.com/addons/detail/firelink-companion/kflenjkpdoamjkalhfcllhflgahledbc"><img src="https://img.shields.io/badge/Install%20from-Microsoft%20Edge%20Add--ons-0078D7?style=for-the-badge&logo=microsoftedge&logoColor=white" alt="Install from Microsoft Edge Add-ons" height="24" /></a>&nbsp;&nbsp;
  <a href="https://addons.mozilla.org/en-US/firefox/addon/firelink-companion/"><img src="https://img.shields.io/badge/Install%20from-Firefox%20Add--ons-FF7139?style=for-the-badge&logo=firefox-browser&logoColor=white" alt="Install from Firefox Add-ons" height="24" /></a>&nbsp;&nbsp;
  <a href="https://github.com/nimbold/Firelink-Extension#manual-chromium-installation"><img src="https://img.shields.io/badge/Manual%20install-Chromium-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Manual install for Chromium browsers" height="24" /></a>
</p>

See the [Companion README](https://github.com/nimbold/Firelink-Extension#readme) for browser installation, pairing, and privacy details.

## Development

### Requirements

- Node.js 22.12 or newer (CI tests Node 22, 24, and 26)
- npm
- Rust and Cargo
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
- [Deno](https://deno.com/)

Font licenses, engine versions, source references, and third-party notices are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

Firelink is available under the [MIT License](LICENSE). Bundled tools and fonts retain their own licenses.
