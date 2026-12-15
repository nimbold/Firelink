#!/usr/bin/env python3
"""Assemble headless NZBGet release ZIPs from checked upstream v26.3 assets."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

VERSION = "26.3"
SOURCE = "https://github.com/nzbgetcom/nzbget/archive/674787848dddabf9047b8fc1a75cf92fe6e41c55.tar.gz"
BASE = f"https://github.com/nzbgetcom/nzbget/releases/download/v{VERSION}/"
ASSETS = {
    "aarch64-apple-darwin": ("universal.dmg", "e624df9952a6ddbc2788af304ed4783fc2effd731b2bd5ca56f098610de18fb2"),
    "x86_64-pc-windows-msvc": ("bin-windows-setup.exe", "5ddba34ef3dcc7dc3e62480a95ccf36cb02d4f0876dd2dc81ccc42cab27a3bd7"),
    "x86_64-unknown-linux-gnu": ("bin-linux.run", "6a7f0519cf7deeb59cc1457c87d6efc7f28ef3dd17ed5ddc3be6a698a6093391"),
}


def stream_sha256(data):
    digest = hashlib.sha256()
    while block := data.read(65536):
        digest.update(block)
    return digest.hexdigest()


def sha256(path):
    with path.open("rb") as data:
        return stream_sha256(data)


def fetch(url, path, checksum):
    if not path.exists():
        with urllib.request.urlopen(url, timeout=45) as source, path.open("wb") as dest:
            shutil.copyfileobj(source, dest)
    if sha256(path) != checksum:
        raise ValueError(f"upstream asset does not match the pinned SHA-256: {path.name}")


def extract_linux(asset, output, licenses_only=False):
    names = {
        "nzbget-x86_64": "nzbget", "unrar-x86_64": "unrar", "7za-x86_64": "7za",
        "cacert.pem": "cacert.pem", "COPYING": "COPYING",
        "license-7zip.txt": "license-7zip.txt", "license-unrar.txt": "license-unrar.txt",
    }
    if licenses_only:
        names = {name: name for name in ("license-7zip.txt", "license-unrar.txt")}
    with asset.open("rb") as data:
        header = re.search(rb"(?m)^HEADER=(\d+)\r?$", data.read(32768))
        if not header:
            raise ValueError("missing Linux archive offset")
        data.seek(int(header[1]))
        with tarfile.open(fileobj=data, mode="r|*") as archive:
            for entry in archive:
                if entry.isfile() and entry.name in names:
                    with archive.extractfile(entry) as source, (output / names.pop(entry.name)).open("xb") as dest:
                        shutil.copyfileobj(source, dest)
    if names:
        raise ValueError(f"incomplete Linux payload: {names}")


def extract_windows(asset, output):
    names = ["nzbget.exe", "unrar.exe", "7za.exe", "cacert.pem", "COPYING", "license-7zip.txt", "license-unrar.txt"]
    extractor = shutil.which("7zz") or shutil.which("7z")
    if extractor is None:
        raise RuntimeError("7-Zip is required to extract the Windows upstream asset")
    subprocess.run([extractor, "e", "-aou", f"-o{output}", str(asset), *names], check=True, stdout=subprocess.DEVNULL)
    for executable in ("nzbget", "unrar", "7za"):
        (output / f"{executable}_1.exe").unlink()
        data = (output / f"{executable}.exe").read_bytes()
        pe = int.from_bytes(data[60:64], "little")
        if data[pe:pe+6] != b"PE\0\0\x64\x86":
            raise ValueError(f"{executable}.exe is not a Windows x64 binary")


def extract_macos(asset, output):
    mount = output.parent / "mount"
    mount.mkdir()
    subprocess.run(["hdiutil", "attach", "-quiet", "-readonly", "-nobrowse", "-noautoopen",
                    "-mountpoint", str(mount), str(asset)], check=True)
    try:
        source = mount / "NZBGet.app/Contents/Resources/daemon/usr/local"
        for name in ("nzbget", "unrar", "7za"):
            subprocess.run(["lipo", str(source / "bin" / name), "-thin", "arm64",
                            "-output", str(output / name)], check=True)
        shutil.copyfile(source / "bin/cacert.pem", output / "cacert.pem")
        shutil.copyfile(source / "share/nzbget/doc/COPYING", output / "COPYING")
    finally:
        subprocess.run(["hdiutil", "detach", "-quiet", str(mount)], check=True)


def build(target, cache, destination):
    suffix, checksum = ASSETS[target]
    name = f"nzbget-{VERSION}-{suffix}"
    asset = cache / name
    fetch(BASE + name, asset, checksum)
    with tempfile.TemporaryDirectory(prefix="nzbget-package-") as temp:
        output = Path(temp) / "payload"
        output.mkdir()
        extract = {
            "aarch64-apple-darwin": extract_macos,
            "x86_64-pc-windows-msvc": extract_windows,
            "x86_64-unknown-linux-gnu": extract_linux,
        }[target]
        extract(asset, output)
        if target != "x86_64-unknown-linux-gnu":
            # The desktop installers omit these notice files. Preserve the
            # archive-helper notices supplied with the same upstream release.
            linux_suffix, linux_digest = ASSETS["x86_64-unknown-linux-gnu"]
            linux_name = f"nzbget-{VERSION}-{linux_suffix}"
            linux_asset = cache / linux_name
            fetch(BASE + linux_name, linux_asset, linux_digest)
            extract_linux(linux_asset, output, licenses_only=True)
        files = {
            "nzbget", "unrar", "7za", "cacert.pem", "COPYING",
            "license-7zip.txt", "license-unrar.txt",
        }
        if "windows" in target:
            files = {name + ".exe" if name in ("nzbget", "unrar", "7za") else name for name in files}
        if {entry.name for entry in output.iterdir()} != files:
            raise ValueError("upstream payload does not contain the expected executables and legal notices")
        manifest = {name: {"bytes": (output / name).stat().st_size, "sha256": sha256(output / name)}
                    for name in sorted(files)}
        archive = destination / f"nzbget-{VERSION}-{target}.zip"
        with zipfile.ZipFile(archive, mode="w", compression=zipfile.ZIP_DEFLATED) as bundle:
            for file in sorted(output.iterdir()):
                entry = zipfile.ZipInfo(file.name)
                bundle.writestr(entry, file.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    verify_package(archive, manifest)
    return manifest



def verify_package(archive, files):
    with zipfile.ZipFile(archive) as bundle:
        if sorted(bundle.namelist()) != sorted(files):
            raise ValueError(f"{archive.name} has missing, duplicate, or unexpected entries")
        for name, expected in files.items():
            entry = bundle.getinfo(name)
            if stat.S_ISLNK(entry.external_attr >> 16) or entry.file_size != expected["bytes"]:
                raise ValueError(f"{archive.name}: invalid size for {name}")
            with bundle.open(entry) as data:
                digest = stream_sha256(data)
            if digest != expected["sha256"]:
                raise ValueError(f"{archive.name}: invalid SHA-256 for {name}")


def parse_version(value):
    if not isinstance(value, str):
        raise ValueError("nzbget-channel.json version must be a string")
    parts = value.split(".")
    if not (2 <= len(parts) <= 3) or any(
        not part or not part.isdigit() or (len(part) > 1 and part.startswith("0"))
        for part in parts
    ):
        raise ValueError(f"nzbget-channel.json has an invalid numeric version: {value!r}")
    return tuple(int(part) for part in parts) + ((0,) if len(parts) == 2 else ())


def verify_channel(lock, base):
    channel_base = re.sub(r"/nzbget-v[^/]+$", "/nzbget-v26.3", base.rstrip("/"))
    channel_url = channel_base + "/nzbget-channel.json"
    with urllib.request.urlopen(channel_url, timeout=30) as source:
        raw = source.read(65537)
    if len(raw) > 65536:
        raise ValueError("optional engine update channel exceeds its size limit")
    signed = json.loads(raw.decode("utf-8"))
    manifest_text = signed.get("manifest")
    signature = signed.get("signature")
    if not isinstance(manifest_text, str) or not isinstance(signature, str) or not signature.strip():
        raise ValueError("nzbget-channel.json is missing manifest or signature")
    manifest = json.loads(manifest_text)
    if manifest.get("kind") != "firelink-nzbget-v1":
        raise ValueError("nzbget-channel.json has an unexpected channel kind")
    if parse_version(manifest.get("version")) < parse_version(lock["version"]):
        raise ValueError("nzbget-channel.json version is older than nzbget-engine.lock.json")
    targets = manifest.get("targets")
    archive_bytes = manifest.get("archiveBytes")
    if not isinstance(targets, dict) or set(targets) != set(lock["targets"]):
        raise ValueError("nzbget-channel.json does not cover all locked targets")
    if not isinstance(archive_bytes, dict):
        raise ValueError("nzbget-channel.json is missing archiveBytes")
    max_bytes = 32 * 1024 * 1024
    for target, baseline in lock["targets"].items():
        size = archive_bytes.get(target)
        if not isinstance(size, int) or isinstance(size, bool) or not (1 <= size <= max_bytes):
            raise ValueError(f"nzbget-channel.json has invalid archiveBytes for {target}")
        files = targets.get(target)
        if not isinstance(files, dict) or set(files) != set(baseline):
            raise ValueError(f"nzbget-channel.json has unexpected inventory for {target}")
        for name, entry in files.items():
            entry_bytes = entry.get("bytes") if isinstance(entry, dict) else None
            entry_sha = entry.get("sha256") if isinstance(entry, dict) else None
            if (
                not isinstance(entry_bytes, int)
                or isinstance(entry_bytes, bool)
                or not (1 <= entry_bytes <= max_bytes)
                or not isinstance(entry_sha, str)
                or not re.fullmatch(r"[0-9a-fA-F]{64}", entry_sha)
            ):
                raise ValueError(f"nzbget-channel.json has invalid file metadata for {target}/{name}")
    if manifest.get("version") == lock["version"] and targets != lock["targets"]:
        raise ValueError("nzbget-channel.json target hashes do not match nzbget-engine.lock.json")
    print(f"Verified published nzbget-channel.json (version {manifest.get('version')})")


def verify_published(lock, base):
    with tempfile.TemporaryDirectory(prefix="nzbget-release-") as temp:
        for target, files in lock["targets"].items():
            name = f"nzbget-{lock['version']}-{target}.zip"
            archive = Path(temp) / name
            with urllib.request.urlopen(base.rstrip("/") + "/" + name, timeout=30) as source:
                with archive.open("wb") as destination:
                    remaining = 32 * 1024 * 1024
                    while block := source.read(65536):
                        remaining -= len(block)
                        if remaining < 0:
                            raise ValueError(f"optional engine archive exceeds its size limit: {name}")
                        destination.write(block)
            verify_package(archive, files)
            print(f"Verified published {name}")
    verify_channel(lock, base)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--check-lock", type=Path)
    parser.add_argument("--verify-release", metavar="BASE_URL")
    parser.add_argument("targets", nargs="*")
    args = parser.parse_args()
    if args.verify_release:
        if not args.check_lock:
            parser.error("--verify-release requires --check-lock")
        lock = json.loads(args.check_lock.read_text(encoding="utf-8"))
        verify_published(lock, args.verify_release)
        return
    if not args.cache or not args.output or not args.targets or any(target not in ASSETS for target in args.targets):
        parser.error("building requires --cache, --output, and one or more supported targets")
    args.cache.mkdir(parents=True, exist_ok=True)
    args.output.mkdir(parents=True, exist_ok=True)
    targets = {target: build(target, args.cache, args.output) for target in args.targets}
    if args.check_lock:
        lock = json.loads(args.check_lock.read_text(encoding="utf-8"))
        if lock["version"] != VERSION or lock["source"] != SOURCE or any(
            lock["targets"].get(target) != files for target, files in targets.items()
        ):
            raise ValueError("the assembled package does not match nzbget-engine.lock.json")
    print(json.dumps({"version": VERSION, "source": SOURCE, "targets": targets}, indent=2))


if __name__ == "__main__":
    main()
