# Aria2 baseline comparison

Firelink ships the checksum-pinned Aria2 1.37.0 release and `firelink.patch`.
`comparison-sources.json` pins both trial archives and their patches, including
the upstream master commit and the separate `firelink-master.patch`. The trial
has its own output and does not change the bundled engine, production locks,
or release configuration.

## Build and check both bases

Run both commands on the same native target. Use a new output directory for
each run. The workflow installs the host-specific prerequisites, including
CppUnit. On macOS arm64, install Xcode and run
`brew install autoconf automake libtool gettext pkgconf c-ares libssh2 cppunit`.
Windows uses the existing MSYS2 UCRT64 build, with
`mingw-w64-ucrt-x86_64-cppunit` installed. Set `FIRELINK_MSYS2_ROOT` if MSYS2
is installed outside `C:/msys64`.

```sh
node scripts/aria2/compare.js release --output /path/to/comparison/release
node scripts/aria2/compare.js master --output /path/to/comparison/master
```

The commands verify the source and patch hashes, build with Autotools, run the
Aria2 unit suite, verify a cache save and restore byte for byte, and run the
resolver, normal transfer, and Torrent smoke tests against the restored
binary. The resolver check requires the Firelink route contract and allocation
telemetry. macOS uses AppleTLS and copies its linked Homebrew libraries and
OpenSSL providers into the adjacent `aria2-libs` directory. The script
rewrites those load paths and ad-hoc signs the binary and copied libraries.
Linux builds OpenSSL from the checksum-pinned source in `engine-sources.lock.json`
with `no-shared` and `no-module` (embedding the legacy provider directly in
`libcrypto.a`), statically links third-party dependencies and the GCC/C++ runtimes,
and verifies that the resulting ELF dynamically links only baseline glibc. Windows
uses the UCRT64 runtime collection from the production recipe.

Review each `aria2-comparison.json` for the exact source pin, source and
patch hashes, configure options, compiler and dependency versions, library
versions reported by Aria2, and hashes of the binary and runtime files.
The comparison also pins its test patch. It selects the macOS loopback
interface for local peer discovery and exercises resolver timer processing.
The workflow records dependencies installed from Homebrew, APT, and MSYS2.
Replaying a build later requires access to those versions. Hash differences
between fresh runs can also come from compiler paths, build dates, or signing.
The cache check compares the files from the same build.

## Patch ownership

| Area | Behavior | Evidence |
| --- | --- | --- |
| Native DNS and event-loop integration | Firelink's native resolver follows the OS route and honors cancellation and deadlines. The c-ares mode remains available. | Resolver unit suite and route smoke |
| Target policy | Requests, redirects, trackers, and peers follow Firelink's route and address rules. | Policy tests and transfer and Torrent smoke |
| Allocation telemetry | `aria2.getVersion` advertises the capability and status RPCs report allocation state. | RPC unit suite and resolver smoke |
| Torrent routing and parsing | Preserve tracker and DHT routing and validate torrent metadata. | Torrent unit suite and Torrent smoke |

Master incorporates the upstream c-ares socket callbacks and address API from
[#2225](https://github.com/aria2/aria2/pull/2225) and
[#2228](https://github.com/aria2/aria2/pull/2228). The trial patch connects those
callbacks to the same event polling used by Firelink's native resolver. It
keeps the route capabilities, allocation RPC, and Torrent changes. The
release patch remains the reference for the current shipped behavior.

Before changing the shipping base, validate both candidates in native
Firelink packages on macOS arm64, Windows x64, and Linux x64. Use the staged and
packaged checks in [RELEASE.md](../../RELEASE.md) and keep the shipping artifact
available for rollback. Track app restart, authenticated FTP/SFTP, and public
Torrent tracker and DHT evidence separately from the local fixtures.
