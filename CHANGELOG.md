# Changelog

All notable changes to Firelink will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.6.7] - 2027-01-01

Update directly in-app from Firelink 1.6.6. This release adds customizable download categories and file-extension rules, configurable Dock and menu bar visibility modes on macOS, and updated security and platform dependencies.

### New features

- **Custom download categories & file-extension rules** (addressing [#57](https://github.com/nimbold/Firelink/issues/57))
  - Create custom categories in **Settings → Locations** under **Categories & File Rules** with your own name, icon, color, destination folder (or subfolder), and file extensions—or start from built-in presets (`Ebooks`, `Markdown`, `Code`, `PDF`, and `Fonts & Graphics`).
  - Edit built-in categories and match multi-part compound extensions such as `.tar.gz` or `.pkg.tar.zst` (also preserved when auto-renaming duplicate files), and use **Test a filename** to see which category a file matches.
  - Keep rules conflict-free automatically: reassigning an extension flags the move clearly, and deleting a custom category moves its existing list entries to **Other** without touching files on disk.
  - Use custom categories across Firelink—in the Sidebar **Folders** list, download table icons and search, Add window previews, and the Properties window—with localized support across all 6 languages and RTL layouts.
- **Configurable Dock and menu bar visibility on macOS** (addressing [#56](https://github.com/nimbold/Firelink/issues/56))
  - Choose where Firelink appears under **Settings → Look & Feel → OS Integration** with three modes: **Dock & Menu Bar**, **Dock Only**, or **Menu Bar Only**.
  - Run strictly from the menu bar in **Menu Bar Only** mode even while windows are open (with automatic Dock fallback if the menu bar icon cannot be created), or hide the menu bar icon completely in **Dock Only** mode (now also supporting **Start at Login** on macOS).
  - Existing **Hide Dock icon when windows are closed** settings migrate seamlessly under **Dock & Menu Bar**, and Dock badges stay suppressed in **Menu Bar Only** mode.

### Improvements

- **Updated security, WebView & keyring dependencies:** Replaced a yanked Linux Secret Service keyring release that could cause hangs, resolved an upstream `zbus` security advisory, and refreshed bundled Fontsource variable fonts, icons, localization, and desktop WebView (`tao`/`wry`) dependencies.

### Compatibility

- Use the [latest Firelink Companion (`2.2.11`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.7` (no extension update is required if you already have `2.2.11`).

## [1.6.6] - 2026-12-29

Update directly in-app from Firelink 1.6.5. This release adds browser cookie access diagnostics with macOS permission recovery, Linux desktop menu categories, Safari cookie fixes, and stronger proxy, network, and queue reliability.

### New features

- **Browser cookie access diagnostics & macOS permission recovery**
  - Test whether Firelink can read cookies from your selected browser right in **Settings → Engine → Media Extractors** with **Check browser access**, clearly reporting granted, blocked, locked-by-browser, and missing-profile states across macOS, Windows, and Linux (including Firefox 147+, Flatpak, Windows Store Firefox, and symlinked profiles).
  - Surface OS cookie-permission blocks directly during media metadata checks and downloads instead of misleading YouTube bot errors, while keeping Netscape cookie-file and cookie-free fallbacks working.
  - Open **System Settings → Privacy & Security → Full Disk Access** directly from **Open Privacy & Security** in Settings or the Add window on macOS.
- **Linux desktop menu categories** (addressing [#55](https://github.com/nimbold/Firelink/issues/55))
  - Include a standards-compliant `.desktop` entry with `Categories=Network;FileTransfer;` across `.deb`, `.rpm`, and AppImage packages so Linux desktop menus and launchers categorize Firelink automatically.
  - Set cross-platform application category metadata (`Utility`) and validate desktop entry structure and MIME associations during packaging.

### Improvements

- **Faster, clearer network & SOCKS5 connections:** Added Happy Eyeballs v2 dual-stack racing and connect timeouts on the local SOCKS5 bridge, and improved error classification so proxy problems and TLS certificate errors report clearly and fail fast instead of stalling on retries.
- **Updated security & platform dependencies:** Refreshed bundled Fontsource variable fonts (`6.0.1`), `tokio`, `reqwest`, `hyper-util`, `plist`, and Linux Secret Service keyring support (improving session recovery and resolving an upstream `zbus` security advisory).

### Fixes

- **Safari browser cookie reading for media downloads:** Fixed a formatting bug when reading default Safari cookies with bundled `yt-dlp 2026.12.12`, so Safari cookie authentication works without configuring a custom profile path.
- **Proxy bypass, IPv4 fallback & error redaction:** Enforced proxy bypass rules consistently across system-proxy mode, update checks, and `<local>` / `host:port` entries; prevented proxy failures from falling back to direct IPv4 connections; preserved timeouts cleanly on IPv6-only networks; and ensured passwords containing `@` are always redacted in connection errors.
- **Download queue capacity & removal consistency:** Fixed queue slot-release races when a download is re-queued or removed mid-dispatch so concurrency limits and pending queues stay in sync.

### Compatibility

- Use the [latest Firelink Companion (`2.2.11`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.6` (no extension update is required if you already have `2.2.11`).

## [1.6.5] - 2026-12-27

Update directly in-app from Firelink 1.6.4. This release brings media subtitles, multi-audio track selection, post-processing, and Media Defaults, an interactive live status bar, a built-in file checksum verifier, Settings search, proxy bypass and reachability testing, first-class `.nzb` handling, live browser popup controls, and major transfer and UI polish.

### New features

- **Media subtitles, audio track selection, post-processing & Media Defaults** (advancing [#40](https://github.com/nimbold/Firelink/issues/40))
  - Embed subtitles or save them as sidecar `.srt` files, choose subtitle languages (with optional auto-generated captions), and select your preferred audio track when multiple tracks are available.
  - Embed video metadata, cover thumbnails, and chapters automatically, or use SponsorBlock to mark chapters or remove sponsored segments.
  - Save **Default Media Preferences** (preferred quality, video container, audio format, subtitles, and post-processing) in **Settings → Downloads** so the Add window pre-fills them automatically.
- **Interactive live status bar & expanded tray controls**
  - View total live download and upload speeds, active/queued/completed counts, free disk space on your download drive, and quick **Scheduler** and **Proxy** indicators at the bottom of the window.
  - Click the speed limit pill to toggle global speed limits ("Turtle Mode") or switch saved presets in one click.
  - Use expanded tray actions (**Add Link from Clipboard**, **Enable/Disable Speed Limit**, live active transfer summary in the tooltip, **Pause All**, and **Resume All**).
- **Built-in file checksum verifier**
  - Compute or verify completed downloads right inside the Properties window using `SHA-256`, `SHA-512`, `SHA-384`, `SHA-1`, or `MD5`.
  - Paste standard checksum strings (including `sha256sum` and BSD formats) to auto-detect the hash algorithm and confirm file integrity locally.
- **Settings search**
  - Search across all Settings tabs from the search bar or press **Cmd/Ctrl+F** in Settings to jump straight to any setting or section.
- **Proxy bypass list & connection test**
  - Configure hosts, domains, wildcards, or local addresses to bypass your proxy across downloads, media, Usenet, and update checks.
  - Test proxy reachability and latency directly in **Settings → Network** with **Test Proxy**.
- **First-class `.nzb` file support**
  - Open `.nzb` files from your file manager, drag and drop them into Firelink, or send them from Firelink Companion.
  - Review `.nzb` files in the Add window and send them to your managed NZBGet engine or your saved remote NZBGet server.
- **Live browser extension controls & status sync**
  - Pair with [Firelink Companion `2.2.11`](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.11) to monitor active transfers and live speed in the browser popup and trigger **Pause all**, **Resume all**, **Open app**, or toggle the global speed limit from your browser.
- **Quick torrent preview & table productivity actions**
  - Prioritize the first and last 5 MB of a torrent with a single toggle in Properties to preview media files sooner.
  - Show or hide individual table columns from the header menu, copy URLs or retry failed transfers in bulk, and pause or resume an entire download group at once.

### Improvements

- **Steadier segmented downloads & faster tail recovery:** Keep connection pools active when a single server connection hiccups, recycle slow outlier connections without burning retries, and finish remaining tail pieces faster after fast peers complete.
- **Cleaner, more consistent interface across all themes:** Standardized surfaces, switches, controls, radio cards, and contrast across Light, Dark, Dracula, and Nord themes in Settings, Scheduler, Speed Limiter, Logs, and confirmation dialogs, plus Enter-to-submit for adding Site Logins and refined RTL support.
- **Faster startup and tray quit:** Tightened shutdown cleanup, skipped unnecessary idle writes, and deferred background power setup so launching and quitting Firelink feels snappier.
- **Updated bundled engines, security dependencies & RustyStore listing:** Upgraded bundled `QuickJS-ng` to `0.19.0`, rebuilt macOS FFmpeg (`9.1`) with LAME `4.1`, refreshed bundled fonts (`Fontsource v6`), `i18next`, keyring, and Rust dependencies (including upstream security fixes), and verified Firelink on [RustyStore](https://rustystore.aivaultpro.com/en/) (thanks to [#54](https://github.com/nimbold/Firelink/issues/54)).

### Fixes

- **Downloads stuck in "Removing":** Fixed a background removal crash that could leave deleted downloads stuck in **Removing** across restarts, and made permanent deletion checks faster and more reliable.
- **Torrent, magnet & media progress accuracy:** Fixed direct magnet downloads freezing at `0%`, improved partial Torrent verification and file-selection progress, stabilized multi-track media processing progress, and eliminated file-allocation status flicker.
- **Queue, pause, retry & speed limit reliability:** Fixed fractional and large speed limit conversions for Aria2, preserved partial downloads on `HTTP 403` step-downs, kept private magnets from using public trackers, and resolved queue start/pause/drag-reorder, shutdown-pause, and legacy download-group migration races.
- **Scheduler & power reliability:** Woke hidden windows reliably for missed scheduled runs, stopped retired stop-schedules from re-triggering, and hardened sleep, restart, and shutdown handling across macOS, Windows, and Linux.
- **Add window & media runtime reliability:** Fixed media-mode overrides, clipboard/modal races, and macOS path handling in the Add window, and hardened JavaScript runtime discovery for `yt-dlp` so paused or cancelled media jobs exit cleanly.

### Compatibility

- Use the [latest Firelink Companion (`2.2.11`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.5`.

## [1.6.4] - 2026-12-23

Update directly in-app from Firelink 1.6.3. This release saves existing NZBGet server settings and credentials across restarts, fixes Windows Portable credential access after restarts and updates, and improves keychain responsiveness and update checks.

### New features

- **Saved existing NZBGet server settings** (addressing [#53](https://github.com/nimbold/Firelink/issues/53))
  - Save your existing NZBGet server URL, username, and password (stored securely in your system credential store) across restarts using **Save server**, or automatically after a successful **Test connection** or **Choose and send NZB**.
  - Open **Settings → Engine → Usenet downloads** directly to the **Existing server** tab and show the saved server in the Engine summary when configured.
  - Manage credentials independently with **Forget saved password** and **Clear server** controls without affecting managed NZBGet provider settings.

### Improvements

- **Responsive system credential prompts and cleaner update checks:** Run OS keychain and extension pairing prompts off the main thread so the app stays responsive, and return up-to-date status immediately without falling back to rate-limited GitHub API requests.
- **Updated dependencies and leaner builds:** Refreshed Lucide, Linux Secret Service, `zip`, and Rust dependencies, and removed unused library outputs from desktop builds.

### Fixes

- **Windows Portable credential store across restarts and updates:** Fixed Windows Portable builds getting locked out of saved credentials after a restart or portable auto-update, while keeping credential consent intact for fresh installs.
- **Usenet credential error handling and HTTPS connections:** Prevented failed password writes from showing as saved credentials, kept typed password drafts intact after a save error, cleared stale banners when switching back to Managed NZBGet, and ensured TLS is initialized before connecting to HTTPS NZBGet servers.

### Compatibility

- Use the [latest Firelink Companion (`2.2.10`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.4`.

## [1.6.3] - 2026-12-22

Update directly in-app from Firelink 1.6.2. This release adds opt-in automatic start for browser-captured downloads, macOS menu-bar-only mode, cross-distro Linux Aria2 and WebKitGTK fixes, steadier multi-connection download speeds, and faster app shutdown.

### New features

- **Automatic start for browser-captured downloads** (addressing [#51](https://github.com/nimbold/Firelink/issues/51))
  - Turn on **Auto-start captured downloads** in **Settings → Downloads** to start single browser-captured files, `.torrent` files, and magnet links directly without opening the Add window or stealing focus.
  - Automatically rename files on destination collisions and fall back safely to the Add window for media links, batches, SFTP transfers, active duplicates, or proxy and authentication prompts.
  - Pair with [Firelink Companion `2.2.10`](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.10) to also filter which browser downloads are captured by minimum file size, file extensions, or source domains (addressing [Firelink-Extension#4](https://github.com/nimbold/Firelink-Extension/issues/4)).
- **Menu-bar-only mode on macOS** (addressing [#52](https://github.com/nimbold/Firelink/issues/52))
  - Turn on **Hide Dock icon when windows are closed** in **Settings → Look & Feel → OS Integration** to keep Firelink running quietly in the menu bar when no windows are open.
  - Automatically restore the Dock icon and active download badge whenever you open the main window or a Properties window, and start directly in the menu bar on hidden login startup.
  - Prevent accidentally disabling the menu bar icon while menu-bar-only mode is active.

### Improvements

- **Steadier, faster segmented downloads:** Improved Aria2 segment stealing and connection pooling so HTTP/HTTPS transfers keep using your configured connections through completion, with smarter slow-speed and dropped-connection recovery.
- **Faster app quit and tray shutdown:** Cancel background helper tasks immediately on exit, skip unnecessary shutdown writes when idle, and prevent background update downloads from delaying quit.
- **Polished Add window, notifications, and accessibility:** Keep partially failed entries visible in the Add window for retry, use non-blocking confirmation dialogs with keyboard focus and `Escape` support, cap notification toasts cleanly, and use platform-neutral folder wording on Linux and Windows.
- **Updated dependencies and Rust 2024 baseline:** Upgraded Vite, Lucide, Zustand, i18next, Tokio, and other packages, migrated the desktop backend to Rust edition 2024, and refreshed bundled macOS Aria2 runtime libraries.

### Fixes

- **Cross-distro Linux Aria2 startup and TLS certificates** (addressing [#49](https://github.com/nimbold/Firelink/issues/49)): Built Linux `aria2c` with self-contained OpenSSL providers (fixing `OSSL_PROVIDER_load 'legacy' failed` crashes on Fedora and other non-Ubuntu distributions), automatically discover host system CA certificates across Fedora/RHEL, openSUSE, Arch, and Debian/Ubuntu, and surface permanent engine startup errors immediately instead of leaving downloads stuck in **Queued**.
- **Linux WebKitGTK blank window prevention** (addressing [#49](https://github.com/nimbold/Firelink/issues/49)): Switched Linux's default rendering transport to WebKitGTK shared memory (`WEBKIT_DMABUF_RENDERER_FORCE_SHM=1`) for better compatibility with WebKitGTK 2.44–2.52, exit unhealthy blank windows cleanly instead of hiding them to the tray, and documented Fontconfig cache recovery in the README.
- **Smoother in-app updates across platforms:** Improved Windows NSIS update handoff and exit handling, cleaned up stale staged installers and portable swap folders on startup, prevented restarts from `1.6.0–1.6.2` from replaying old launch arguments, and isolated Linux AppImage launcher paths during updates.
- **Queue, scheduler, and browser handoff reliability:** Fixed shutdown, resume, pause, and deletion races in the download queue, stabilized scheduled stop actions and post-queue countdown cancellation, fixed hidden-window extension wake deadlocks, and improved redirect cookie retries and completed-torrent duplicate checks.

### Compatibility

- Use the [latest Firelink Companion (`2.2.10`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.3`.

## [1.6.2] - 2026-12-20

Update directly in-app from Firelink 1.6.1. This release adds Linux AppImage update metadata and `.zsync` support, prevents blank Linux WebKitGTK windows with automatic renderer recovery, and hardens transfer reliability, browser handoffs, and in-app updates.

### New features

- **Linux AppImage update metadata and `.zsync` support** (addressing [#50](https://github.com/nimbold/Firelink/issues/50))
  - Embed standard `X-AppImage-*` desktop metadata (with build-time version info) and update information directly inside the Linux AppImage so AppImage managers such as AppManager and AppImageUpdate can detect new releases automatically.
  - Publish a verified `.AppImage.zsync` file alongside every Linux release for faster delta updates.
  - Sanitize stale launcher environment paths and verify the target AppImage file before replacing and restarting after an update.

### Improvements

- **More reliable window and tray lifecycle:** Preserve the last valid window size across restarts and handle window reloads, listener cleanup, and tray shutdowns more cleanly.
- **Updated dependencies and cleaner codebase:** Refreshed TypeScript, Vite, i18next, Lucide, and Rust dependencies, strengthened engine source archive verification, and removed unused code and orphaned translation keys.

### Fixes

- **Linux blank window prevention and renderer recovery** (addressing [#49](https://github.com/nimbold/Firelink/issues/49)): Default Linux launches to a safer WebKitGTK buffer mode (while still respecting explicit `WEBKIT_DISABLE_DMABUF_RENDERER` and `WEBKIT_DISABLE_COMPOSITING_MODE` overrides), detect stalled or blank Main and Properties windows after startup, preserve pending changes, and offer a localized recovery prompt.
- **Transfer ownership and queue consistency:** Keep retries, torrent moves, file replacements, and late completion events tied to the active transfer, restore Usenet progress cleanly, and retire outdated scheduled stop tasks across restarts.
- **Media, Torrent, and browser handoff reliability:** Bound media retries, limit public tracker fallback to trackerless magnet links, keep browser and deep-link handoffs ready across reloads or hidden startups, and protect saved settings if a settings file fails to load.
- **Safer in-app updates and engine installs:** Wake minimized windows to save state before updating, release the macOS single-instance lock before relaunching, validate ZIP archive limits before applying portable updates or installing NZBGet, and prevent cancelled or stale NZBGet installs from overwriting an active engine.

### Compatibility

- Use the [latest Firelink Companion (`2.2.9`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.2`.

## [1.6.1] - 2026-12-15

Update directly in-app from Firelink 1.6.0. This release brings optional Usenet (NZBGet) support, reusable download groups, macOS Safari extension preview support, much smaller app packages, and faster media and Torrent transfers.

### New features

- **Optional Usenet support with NZBGet** *(from Reddit community requests)*
  - Install and manage a verified NZBGet engine on demand directly from **Settings → Engine → Usenet downloads**, or install from a verified local ZIP.
  - Connect to an existing NZBGet server you already run and send `.nzb` files from Firelink.
  - Queue, pause, resume, redownload, and cancel multi-file Usenet jobs alongside your regular downloads.
  - Route engine downloads and updates through your configured proxy, with independent options to uninstall, forget saved passwords, or clear settings.
- **Reusable download groups** *(from Reddit community requests)*
  - Create named download groups with their own default destination folder in the Add window.
  - Assign existing downloads to a group from the download list while keeping each transfer in its own queue.
  - Reuse saved groups for future batches without affecting existing files or schedules.
- **Safari extension preview support (macOS)** *(from Reddit community requests)*
  - Pair with the new macOS Safari preview of [Firelink Companion](https://github.com/nimbold/Firelink-Extension#safari-installation-macos-preview) over signed local handoffs.
  - Send direct download links, media pages, selected links, magnets, and `.torrent` links straight to Firelink's Add window.
- **Start seeding completed torrents**
  - Resume seeding any completed torrent from the download list context menu or the Properties window without redownloading files.
  - Automatically apply your configured seeding ratio and time targets while keeping downloaded files and metadata intact.

### Improvements

- **Much smaller app packages (under 50 MB):** Switched the bundled JS runtime from Deno to QuickJS-ng, slimmed down bundled FFmpeg and macOS Python runtimes, removed debug data from shipped Aria2 builds, and used native CJK fonts.
- **Faster media downloads and better site support:** Reuse cached video metadata when starting a download, use an installed system JS runtime (Deno, Bun, or Node) when available with bundled QuickJS-ng as fallback, and improved handling for Zoom, RedGIFs, Vimeo, and authenticated Google Drive downloads *(from Reddit community requests)*.
- **Faster, gentler BitTorrent transfers:** Raised default peer and cache limits for higher speeds, reduced SSD wear by skipping unnecessary preallocation and redundant hash checks, and auto-restarted Aria2 if it exits unexpectedly.
- **Clearer in-app update review:** Unified update notices across startup, Settings, and the sidebar, and now show release notes for every skipped version between your installed version and the latest release.
- **SOCKS5 proxy routing for direct downloads:** Route direct downloads through SOCKS5 proxies while preserving explicitly configured proxy endpoints *(from Reddit community requests)*.
- **macOS window shortcut:** `Cmd+W` now closes only the focused window while `Cmd+Q` quits Firelink *(from Reddit community requests)*.
- **Updated engines and dependencies:** Refreshed bundled `yt-dlp` (`2026.12.12`), Tauri, SQLite, and application dependencies, and strengthened cross-platform macOS, Windows, and Linux package verification.

### Fixes

- **No more window theme flash:** Eliminated the brief light/dark flash when opening the Main and Properties windows, waited until the first Properties frame is ready before showing it, and fixed a crash when opening Properties.
- **More reliable Torrent startup and file moves:** Prevented first-run magnet link collisions while Aria2 is starting or probing metadata, preserved file selections and `.aria2` control files when relocating torrent data, and prevented moved files from overwriting unrelated files.
- **Safer resume, cleanup, and scheduled shutdowns:** Preserved checkpoint piece sizes when resuming normal transfers, kept cleanup and replacement actions scoped to the right transfer, and made scheduled shutdowns and macOS tray exits more reliable.
- **Linux `.deb` updater detection:** Fixed the in-app updater mistakenly treating leftover config files from an uninstalled `.deb` package as an active `.deb` installation.

### Compatibility

- Use the [latest Firelink Companion (`2.2.8`)](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink `1.6.1`.

## [1.6.0] - 2026-12-07

Update Firelink directly inside the app across macOS, Windows, and Linux, enjoy steadier segmented downloads with dynamic segment stealing, and start or quit from the tray faster.

### New features

- **In-app auto-updater** (addressing [#25](https://github.com/nimbold/Firelink/issues/25))
  - Check for updates automatically or from **Settings -> About** with a guided update modal, progress steps, and release notes preview.
  - Cryptographically verify every update payload and fallback package with Ed25519 signatures before applying.
  - Keep active downloads running while updates download and verify, then safely pause/drain transfers, flush settings and queue state, and back up your database before installing.
  - **Platform notes:**
    - **macOS (Apple silicon):** Automatic in-app update and restart when installed in a writable folder (such as `Applications`); downloads and opens a verified `.dmg` if launched from a read-only or translocated volume.
    - **Windows (NSIS installer):** Automatic in-app download, verification, and installer launch.
    - **Windows (Portable ZIP):** Automatic manifest-scoped in-place update with rollback protection (keeping `data/` and any unrelated files intact); falls back to a verified ZIP download on read-only locations.
    - **Linux (AppImage):** Automatic atomic in-place AppImage replacement and restart when writable.
    - **Linux (`.deb` / `.rpm`):** Verified background package download that automatically pauses active transfers, backs up your database, and opens your system package installer.
    - *Note for existing users:* Because `1.6.0` is the first release with the embedded updater signing key, users upgrading from `1.5.3` or earlier will perform one final manual install; future updates from `1.6.0` onward will be automatic.

### Improvements

- Add dynamic segment stealing and finer 256 KiB splitting for steadier, faster HTTP downloads as transfers near completion.
- Speed up app startup and tray quit with a frontend readiness handshake, bounded shutdown barriers, and non-blocking cleanup.
- Refresh bundled engines (`yt-dlp 2026.12.06`, `FFmpeg 9.1`) and application dependencies.
- Surface file allocation state more reliably, prevent progress bar regressions on multi-track media and verifying torrents, and polish cross-platform tray menus.

### Fixes

- Improve magnet link handling, referer and cookie isolation, start-now persistence, and Windows UNC `.torrent` path support in the Add window.
- Copy legacy `.torrent` files cleanly during session migration and keep queue concurrency limits, dispatch holds, and scheduled start, stop, and post-queue actions reliable.
- Restore per-transfer network target policy registration and reject malformed zero piece-length torrents in bundled Aria2.

### Compatibility

- Use the [latest Firelink Companion](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension). Firelink 1.6.0 pairs with [Companion 2.2.7](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.7), which improves media discovery, context-menu downloads, and browser-local Torrent handoffs.

## [1.5.3] - 2026-12-05

Find downloads and log entries faster, drop links or Torrent files into Firelink, and manage several transfers at once. This release also improves transfer recovery, queue scheduling, and startup and shutdown.

### New features

- **Search downloads and logs**
  - Press **Cmd/Ctrl+F** in the download table or Logs to jump to search.
  - Use several search terms to narrow the download list. Logs shows matching entries and updates the result count as you type.
- **Bulk-action toolbar**
  - Select multiple downloads to show **Resume**, **Pause**, and **Remove Selected**.
  - See which actions are available for the current selection.
- **Drag and drop into Add Downloads**
  - Drop a local `.torrent` file, a URL, or text containing URLs into Firelink.
  - Review the detected downloads and choose their destinations before starting or queueing them.
- **Keyboard shortcuts**
  - Use **Cmd/Ctrl+N** for Add Downloads, **Cmd/Ctrl+,** for Settings, and **Cmd/Ctrl+B** to toggle the sidebar.
  - Use **Cmd/Ctrl+I** to open the selected download’s Properties.

### Improvements

- Keep download speeds steadier, particularly when only a few segments remain. Recover more reliably from timeouts, server throttling, broken range responses, and connection or DNS problems.
- Improve Torrent peer discovery when bootstrap servers or trackers fail. Try alternate media formats and retry interrupted fragments when a media download cannot continue normally.
- Make the download list more responsive during active transfers and reduce background engine traffic when idle. Start and quit from the tray faster.
- Make the download table, menus, icon buttons, and progress indicators easier to use with a screen reader. Announce fewer repetitive status updates.
- Group project links and app information in the Settings About panel. Keep the sidebar footer focused on Settings.
- Check for updates through the configured proxy and keep proxy credentials out of update errors.
- Update bundled FFmpeg builds for Windows and Linux and refresh application dependencies. Strengthen package and transfer checks across platforms, including Windows build verification and Linux engine compatibility.
- Document the MSYS2 UCRT64 steps for building Firelink on Windows, following the [Windows build feedback in #47](https://github.com/nimbold/Firelink/issues/47#issuecomment-7130970349).

### Fixes

- Preserve queue order during startup and keep scheduled starts, stops, and power actions in sync after schedule changes. This improves queued-start reliability related to the symptoms reported in [#45](https://github.com/nimbold/Firelink/issues/45).
- Keep download progress and terminal states consistent through restarts, shutdown, and overlapping start or stop actions. Keep partial-file cleanup scoped to the intended download.
- Keep file allocation from being treated as a stalled transfer and report allocation more accurately when using an engine without Firelink’s enhanced telemetry.
- Prevent the Add window from staying busy after failed metadata work. Keep newer input and playlist changes in control, and avoid stealing focus when a browser media update arrives.
- Keep magnet downloads inside the selected destination on Windows and reject invalid control characters in filenames and proxy settings.
- Preserve portable session data and make older session databases safer to import. Improve localized Torrent network messages.

### Compatibility

- Use the [latest Firelink Companion](https://github.com/nimbold/Firelink-Extension/releases/latest) from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension). Firelink 1.5.3 is paired with [Companion 2.2.6](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.6), which improves startup capture, media handoff, and temporary tab cleanup.

## [1.5.2] - 2026-11-24

This patch release fixes stuck download removals, updates bundled media engines and dependencies, and strengthens cross-platform release packaging.

### Improvements

- Update bundled yt-dlp (2026.11.23) and Windows/Linux FFmpeg builds, along with application dependencies.
- Strengthen cross-platform release packaging, Linux AppImage repacking, and automated checks.

### Fixes

- Fix downloads getting stuck in the list when **Delete file** fails on a pre-existing file, so removing or deleting the entry succeeds once the file is gone from disk, addressing [#47](https://github.com/nimbold/Firelink/issues/47).
- Allow retrying or switching between **Delete file** and **Remove** from the list after a failed removal, including via the context menu and keyboard, instead of locking the item across restarts.
- Keep list-only removals from blocking later file deletions, match media filenames case-insensitively on Windows and macOS, and prevent bulk actions from acting on items currently being removed.

### Compatibility

- Use the latest [Firelink Companion 2.2.5](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.5) release from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink 1.5.2.

## [1.5.1] - 2026-11-23

This release adds multi-mirror segmented downloading, updates bundled engines and dependencies, and hardens download startup, recovery, and browser handoffs.

### Additions

- Donate button

### New features

- **Multi-mirror segmented downloads** (addressing [#46](https://github.com/nimbold/Firelink/issues/46))
  - Distribute file segments across all active mirrors simultaneously instead of converging on a single mirror, while keeping fastest-mirror adaptive mode available as an option.
  - Check primary and mirror URLs in parallel before starting so unreachable, broken, or non-range mirrors are excluded when healthy sources are available.
  - Add and validate mirror URLs for single-file downloads in the Add window with a live mirror count indicator.
  - Edit or clear mirror URLs on existing downloads from the Properties window.

### Improvements

- Improve Add-window review and HTTP metadata fallback while preserving magnet and playlist routing.
- Refine the About panel layout and localized copy across all supported languages.
- Update bundled yt-dlp, Deno, FFmpeg, and application dependencies.
- Strengthen database handling and chronological log ordering.

### Fixes

- Harden queue, scheduler, and Aria2 startup and shutdown recovery, and show measured file allocation progress.
- Preserve split-track media progress, resume Torrent seeding from verified data, and keep accepted browser media handoffs intact across startup retries.
- Terminate orphaned yt-dlp process groups cleanly when media jobs are canceled or dropped.
- Preserve retained archives on cancellation, fix bulk-resume error handling, and protect Windows file-lock retries.
- Preserve browser pairing credentials if a keychain read is denied or migration cleanup fails.
- Prevent stale language changes when loading settings.

### Compatibility

- Use the latest [Firelink Companion 2.2.4](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.4) release from the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension) with Firelink 1.5.1.

## [1.5.0] - 2026-10-20

This release adds browser-discovered media downloads, custom browser cookie profiles, and start-at-login, with broader improvements to download recovery and release reliability.

### New features

- **Browser media discovery and handoff**
  - Find supported video streams on browser pages, including embedded players, and send the page to Firelink's Add window for review.
  - Review available formats before starting or queueing the download; direct HLS, DASH, and Smooth Streaming manifest links are also supported.
  - Keep the handoff connected to the correct page and the latest player stream.
- **Custom browser profile folders for media cookies**
  - Choose a separate profile folder for each browser, including custom locations such as Opera GX, addressing the profile mismatch reported in [#44](https://github.com/nimbold/Firelink/issues/44).
  - Use the selected profile for media details, playlists, and downloads; Netscape cookie files remain available.
- **Start Firelink at login**
  - Enable automatic startup from Settings on macOS, Windows, and Linux.
  - Login launches can stay in the tray until you open the main window.

### Improvements

- Keep downloads and queue work more reliable across restarts, retries, pause/resume races, and app shutdown.
- Keep browser captures pending until Firelink is ready and recover safe handoffs after a restart.
- Improve media authentication recovery when a browser cookie database is unavailable.
- Make Linux package creation and release checks more dependable.

### Fixes

- Address the status-bar clipping, sidebar flashing or shifting, and Speed Limiter save problems reported in [#42](https://github.com/nimbold/Firelink/issues/42).
- Restore paused media progress after relaunch and stop the Add window from repeating save-folder prompts.
- Reject Torrent files with a zero piece length without interrupting other active transfers.
- Preserve the final download state when app shutdown or a missed completion event races with other actions.

### Compatibility

- Use [Firelink Companion 2.2.3](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.3) with Firelink 1.5.0. The extension is maintained in the [Firelink-Extension repository](https://github.com/nimbold/Firelink-Extension).

## [1.4.2] - 2026-09-08

This is the stable follow-up to the 1.4.0 pre-release and includes all work since 1.3.1. It is a major release focused on built-in Torrents, clearer transfer controls, safer recovery, and better browser and VPN support.

### New features

- **BitTorrent downloads and browser handoff**
  - Add `.torrent` files and magnet links from the Add window, file associations, `magnet:` links, and Firelink Companion.
  - Review remote metadata before queueing; choose files and priorities, allocate or preallocate data, verify existing files, remove unselected files safely, and add per-file web seeds.
  - Configure trackers and exclusions, tracker timing, DHT/IPv6/PEX/LPD discovery, encryption, peer limits, network identity, and resource limits.
  - See per-file and piece progress, availability, peers, seeders, info hash, and upload activity.
  - Set upload and seeding limits, seed time or ratio, stop timeout, concurrent seed slots, and move Torrent data.
  - Manage Torrents in a dedicated category with pause, resume, retry, redownload, and safe cleanup.
  - Send browser magnets, direct `.torrent` links, and browser-local Torrent attachments to the Add window for review.
- **Download and Torrent Properties windows**
  - Open a selected download in its own window with overview, transfer, and advanced controls.
  - Use Torrent tabs for file selection, trackers, peers, options, and live diagnostics.
  - Change supported transfer, Torrent, seeding, verification, allocation, and encryption settings while work is active.
  - Inspect exact progress, allocation, destinations, resume failures, and diagnostics; copy long URLs or paths and export magnet links.
  - Keep the Properties window size during the session while theme and locale follow the app.
- **Adaptive mirror selection**
  - Optionally choose among mirrors using recent transfer performance; history remains private on this device.
- **Transfer and layout visibility**
  - See when a normal download is allocating its destination.
  - Remember the main-window size and position and the Folders collapse preference between launches.

### Improvements

- Make normal downloads recover more reliably across restarts, redirects, retries, resumed transfers, missing credentials, and connection slowdowns.
- Improve media recovery and resume behavior, preserve exact final progress, and restore adaptive YouTube formats after interruptions, addressing [#36](https://github.com/nimbold/Firelink/issues/36).
- Keep browser and deep-link inputs in order; make magnet clipboard handoffs and Add-window destination and metadata validation clearer.
- Make the download table, sidebar, Add window, Settings, RTL keyboard navigation, and accessibility behavior more usable at narrow window sizes.
- Document the macOS first-launch security warning and safe approval steps after the report in [#34](https://github.com/nimbold/Firelink/issues/34).
- Refresh bundled engines and dependencies, resume interrupted engine downloads safely, and strengthen cross-platform package and release verification.

### Fixes

- Fix the Windows 1.4.0 startup failure, focus recursion, and Properties-window deadlock reported in [#37](https://github.com/nimbold/Firelink/issues/37) and [#41](https://github.com/nimbold/Firelink/issues/41).
- Fix immediate download failures after the Add window showed **Ready** when a VPN or TUN's DNS path could not reach its servers; retry through the system resolver for affected transfers, addressing [#35](https://github.com/nimbold/Firelink/issues/35).
- Fix false **Unsafe URL** failures under V2RayN, Proxifier, and other TUN or proxy setups by letting hostname lookups follow the active network route while continuing to block literal local and private targets, addressing [#38](https://github.com/nimbold/Firelink/issues/38).
- Protect persisted downloads during startup and recover schema-v3 records instead of wiping or losing them.
- Prevent stale or duplicate pause, resume, retry, completion, and removal actions from reviving items, misreporting progress, or leaving queue ownership behind.
- Make replacements and cleanup safe when downloads are queued, retried, canceled, paused, completed, or removed, including multi-file assets.
- Prevent browser capture races from duplicating a download, resuming it too early, or applying cleanup to the wrong item.
- Fix network and Settings panel overlap plus Windows frame, shadow, focus, and cross-platform control issues.
- Restore edited-download credentials without stale keychain conflicts.

### Compatibility

- Use [Firelink Companion `2.2.2`](https://github.com/nimbold/Firelink-Extension/releases/tag/v2.2.2), or the [latest Companion release](https://github.com/nimbold/Firelink-Extension/releases/latest), with Firelink `1.4.2`. Install it directly from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/firelink-companion/kflenjkpdoamjkalhfcllhflgahledbc); the public listing completes the Edge distribution work requested in [#39](https://github.com/nimbold/Firelink/issues/39).

## [1.3.1] - 2026-07-30

This hotfix improves filename handling, localized display details, and release reliability across platforms.

### Fixes

- Prevent filename errors for long downloads and Windows-reserved names such as `CON` and `COM1`. Names are shortened safely while keeping their file extensions, addressing [#29](https://github.com/nimbold/Firelink/issues/29).
- Correct Persian date formatting in affected settings and timezone cases, while preserving Hebrew locale formatting.
- Fix remaining light-theme overlay and contrast details reported with the broader appearance and localization work in [#31](https://github.com/nimbold/Firelink/issues/31).

### Improvements

- Make Linux AppImage packaging more reliable and avoid compiling the same Rust release binary twice.
- Strengthen cross-platform release checks so Windows and Linux test builds handle macOS-only code correctly.

### Compatibility

- Firelink Companion `2.1.0` remains the current compatible extension. No extension update is required for this hotfix; use the [latest Companion release](https://github.com/nimbold/Firelink-Extension/releases/latest).

## [1.3.0] - 2026-07-29

This release focuses on smoother queue control, a more comfortable interface, and safer recovery when downloads or browser handoffs are interrupted.

### New features

- **Live speed limits and connection controls** can be adjusted while a download is active.
- **Queue reordering and bulk actions** are easier to use, with paused downloads kept behind work that is ready to run.
- **Appearance preferences** now include a Windows 11-style option, sidebar-aware window controls, curated fonts for supported languages, and optional localized calendar dates. These improvements respond to [#31](https://github.com/nimbold/Firelink/issues/31).
- **Firelink Companion `2.1.0`** is included in the `Extensions/Browser` submodule. Get the latest extension from the [Firelink-Extension releases](https://github.com/nimbold/Firelink-Extension/releases/latest).

### Improvements

- Resume, retry, pause, and redownload actions now recover more reliably when an earlier attempt has disappeared or a background event arrives late, addressing the failed-resume report in [#28](https://github.com/nimbold/Firelink/issues/28).
- Browser captures recover more safely when Firelink is starting, the extension restarts, or capture settings change during handoff. Captures remain in the Add window for review.
- macOS minimize and Dock, Spotlight, and Raycast reopen behavior are more consistent, addressing [#30](https://github.com/nimbold/Firelink/issues/30).
- The downloads table stays readable at narrow widths: row actions remain contained, columns resize consistently, and controls no longer cover Date Added text, addressing [#32](https://github.com/nimbold/Firelink/issues/32).
- Add-window metadata, duplicate resolution, playlist selection, floating menus, page navigation, and table interactions provide clearer feedback and better keyboard behavior.
- Startup consent and keychain access are more predictable, with clearer permission feedback and safer modal focus.

### Fixes

- Prevent stale pause, resume, retry, completion, and remove actions from reviving a download, reporting the wrong result, or leaving a row stuck in a misleading state.
- Keep queue limits, connection recovery, missing completion events, and retry cleanup from leaving downloads stranded or exceeding the user’s settings.
- Keep paused work behind pending downloads and make queue controls behave correctly when several actions happen close together.
- Automatically shorten media filenames that exceed the cross-platform per-file-name limit, addressing [#29](https://github.com/nimbold/Firelink/issues/29).
- Refresh dependencies and bundled engines, and strengthen release, package, portable-mode, and cross-platform verification.

## [1.2.0] - 2026-07-22

This release makes everyday download management easier to organize, review, and trust across the desktop app and browser extension.

### New features

- **Localized desktop interface** for Persian, Hebrew, Russian, Ukrainian, and Simplified Chinese, responding to the Chinese-language request in [#17](https://github.com/nimbold/Firelink/issues/17). These translations are currently produced with help from LLMs and need user review; please report corrections so they can improve.
- **Customizable download table** with selectable columns, drag-to-reorder controls, sorting, clearer size alignment, and better bulk actions.
- **Optional batch folders** for multi-link downloads, addressing [#27](https://github.com/nimbold/Firelink/issues/27). Firelink can suggest an editable folder name from the page title or common filename while keeping the existing category-based behavior as the default.
- **Remember the last Add-window directory**, with an opt-in setting so users remain in control of where it applies, addressing [#23](https://github.com/nimbold/Firelink/issues/23).
- **Per-download connection controls** for normal and media transfers, with the active aria2 connection count shown in the download table. This also follows the connection-setting report in [#20](https://github.com/nimbold/Firelink/issues/20).
- **Latest Firelink Companion 2.0.6** in the `Extensions/Browser` submodule, including selected-link batch context and safer automatic capture recovery.

### Improvements

- Make pause, resume, retry, remove, redownload, queue, scheduler, and settings actions safer when several operations overlap or background events arrive late.
- Reuse unfinished downloads when their filenames match, addressing [#26](https://github.com/nimbold/Firelink/issues/26), while reducing the chance of stale state creating duplicate or misleading rows.
- Improve first-open navigation, lazy page loading, table layout, drag interactions, sorting, and window-control placement.
- Improve RTL behavior while keeping the download table's physical file columns readable.
- Handle locked browser cookie databases more gracefully and keep browser metadata and authenticated captures on the correct path, addressing the media reports in [#22](https://github.com/nimbold/Firelink/issues/22) and [#24](https://github.com/nimbold/Firelink/issues/24).
- Enforce startup consent before accessing saved credentials and make keychain-related startup behavior more predictable.
- Refresh dependencies and bundled engines, and strengthen checks for macOS, Windows portable, Linux packages, release assets, and release version identity.
- Refine localized wording, including Persian status labels.

### Fixes

- Prevent stale lifecycle work, duplicate terminal events, and overlapping controls from deleting, reviving, or leaving the wrong download in a misleading state.
- Keep missed completion events and connection-limit updates from leaving a finished or active download visually stuck.
- Bound backend connection counts so user-selected limits are respected instead of allowing overlapping settings to exceed them.
- Keep extension handoffs in the Add window and make selected-link batches retain their page context for folder suggestions.

## [1.1.1] - 2026-07-17

This patch release focuses on transfer reliability, browser captures, and easier download control.

### New
- Add YouTube playlist downloads with smoother queueing and scrolling for large playlists.
- Add live per-download connection controls, clipboard capture for the Add window, and byte-level progress updates.

### Improved
- Recover slow or stalled transfers more reliably and apply connection defaults consistently, addressing [#19](https://github.com/nimbold/Firelink/issues/19) and [#20](https://github.com/nimbold/Firelink/issues/20).
- Make pause, resume, retry, cancel, remove, and completion handling more consistent when actions or background events overlap.
- Improve playlist state, media size estimates, and large-list performance.
- Keep clipboard, browser, and deep-link handoffs behind the startup consent explanation, and make that boundary clearer.
- Refresh bundled engines and dependencies while strengthening cross-platform package and diagnostic checks.

### Fixed
- Fix Gmail and other authenticated browser downloads that could lose their filename or save a sign-in page after a redirect, including Chrome Incognito, addressing [#21](https://github.com/nimbold/Firelink/issues/21).
- Keep browser-capture metadata, cookies, and destinations tied to the correct download through redirects.
- Prevent invalid URLs, late download events, stale progress, and abandoned media work from creating misleading rows or leftover temporary files.
- Keep sensitive local paths, credentials, and persisted records protected in errors, diagnostics, and download state.

## [1.1.0] - 2026-07-15

This is a stability-focused release with safer downloads, browser handoffs, settings, and cross-platform packages.

### New
- Add a secure Windows portable ZIP, addressing the portable-version request in [#15](https://github.com/nimbold/Firelink/issues/15). Settings, queues, logs, and WebView data stay with the portable folder, while saved site passwords remain protected in Windows Credential Manager.

### Improved
- Make pause, resume, retry, remove, redownload, and queue actions reliable when several operations happen close together. Downloads now recover their state more consistently instead of restarting unexpectedly or appearing stuck after completion.
- Make browser captures and the Add window safer and more dependable. Captured cookies are no longer sent to metadata checks unless authentication is actually needed, while ordinary downloads still keep the browser session they need. This resolves the fallback error reported in [#16](https://github.com/nimbold/Firelink/issues/16).
- Improve settings and startup behavior: speed-limit units stay consistent, saved settings are handled more safely, and credential-store access waits until it is needed.
- Improve browser handoff safety with stronger local request, replay, path, and credential checks.
- Strengthen macOS, Windows, and Linux release verification, refresh the bundled FFmpeg payload, and make package and diagnostic checks more reliable.

### Fixed
- Prevent late or duplicate background events from bringing back downloads after a newer pause, remove, or edit action has already won.
- Reconcile completed downloads even when a background completion event is missed, so finished files do not remain visually stuck at the end of the transfer.
- Decode URL-derived filenames so links containing encoded characters such as `%20` produce readable names, addressing [#18](https://github.com/nimbold/Firelink/issues/18).
- Keep local paths, usernames, credentials, and other sensitive values out of errors and diagnostic output where they are not needed.

## [1.0.4] - 2026-07-12

### New
- Automatically fill the Add window with valid links from the clipboard when you choose **Add link**, addressing [#10](https://github.com/nimbold/Firelink/issues/10).
- Add a persistent, accessible collapse control for the **Folders** section so the sidebar can stay tidy, addressing [#13](https://github.com/nimbold/Firelink/issues/13).
- Add verified Linux `.deb` and `.rpm` packages alongside the portable AppImage, completing the Linux packaging request in [#3](https://github.com/nimbold/Firelink/issues/3).

### Improved
- Make queue actions safer: rapid clicks no longer open item properties by accident, and replacing an existing download preserves resumable progress instead of starting from zero, addressing [#11](https://github.com/nimbold/Firelink/issues/11) and [#12](https://github.com/nimbold/Firelink/issues/12).
- Improve browser-captured batches so each link keeps its own metadata, headers, cookies, and destination instead of sharing stale request details.
- Make media downloads more reliable with custom or system proxies, clearer metadata errors, more accurate quality choices, and steadier retry, speed, ETA, and progress updates, continuing the work reported in [#5](https://github.com/nimbold/Firelink/issues/5) and [#8](https://github.com/nimbold/Firelink/issues/8).
- Keep the Logs view responsive while it is open and redact local paths and usernames from diagnostic output before it is shown or exported.
- Keep dialogs and controls clear of macOS, Windows, and Linux window controls, and strengthen pause, resume, retry, and removal behavior during rapid actions.
- Clarify incomplete-download handling: aria2 sidecar files show when a download is unfinished, preserve resume information, and are removed after completion, addressing [#14](https://github.com/nimbold/Firelink/issues/14).

### Fixed
- Prevent stale background queue work from resurrecting, duplicating, or restarting downloads after a newer pause, remove, or edit action wins.
- Keep explicit media requests on Firelink's configured browser-cookie source instead of forwarding raw browser cookies, while preserving the browser session for ordinary captured downloads.
- Make final HTTP errors visible during metadata requests and prevent internal retry limits from multiplying unexpectedly.

## [1.0.3] - 2026-07-09

### Improved
- Refresh bundled Deno to 2.9.2 and update the TypeScript build toolchain used by the desktop app.
- Keep release publishing aligned with the changelog so tag builds publish GitHub release notes automatically after the platform builds pass.

### Fixed
- Fix YouTube and other yt-dlp downloads that appeared stuck at 0% even while the transfer was active, addressing the progress problem reported around [#8](https://github.com/nimbold/Firelink/issues/8).
- Improve media download speed and ETA updates so short stalls no longer make the main list look frozen or misleading.
- Keep media progress sizes from replacing the final file size until the completed file is actually known.

## [1.0.2] - 2026-07-08

### New
- Add explicit **Fetch media** actions for Firelink Companion so video and audio pages can be sent to Firelink from the extension popup or page context menu.
- Add a Chromium extension install path in Firelink's Integrations settings and release documentation, addressing the Chromium support request in [#4](https://github.com/nimbold/Firelink/issues/4).

### Improved
- Improve YouTube and social-media download handling with better proxy support, cleaner diagnostics, safer log redaction, and more reliable metadata fetching based on reports in [#5](https://github.com/nimbold/Firelink/issues/5) and [#8](https://github.com/nimbold/Firelink/issues/8).
- Let category subfolders be disabled so files can save directly into a base download folder, addressing [#6](https://github.com/nimbold/Firelink/issues/6).
- Refresh bundled media engines and release tooling for the current cross-platform desktop builds.
- Strengthen release packaging checks for macOS, Windows, and Linux, including macOS ad-hoc signing verification and Windows installer icon handling.

### Fixed
- Fix YouTube downloads that failed when Chrome's cookie database could not be copied by retrying public media without browser cookies, addressing [#7](https://github.com/nimbold/Firelink/issues/7).
- Fix the hidden-sidebar trap on Settings and other pages so the sidebar can always be shown again, addressing [#9](https://github.com/nimbold/Firelink/issues/9).
- Fix Windows proxy detection so system proxy schemes are preserved for metadata and media requests, addressing [#5](https://github.com/nimbold/Firelink/issues/5).
- Fix captured and auto-captured browser links so they always route through Firelink's Add window before reaching the download list.
- Fix media downloads after a metadata fallback so pages without selectable preview formats can still let yt-dlp choose the best downloadable file instead of crashing.
- Fix media cleanup and retry paths so failed, canceled, or retried media downloads leave fewer stale temporary files behind.

## [1.0.1] - 2026-07-04

### Fixed
- Fix custom window controls on Windows and Linux so close, minimize, and maximize work in packaged builds.

## [1.0.0] - 2026-07-04

### Highlights
- Firelink is now a cross-platform desktop download manager built with Rust, Tauri, React, and TypeScript.
- macOS, Windows, and Linux release builds are prepared through native GitHub Actions runners.
- The older macOS-only Swift app has been removed from the active product and replaced by the new desktop app.

### New
- Add full browser-to-desktop integration through Firelink Companion, including signed local requests, desktop identity checks, and automatic-capture protection.
- Add a complete Add window for links captured from the browser, pasted manually, or extracted from media pages.
- Add segmented direct downloads, media downloads, queue controls, scheduling, speed limits, and duplicate handling.
- Add persistent downloads, categories, save-location settings, site logins, and safe redownload behavior.
- Add native tray controls, notifications, completion sounds, sleep prevention, file reveal/open/trash actions, and OS keychain support where available.
- Add built-in diagnostics for media engines, app logs, packaged-engine validation, and release smoke checks.

### Improved
- Rework the main window, settings, logs, Add window, download list, toasts, context menus, and table interactions for the new desktop interface.
- Improve media extraction with better YouTube metadata loading, format filtering, size estimates, output names, progress, retries, and cleanup.
- Improve download reliability on rate-limited servers, servers with broken range support, interrupted app sessions, and queue-concurrency changes.
- Improve extension captures so browser downloads are resumed unless Firelink confirms the handoff.
- Improve cross-platform packaging by bundling target-specific aria2, yt-dlp, FFmpeg, and Deno payloads.
- Improve privacy by avoiding startup keychain prompts, redacting secrets from local persistence, and narrowing when browser cookies are forwarded.

### Fixed
- Fix stuck queued/downloading/completed states, stale aria2 dispatches, queue shrink behavior, retry caps, scheduler actions, and post-queue system actions.
- Fix many Windows, Linux, and macOS packaging issues, including hidden helper consoles, AppImage engine handling, installer validation, and smoke-test timing.
- Fix media child-process cleanup so paused, canceled, failed, or removed downloads do not leave stray processes or partial files behind.
- Fix UI hangs, overflow, sorting, selection, animation, and contrast issues across the main list, Add window, settings, and log viewer.
- Fix security issues around local server authentication, request signing, replay protection, private IP metadata checks, path ownership, header sanitization, and command execution boundaries.

### Notes
- This is a major release from `0.7.3`. Older Firelink Companion builds are not compatible with every 1.0 capture path; update the extension together with the desktop app.
- macOS builds are unsigned and not notarized. Windows builds are unsigned. See [RELEASE.md](RELEASE.md) for distribution details.

## [0.7.3] - 2026-06-11

### New Features & Improvements
- Add Deno to about credits and engines list.
- Enhance speed and ETA display logic during pause and drop.
- Accumulate track sizes to present a unified overall progress bar.

### Fixes
- Resolve unknown speed flickering and ultra-wide high-resolution detection.
- Emit distinct status messages for individual tracks during download.
- Pad overall progress total for first track to prevent 100% snapback.

## [0.7.2] - 2026-06-11

### Fixed
- Prevented yt-dlp and JavaScript child processes from keeping metadata fetches or canceled downloads alive indefinitely.
- Replaced the repeatedly extracted one-file yt-dlp build with a stable prewarmed runtime cache.
- Bundled Deno so YouTube JavaScript challenges and formats above 720p do not depend on system-installed tools.
- Stopped masking empty-format extraction failures and removed brittle forced YouTube client selection.

### Changed
- Pinned and checksum-verified yt-dlp, Deno, FFmpeg, aria2, and aria2's libraries for matching local and GitHub Actions builds.
- Removed aria2's runtime dependency on Homebrew and configured its bundled CA certificate for direct and yt-dlp-delegated HTTPS downloads.
- Added bounded network retries and optional aria2c acceleration for large direct media downloads.

## [0.7.1] - 2026-06-11

### Fixes
- Increased the `yt-dlp` metadata extraction timeout to 120 seconds to properly handle YouTube's new JavaScript Proof-of-Work bot protection challenges.
- Improved the `AddDownloadsView` UI to display the exact underlying error message during extraction failures rather than a generic masked string.

### Security Fixes
- Addressed multiple vulnerabilities identified in the v0.7.0 security audit.
- Moved `yt-dlp` credential passing from CLI arguments to secure temporary configuration files to prevent process list leakage.
- Enforced strict `0o600` POSIX permissions on `aria2c` temporary configuration files to protect generated RPC secrets.
- Replaced the unauthenticated local connection protocol with a secure HMAC-SHA256 signature validation.
- Excluded sensitive properties like `rpcSecret` and `rpcPort` from `DownloadItem` serialization so they are never saved to disk in plaintext.
- Mitigated SSRF (Server-Side Request Forgery) by strictly validating metadata fetch requests against private IP addresses and loopback ranges.
- Prevented potential path traversal vulnerabilities by validating destination file URLs during duplicate resolution.
- Sanitized custom HTTP headers to prevent CR/LF injection vectors.
- Re-architected `aria2c` port-finding with POSIX sockets to eliminate a known race-condition window.
- Applied rate-limiting and text length bounds to the custom `firelink://` scheme to mitigate DoS and injection attempts.

### Fixes
- Fixed a metadata extraction timeout when downloading from YouTube by preventing child processes from holding process pipes open.
- Resolved an issue to correctly assign filenames for auto-captured downloads.
- Restored the UUID fallback for token generation to prevent silent failures if secure random byte generation fails.
- Hardened local API security by immediately rejecting requests if the expected pairing token is completely empty.
- Implemented a thread-safe cleanup mechanism for temporary directories to resolve a concurrency race condition during engine cancellation.

## [0.7.0] - 2026-06-11

### New Features & Improvements
- Complete UI modernization for the context menu, toolbar, download list, and sidebar to adhere strictly to Apple's Human Interface Guidelines (HIG).
- Overhaul of the Settings panes including Site Logins, Engine, About, Locations, and Downloads for a unified, cleaner look.
- Introduce an "Ask where to save" global configuration option for manual location picking per download.
- Add "Stop Time" option to the Scheduler and unit picker for the global Speed Limiter.
- Enhance the Integration pane with a visible step counter and an up-to-date status icon.
- Optimize `yt-dlp` execution for noticeably faster media extraction speeds.
- Defer Keychain access prompts and track executable modification dates for a more secure "priming" mechanism.

### Fixes
- Fix issues regarding proxy environment propagation into media download processes.
- Resolve multiple critical bugs related to configuration storage and download stability.
- Address multiple underlying issues identified during comprehensive code reviews to improve overall resilience.

## [0.6.6] - 2026-06-10

### New Features
- Add cascading media format pickers with inline loading states during metadata extraction.
- Redesign the Integration settings pane for a more modern experience.
- Overhaul the built-in update checker UI to integrate seamlessly into the settings.

### Improvements
- Implement keychain permission priming to defer secure access until explicitly granted, preventing unexpected macOS prompts.
- Optimize core UI components to significantly improve rendering performance and overall app stability.

### Fixes
- Fix layout and dynamic sizing bugs in the Add Downloads window.
- Fix formatting inconsistencies in media options selection.
- Fix toast notification rendering glitches.

## [0.6.5] - 2026-06-09

### Fixes
- Fix GitHub Actions build failure caused by an ambiguous bundle format when attempting to codesign `yt-dlp`'s embedded PyInstaller `Python.framework`.

## [0.6.4] - 2026-06-09

### New Features
- Replace Sparkle with a lightweight native GitHub release checker for seamless and reliable updates.

### Improvements
- Polish the browser extension pairing UI with a secure masked token field and improved styling.

### Changes
- Remove stale references to the legacy static token from the Firelink Companion extension.

### Fixes
- Fix an issue where the app failed to detect newer padded version numbers (e.g., `1.0` vs `1.0.0`).
- Fix missing macOS code signatures for `yt-dlp`'s embedded Python runtime, resolving potential Gatekeeper rejections.

## [0.6.3] - 2026-06-09

### Improvements
- Upgrade pairing token generation to use a 32-byte cryptographically secure random sequence.
- Migrate pairing token storage from UserDefaults to KeychainCredentialStore for enhanced security.
- Redesign the "Connect Browser Extension" settings pane to be browser-agnostic with links to both Firefox and Chrome extension stores.
- Add a "Regenerate" button to instantly invalidate and recreate the pairing token.

### Fixes
- Fix CORS preflight failures for the new `/ping` extension connection check by allowing `GET` methods in the local server.

## [0.6.2] - 2026-06-08

### Fixes
- Fix a bug where confirming a duplicate resolution failed to close the Add Downloads window, misleading users into thinking the download didn't start.
- Fix keyboard shortcut collision that caused the main window to intercept Enter/Escape keys when the duplicate resolution sheet was open.
- Fix UI freeze when checking release notes for an update by parsing HTML asynchronously on a background thread.
- Improve update changelog formatting by converting release note markup to clean Markdown instead of stripping it into an unreadable block of text.
- Change the internal `Process xxxxx` status message to a cleaner `Starting...` message when queueing a new download.
- Fix `EXC_BREAKPOINT` crash on app launch in production builds by prioritizing `Bundle.main` over `Bundle.module` when accessing resources.

## [0.6.1] - 2026-06-08

### New Features
- No new user-facing features in this patch release.

### Improvements
- Package bundled `yt-dlp` and `ffmpeg` executables into the macOS app bundle so media extraction works in release builds.
- Resolve bundled media engines from both app resources and SwiftPM resources to support packaged apps and local development builds.

### Changes
- Fetch release-time media engine binaries in GitHub Actions instead of storing large binaries in git.
- Use the changelog entry for GitHub release page descriptions so published release notes match the source tree.
- Remove stale media add-on update language now that media engines are bundled with the app.
- Update Firelink Companion to `1.0.8`.

### Fixes
- Replace the stale pinned FFmpeg download URL with Martin Riedl's latest macOS ARM64 release redirect.
- Fail release builds early when `yt-dlp` or `ffmpeg` cannot be fetched or made executable.
- Remove unused media inspector and media download entry-point code left behind by the removed engine update flow.
- Prevent Firelink Companion global capture from canceling browser downloads unless the native app confirms the local API handoff.

## [0.6.0] - 2026-06-08

### New features
- Enhance mixed media support and add duplicate resolution.
- Redesign settings panes and enhance update flows.
- Improve yt-dlp fetching speed and redesign media detection UI.
- Enhance media engine settings with cookie extraction and update checks.
- Modernize Integration settings UI and add official install button.
- Integrate yt-dlp to DownloadController and add global queue support.
- Implement smart progressive disclosure UI and media extraction engine.
- Implement gatekeeper architecture for on-demand media engine binaries.
- Inline update checks to avoid unnecessary modals.

### Changes
- Add backward compatibility support for extension tokens.
- Update Firelink-Extension submodule to latest.
- Update app icons and icon generation scripts.
- Tone down icon gradient to 1.9x for modern subtle look.
- Increase gradient contrast for stronger lighting effect.
- Switch to lighter gradient (+1 to 0).
- Revert to plain mode without gradient.
- Apply premium gradient to the correct new icon and app icon.
- Remove redundant version string from up-to-date message.
- Update release metadata for the framework-embedded dmg.

### Fixes
- Cap max height of download links text editor.
- Harden media download flow.
- Pass extractor arguments to yt-dlp download process.
- Restore single click selection by removing simultaneousGesture.
- Restore Download Properties routing and gestures.
- Pass UUID as String for download properties WindowGroup to prevent routing failures.
- Size column fallback and table row interactions.
- Media download UX and table row selection.
- Media downloads connections, progress parsing, file size, and selection highlight.
- Stabilize yt-dlp metadata and add-on updates.
- Block automatic metadata fetch for private IP addresses (security).
- Actually update extension icons with the 1.9x gradient icon.
- Correctly remove black padding and mask corners.
- Harden release metadata.
- Correct no-update handling to prevent false error messages.

## [0.5.7] - 2026-06-06

### New features
- Replaced the basic in-app update checker with an integrated release-checking flow.
- Added secure update metadata checks before presenting new releases in the app.

## [0.5.6] - 2026-06-05

### New features
- Added the official transparent GitHub icon to the Source Code link in the About page.

### Changes
- Compacted the About settings pane to reduce vertical padding, placing the app identity and updates prominently at the top.
- Consolidated developer, credits, and legal links into a single unified footer section in the About pane.

### Fixes
- Fixed a build script bug that prevented bundled images (like the GitHub icon) from being copied into the final app bundle.

## [0.5.5] - 2026-06-05

### New features
- Added a compact Download Properties inspector with a persistent progress summary and redownload-aware transfer settings.
- Added authenticated metadata probing so batch previews can use custom or saved credentials.

### Changes
- Updated Download Properties disclosure sections so their full title row opens and closes them.
- Compacted Add Downloads with a smaller summary strip, queue picker, and clearer per-file speed limit wording.
- Expanded download table hit areas so double-clicks register across empty cell space.

### Fixes
- Fixed active downloads that could remain stuck at 99% until manually stopped by detecting `aria2` completion through RPC.
- Fixed Chunk Map layout overlap in Download Properties.
- Fixed Download Properties controls that implied completed or active file identity edits would apply immediately.

## [0.5.4] - 2026-06-04

### New features
- Added direct double-click access to Download Properties for unfinished downloads.
- Added a `make verify` command for local build and Firefox extension manifest checks.

### Changes
- Updated Firefox integration to probe the same local fallback ports used by the app.
- Updated global speed limiting so changes apply to active downloads through `aria2` RPC.
- Declared SwiftPM resources and added development fallbacks for app icons and Firefox extension copying.
- Narrowed saved site-login matching so plain host patterns match exact hosts unless a wildcard is used.

### Fixes
- Fixed browser handoff failures when the default local extension port is unavailable.
- Fixed dropped `Referer` headers from browser extension requests.
- Fixed scheduler configurations that could be enabled without any runnable queue target.
- Fixed unsafe file names from URLs, metadata responses, and manual property edits.
- Fixed a possible duplicate-open glitch when double-clicking unfinished downloads.

## [0.5.3] - 2026-06-04

### New features
- Added `ChunkMapView` to visualize active segmented downloads using `aria2` RPC with minimal performance overhead.
- Added seamless drag-and-drop support for URLs and text files in the main window and dock icon.

### Changes
- Refactored all Settings panes to use standard macOS HIG `Form` and `.toolbar` layouts.
- Updated the "Add Downloads" dialog to use native macOS `.toolbar` with integrated cancel actions.

### Fixes
- Fixed a DNS rebinding vulnerability by rigorously validating the `Host` header within the local extension server.
- Fixed a potentially unbounded memory leak in the download console buffer by introducing a strict 512KB cap.
- Fixed an intermittent UI hang during the `aria2c` version check by fully decoupling the process execution into a detached background task.

## [0.5.2] - 2026-06-04

### Fixes
- Fixed the hit-testing area on Settings tabs so the entire tab frame is clickable, not just the text/icon.
- Re-architected the Settings tab bar layout to perfectly distribute available horizontal space, ensuring symmetric right/left padding.

## [0.5.1] - 2026-06-04

### Changes
- Added sleek SF Symbol icons to the Settings capsule tabs to improve visual scannability and modernize the interface.

## [0.5.0] - 2026-06-04

### New features
- Added a dedicated Speed Limiter UI to the main sidebar for instant global bandwidth throttling.
- Integrated Settings directly into the main application window instead of a separate macOS scene, paving the way for future Windows/Linux cross-platform parity.

### Changes
- Modernized Settings with a sleek horizontal tab bar layout.
- Added persistent state retention across views (remembers the last visited settings tab and custom speed limits).
- Compacted the README file to be more concise and user-friendly.

### Fixes
- Fixed a critical memory crash (`EXC_BAD_ACCESS`) inside the Download Table caused by ephemeral string sorting during active downloads.
- Fixed sidebar layout glitches to prevent text overlap during scroll.

## [0.4.3] - 2026-06-03

### Changes
- Refined About page UI and simplified the delete confirmation dialog.

### Fixes
- Optimized disk writes and UI state updates to significantly reduce main thread CPU usage and SSD wear during concurrent downloads and table resizing.

## [0.4.2] - 2026-06-03

### Features added
- Added double-click to open completed files directly from the download table.
- Added redownload functionality for completed or failed items.
- Added 'Copy Address' context menu action.
- Added a monochrome template tray icon loaded explicitly with precise dimensions.

### Changes
- Improved context menu organization and conditionally displayed actions based on download status.

## [0.4.1] - 2026-06-03

### Features added
- Added app theming engine with Look and Feel settings.
- Added Font Size, List Row Density, and Menu Bar Icon settings.
- Added tray icon and context menu for main window and queues.
- Added site logins integration directly into the Add Downloads window.

### Changes
- Updated the paste hint to use a visual Command icon.

### Fixes
- Resolved SwiftUI infinite layout freeze caused by MenuBarExtra binding.
- Fixed a bug with Light/System theme appearance.
- Fixed phantom state issues with Menu Bar Icon setting and conditionally applied theme backgrounds to preserve native macOS translucency.

## [0.4.0] - 2026-06-03

### Changes
- Reorganized Settings sections so related download preferences sit together and app logs live under App.
- Hardened the release workflow with explicit macOS 26 SDK checks, newer GitHub Actions, and app signature verification.
- Prefer the bundled `aria2c` binary inside release builds.

### Fixes
- Fixed queue-specific starts so one queue no longer starts unrelated queued downloads.
- Fixed scheduler completion handling so empty queues do not trigger post-download system actions.
- Fixed queue drag reordering when moving items downward.
- Fixed scheduler Automation permission prompting.

### Features added
- Added scheduler controls with explicit Automation permission UI.
- Added global and per-download speed limits.
- Added advanced transfer options for checksums, headers, cookies, and mirror URLs.

## [0.3.0] - 2026-06-02

### Added
- **Zero-Config Setup:** Firelink now automatically bundles the `aria2c` engine and all of its dynamic library dependencies internally via `dylibbundler`. End-users no longer need to install Homebrew or `aria2c` manually! 

### Changed
- **README Redesign:** Modernized the README with a clean layout, centered App Icon header, and updated roadmap.
- **CI Releases:** The GitHub Actions DMG release pipeline now automatically fetches and packages dependencies during builds.

## [0.2.1] - 2026-06-02
### Changed
- Fixed CI release runner specifying macOS 26.

## [0.2.0] - 2026-06-01
### Added
- **In-App Update Checker:** Built-in GitHub release checks inside the Settings About pane.
- **Queue Management:** Advanced drag-and-drop priority ordering and queue management controls.
- **Download Recovery:** Built-in download recovery and automated retry policies.
- Initial core download engine with `aria2c` support.
- Native macOS Settings pane.
- Smart file categorization and organization based on extension detection.
- Keychain-secured authentication integration.
