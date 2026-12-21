# Firelink Release Process

Targets:

- macOS arm64 DMG
- Windows x64 NSIS installer
- Windows x64 portable ZIP
- Linux x64 AppImage
- Linux x64 Debian package
- Linux x64 RPM package

## Distribution policy

Firelink does not use an Apple Developer account. macOS releases are ad-hoc signed but not notarized or Gatekeeper-approved. Users may still need to explicitly approve the downloaded app through Finder or macOS Privacy & Security. Release copy must not describe these builds as Developer ID signed, notarized, or Gatekeeper-approved.

Windows releases are currently unsigned. SmartScreen may warn until code signing is added.

## In-app updater signing (Ed25519)

In-app updates use Tauri's free Ed25519 (minisign) payload verification (`tauri-plugin-updater`) with `latest.json` published to GitHub Releases. This verifies update integrity independently of Apple/Microsoft OS code signing:

1. Generate a one-time keypair locally:

   ```bash
   npx tauri signer generate -w ~/.tauri/firelink-updater.key
   ```

2. Copy the generated public key (`firelink-updater.key.pub`) into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` and commit it.
3. Add the private key contents to GitHub repository secrets as `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if password-protected).
4. Never commit the private key. Local developer builds keep `bundle.createUpdaterArtifacts` set to `false` in `src-tauri/tauri.conf.json`; `.github/workflows/release.yml` enables updater artifacts, signs the macOS `.app.tar.gz`, Windows NSIS `-setup.exe`, and post-repack Linux `.AppImage`, verifies the keypair with `scripts/release-updater-manifest.js --verify-key`, and publishes `latest.json`.

Firelink verifies fallback downloads against release-version-bound `SHA256SUMS.sig`. Windows portable installs perform an automatic manifest-scoped in-place update after pausing transfers and backing up the database (keeping `data/` and any unrelated files intact, with transactional rollback on failure), falling back to a verified ZIP download only when running from a read-only location. Linux `.deb`/`.rpm` users pause transfers, back up the database, and complete installation in their package manager, and macOS DMG users finish in Finder.

### Next-release checklist

Before cutting the next `v*` release tag:

