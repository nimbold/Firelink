# Tauri 3 compatibility spike

- Date: 2026-10-14
- Last reviewed: 2026-10-20
- Status: report-only, isolated non-production experiment
- Production decision: Firelink remains on stable Tauri 2

This report records the result of an isolated Tauri 3 alpha experiment. The
alpha dependency and source changes used for the experiment are intentionally
not part of the production refresh.

## 2026-10-20 refresh

At the time of the October experiment, production used Tauri 2. The migration
guide reviewed then labeled v3 alpha, warned that its APIs
could change, described a manual migration, and recommended keeping
production apps on v2. The migration requires explicit runtime selection and
coordinated updates to core, plugins, and npm packages. It also changes resource
resolution in development and generated permission manifests.

The shell gap recorded by the October 14 experiment was resolved in the tested
alpha. `tauri-plugin-shell` alpha.3 provides `.set_process_group(true)` and
implements Unix process groups and Windows Job Objects. In an isolated copy,
the Firelink source adapted to Tauri 3 alpha5/alpha4 and the matching alpha
plugins passes `cargo check --all-targets`; the existing descendant-cleanup
regression tests pass against this plugin version on macOS. This removes the
known API blocker but does not establish release readiness. Production remains
on Tauri 2 until native packaging and runtime behavior are validated on all
three supported platforms.

## Findings

The migration shape is tractable: add a direct runtime crate, select Wry on the
builder, and replace `tauri::Wry` type parameters with `tauri::DynRuntime`.
Firelink's command dispatcher, setup, tray/menu code, capability files, and
macOS run-event handling compile with that model. The October 14 alpha.2 shell
plugin did not expose `.set_process_group(true)`, which Firelink needs to kill
media subprocess descendants. Shell alpha.3 restores the method and includes
Unix process-group and Windows Job Object support, so that finding is resolved
in the current alpha rather than a current migration blocker.

## Dependency and runtime surface

The official [Tauri 2-to-3 alpha migration guide](https://v3.tauri.app/start/migrate/from-tauri-2/)
requires Rust 1.95 or newer, explicit runtime selection, and v3 alpha
plugins. The registry versions checked on 2026-10-20 are staggered:

| Component | Spike version |
| --- | --- |
| `tauri` / `tauri-runtime-wry` | `3.0.0-alpha.5` |
| `tauri-build` | `3.0.0-alpha.4` |
| Rust dialog plugin | `3.0.0-alpha.4` |
| Rust shell, opener, notification, clipboard-manager, deep-link, single-instance, log plugins | `3.0.0-alpha.3` |
| `@tauri-apps/api` / CLI | `3.0.0-alpha.3` / `3.0.0-alpha.5` |

The installed Rust toolchain was 1.99.0, above the documented MSRV. The
selected runtime was Wry; `tauri info` reported Wry 0.57.0 and Tao 0.37.1,
with no CEF runtime detected. The generated Firelink TypeScript bindings are
`ts-rs` domain types rather than Tauri invoke-handler types and needed no
regeneration.

## Migration surface by feature

- Plugins and capabilities resolved at their v3 alpha versions. Existing
  `default.json` and `properties.json` permissions passed the Tauri config
  check; no capability edit was needed.
- The main and Properties windows, menus, tray, and macOS run-event path
  compiled with `DynRuntime`.
- The `firelink` and `magnet` schemes plus deep-link and single-instance
  plugins resolved on macOS. Windows/Linux protocol forwarding was not
  runtime-tested.
- Notification and clipboard plugins compiled. The shell plugin's process
  ownership contract is the blocker above.
- The existing `THIRD_PARTY_NOTICES.md` and `engine-dist/` resource mappings
  were accepted by configuration checks, but resource lookup was not
  exercised in a running or packaged app.
- Wry still uses WKWebView on macOS, WebView2 on Windows, and WebKitGTK on
  Linux. The current release matrix remains macOS arm64 DMG, Windows x64 NSIS,
  and Linux x64 AppImage/deb/rpm. Linux tray behavior still needs native
  desktop-environment validation; the current workflow's libappindicator
  dependency should only be removed after that validation.

## Probes and limits

- `npm run build` passed with the v3 alpha JS packages.
- Tauri CLI version/config/runtime detection passed.
- In a fresh isolated copy with the alpha versions above, `cargo check
  --all-targets` passed after selecting the Wry runtime with the alpha API's
  `Wry {}` constructor and adapting `tauri::Wry` references. No production
  manifest or source file was changed for this probe.
- Both tests in `cargo test --test shell_process_group` passed against shell
  alpha.3 on macOS, including descendant cleanup after the launcher exits.
  Windows Job Object behavior still requires a native Windows run.
- A Windows cross-target check stopped in `ring` because this macOS host lacks
  Windows SDK headers. Linux package checks were unavailable because this host
  lacks WebKitGTK/GTK/Ayatana AppIndicator development modules.
- No app launch or native package was produced. Package size, startup,
  resource placement, deep-link delivery, clipboard/notification behavior,
  and Windows/Linux packaging remain unmeasured.

## Required next validation

Run the existing Rust tests and packaged smoke checks on native macOS arm64,
Windows x64, and Ubuntu 22.04 Linux x64. Include Unix process-group and Windows
Job Object descendant cleanup, Linux tray validation, deep-link/single-instance
launch checks, staged-engine resource-path verification, and before/after
artifact-size measurements. Keep the alpha dependency/configuration experiment
isolated until these results are available and the upstream alpha APIs stabilize.