1. Ensure `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` and `TAURI_SIGNING_PRIVATE_KEY` (plus `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if used) in GitHub Secrets are populated.
2. Promote `## [Unreleased]` in `CHANGELOG.md` to the new `## [<version>] - YYYY-MM-DD` section (the `publish` job extracts release notes directly from that heading).
3. Bump and align all 6 version manifests (`package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json`) and verify with `node scripts/verify-release-version.js --allow-untagged`.
4. Optionally run a non-publishing `workflow_dispatch` (`publish_release=false`) to verify all 11 artifacts (`.dmg`, `.app.tar.gz`, `.app.tar.gz.sig`, `-setup.exe`, `-setup.exe.sig`, `-portable.zip`, `.AppImage`, `.AppImage.sig`, `.AppImage.zsync`, `.deb`, `.rpm`) and `latest.json` generation end-to-end.

## Engine supply chain

Firelink never falls back to system-installed media tools.

- `engines.lock.json` pins current committed macOS payload hashes.
- `engine-sources.lock.json` pins Windows/Linux source archives and checksums.
- `scripts/provision-engines.js` downloads and verifies target archives.
- `scripts/stage-engines.js` creates one target-specific bundle payload in an
  invocation-owned temporary workspace.
- `scripts/verify-binaries.js` runs architecture, packaging, version, and RPC checks.

The Apple silicon bundle targets the macOS version in
`src-tauri/tauri.macos.conf.json`. Build the pinned Aria2 and FFmpeg
dependencies in `engines.lock.json` for that same deployment target, install
them into one prefix, and set `FIRELINK_MACOS_DEPS_PREFIX` to that prefix when
running the engine build scripts. Build the pinned QuickJS source with
`-DCMAKE_OSX_DEPLOYMENT_TARGET=14.0`, `-DBUILD_SHARED_LIBS=OFF`, and the
`qjs_exe` target. Engine verification checks the Mach-O deployment version of
the executables and their bundled runtime libraries.

Aria2 allocation telemetry is a required bundle capability. Windows and Linux
provisioning now builds the checksum-pinned upstream source archive with
`scripts/aria2/firelink.patch`; this patch also retains Firelink's native DNS,
network target policy, and Torrent routing changes. CI installs the compiler
and static-library prerequisites. Windows uses the MSYS2 UCRT64 environment,
supported by Firelink's Windows 10 22H2+ target and returned by the setup action
(`FIRELINK_MSYS2_ROOT`, default `C:/msys64` for local builds).
The patch checksum is recorded in both source and payload provenance. Never
replace these builds with stock Aria2 archives: package verification requires
`firelinkAllocationTelemetry: true` from `aria2.getVersion`.

Use the [Aria2 baseline comparison](scripts/aria2/README.md) before changing
the engine source or patch. It records native build provenance and checks
both candidates independently of the shipping engine locks.

Linux `.deb` and `.rpm` packages are built with the complete verified engine payload. The AppImage is bundled separately with the engine resource excluded from the initial Linux packaging pass, then repacked from the verified payload because the AppImage tooling can rewrite bundled native binaries. During repacking, `scripts/repack-linux-appimage-engines.js` also embeds the `X-AppImage-*` desktop entry metadata (including the build version) and `gh-releases-zsync` update information under the canonical `Firelink-<version>-x86_64.AppImage` filename, and generates and verifies the matching `.AppImage.zsync` file before Ed25519 signing.

yt-dlp must remain its official PyInstaller **onedir** distribution: launcher plus adjacent `_internal` runtime. Onefile builds are rejected because repeated extraction caused roughly 17-second startup latency.

## Windows source build prerequisites

Install the standard [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows)
and [MSYS2](https://www.msys2.org/). Open the **MSYS2 UCRT64** shell and install
the same Aria2 build dependencies used by the Windows release job.

```sh
pacman -S --needed base-devel autoconf automake libtool gettext-devel pkgconf \
  mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-binutils \
  mingw-w64-ucrt-x86_64-pkgconf mingw-w64-ucrt-x86_64-openssl \
  mingw-w64-ucrt-x86_64-libssh2 mingw-w64-ucrt-x86_64-c-ares \
  mingw-w64-ucrt-x86_64-expat mingw-w64-ucrt-x86_64-sqlite3 \
  mingw-w64-ucrt-x86_64-zlib
```

From PowerShell in the Firelink checkout, install the application dependencies
and build the Windows installer. If MSYS2 lives outside `C:\msys64`, set
`$env:FIRELINK_MSYS2_ROOT` to its installation directory before running the build.

```powershell
npm ci
npm run tauri build -- --target x86_64-pc-windows-msvc --bundles nsis
```

## Linux compatibility

Linux releases are built on Ubuntu 22.04 with WebKitGTK 4.1, following
[Tauri's AppImage guidance](https://tauri.app/distribute/appimage/). The current
AppImage uses host glibc; the AppImage catalog reports a `GLIBC_2.35`
requirement. Keep Ubuntu 22.04 as the build baseline unless an older supported
base also provides the required WebKitGTK stack and the final package's symbol
requirements are checked. Do not bundle a separate glibc to lower the floor;
[AppImage compatibility guidance](https://docs.appimage.org/introduction/concepts.html)
assumes libc is provided by the host system.

## Version update

Keep versions aligned:

- `package.json` and both root version fields in `package-lock.json`
- `src-tauri/Cargo.toml` and the `firelink` package entry in `src-tauri/Cargo.lock`
- `src-tauri/tauri.conf.json`

## Local macOS build

```bash
npm ci
npm test -- --run
npm run build
cd src-tauri && cargo test --all-targets
cd ..
npm run tauri build -- --target aarch64-apple-darwin --bundles dmg
```

`npm run tauri` owns engine staging for `dev`, `build`, and `bundle`. The
wrapper creates a private workspace, verifies the payload, and removes the
workspace after Tauri exits. To stage and verify a payload manually, provide a
private output root explicitly:

```bash
ENGINE_OUTPUT_ROOT="$(mktemp -d -t firelink-engines)/engine-dist"
FIRELINK_ENGINE_OUTPUT_ROOT="$ENGINE_OUTPUT_ROOT" \
  node scripts/stage-engines.js --target aarch64-apple-darwin
FIRELINK_ENGINE_OUTPUT_ROOT="$ENGINE_OUTPUT_ROOT" \
  node scripts/verify-binaries.js --staged --target aarch64-apple-darwin
```

Do not use `src-tauri/engine-dist` or another repository-shared directory as
the manual output root. On Windows, set `FIRELINK_ENGINE_OUTPUT_ROOT` to a
private directory under `$env:TEMP` and use the PowerShell form:

```powershell
$env:FIRELINK_ENGINE_OUTPUT_ROOT = Join-Path $env:TEMP "firelink-engines-$PID\engine-dist"
node scripts/stage-engines.js --target x86_64-pc-windows-msvc
node scripts/verify-binaries.js --staged --target x86_64-pc-windows-msvc
```

Verify the DMG and the app it contains, then launch outside the repository
working directory. The DMG bundler removes the intermediate app directory, so
the post-build checks must use the mounted release artifact:

```bash
DMG="$(find src-tauri/target/aarch64-apple-darwin/release/bundle/dmg -name '*.dmg' -print -quit)"
test -n "$DMG"
npm run verify:macos-signing -- --dmg "$DMG"
MOUNT_POINT="$(mktemp -d -t firelink-dmg)"
cleanup() {
  hdiutil detach "$MOUNT_POINT" -quiet || hdiutil detach "$MOUNT_POINT" -force -quiet || true
  rmdir "$MOUNT_POINT" 2>/dev/null || true
}
trap cleanup EXIT
hdiutil attach -nobrowse -readonly -mountpoint "$MOUNT_POINT" "$DMG" >/dev/null
APP_COUNT="$(find "$MOUNT_POINT" -maxdepth 1 -type d -name 'Firelink.app' | wc -l | tr -d ' ')"
test "$APP_COUNT" -eq 1
APP="$(find "$MOUNT_POINT" -maxdepth 1 -type d -name 'Firelink.app' -print -quit)"
node scripts/verify-binaries.js --search-root "$APP" --target aarch64-apple-darwin
node scripts/smoke-packaged-app.js --executable "$APP/Contents/MacOS/firelink"
```

GitHub release publication follows `.github/workflows/release.yml`. A `v*` tag
push builds, verifies, and publishes the GitHub release after the platform jobs
pass. A `workflow_dispatch` on a `v*` tag also publishes when its
`publish_release` input is enabled. The current workflow has no separate
release-certification inputs; clean-machine QA remains a release-owner gate
before pushing the tag.

For paired releases, publish and verify the Companion release first. The
desktop release workflow requires `Extensions/Browser` to be at a clean commit
whose exact tag matches both the Companion `package.json` and `manifest.json`
versions before building desktop packages.

## Automated release builds

Push a version tag to build and verify native artifacts:

```bash
git tag v<version>
git push origin v<version>
```

GitHub Actions builds all targets on native runners, verifies engines inside
final package contents, performs packaged launch smoke where supported, and
publishes the GitHub Release after the build matrix passes.

Linux release checks run each extracted DEB, RPM and AppImage on X11 and
nested Wayland. The runner needs Xvfb, D-Bus, Weston with its kiosk shell and
ImageMagick. The launch check requires both frontend readiness and a nonblank
frame from the GTK WebView monitor. A separate display check samples pixels
in memory on a private Xvfb display. The two checks cover different failures.
GTK can draw the application correctly and still lose the frame downstream
in the display compositor.

Run the display check only on a disposable test display. For example, from
the repository root with an extracted AppImage in `squashfs-root`, run

```sh
xvfb-run -a -s "-screen 0 1280x800x24" dbus-run-session -- bash scripts/smoke-linux-rendering.sh "$PWD/squashfs-root/AppRun"
```

These checks cannot qualify a physical GPU or distro-specific graphics driver.
When qualifying a Linux release on physical hardware, verify an installed
package as a regular user, including first launch, Properties, tray restore and
quit, and record the session type, driver and WebKitGTK version.

The Windows hosted runner smoke does not qualify the declared Windows 10
22H2 minimum. Before claiming that minimum as verified for a release, run the
NSIS-installed app and extracted portable package on a clean Windows 10 22H2
client (OS build 19045.x). Run `scripts/smoke-packaged-app.js` against the
installed executable with `--assert-no-visible-child-windows`; run it against
the portable executable with both `--assert-no-visible-child-windows` and
`--assert-portable-data`. Record the tested OS build and artifact version with
release QA results.

No target may silently skip missing engines, failed extraction, checksum mismatch, or missing package output.

## Optional NZBGet assets

Run the **Package optional NZBGet engine** workflow to assemble the three ZIPs
and check that the native executable starts on each release target. The workflow
produces artifacts and leaves publication to the release maintainer.

Before shipping a Firelink build with Usenet support, publish the verified ZIPs as
assets of the separate `nzbget-v26.3` GitHub release. Mark that release as non-latest
(`gh release create --latest=false`) so Firelink's app updater continues to see the
desktop release. Keep the asset filenames from the workflow. Firelink’s release
job checks the public engine ZIPs against the pinned file hashes before publishing. Include the notices in the ZIPs
and make the exact corresponding source, build scripts, and required helper source
for the binaries retrievable alongside the binaries. See
[third-party notices](THIRD_PARTY_NOTICES.md#optional-nzbget-engine). The optional
release has a separate tag prefix so it does not start the Firelink app release.

Prepare a local folder without publishing or signing anything. Point `--packages`
at the directory containing all three workflow ZIPs. The script verifies their
contents, downloads or reuses hash-pinned source archives, and writes a manifest
and checksums into a new directory.

```sh
python3 scripts/prepare-nzbget-release.py --packages /path/to/zips \
  --cache build/nzbget-sources --output build/nzbget-v26.3
(cd build/nzbget-v26.3 && shasum -a 256 -c SHA256SUMS)
```

Run `python3 scripts/smoke-nzbget.py <native-zip>` on each matching platform.
In Engine settings under **Usenet downloads**, choose **Install from ZIP** (or open **Set up Usenet → Managed by Firelink**)
to exercise the pinned offline installer. Debug builds also accept an absolute
`FIRELINK_NZBGET_PACKAGE_DIR` for the Install and Repair buttons. Neither path
bypasses the embedded file hashes.

For a production channel, prepare another directory with `--sign` and the
Tauri signer environment (`TAURI_SIGNING_PRIVATE_KEY` and its password).
Verify the signature against the public key shipped with Firelink. Keep
`nzbget-channel.json` on the separate `nzbget-v26.3` release as the stable
discovery URL. Each newer engine needs its own `nzbget-v<version>` ZIPs and
sources. Review the upstream recipes and update the source pins, lock and
packaging script before preparing each new version. Publish the verified
assets before replacing the discovery file. The app checks the signed
manifest on demand and again at installation. It accepts only a newer numeric
version with the expected filenames for the current platform. The pinned
initial install works independently of the channel.
