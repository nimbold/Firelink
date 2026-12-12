#!/usr/bin/env python3
"""Prepare a local-only NZBGet release from all three verified workflow ZIPs."""
import argparse
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = runpy.run_path(str(ROOT / "scripts/package-nzbget.py"))
SOURCES = {
    "nzbget-26.3.tar.gz": (
        "https://codeload.github.com/nzbgetcom/nzbget/tar.gz/674787848dddabf9047b8fc1a75cf92fe6e41c55",
        "03660ccde22fbeba401d0e127c66e3a4410609838130e74e6a8793b60c4097dc"),
    "7z2602-src.tar.xz": (
        "https://github.com/ip7z/7zip/releases/download/26.02/7z2602-src.tar.xz",
        "cf967c98bca02a4b8b16375f441825a8e141362f14be1969bbec8e1ca0bff9dd"),
    "unrarsrc-6.2.12.tar.gz": (
        "https://www.rarlab.com/rar/unrarsrc-6.2.12.tar.gz",
        "a008b5f949bca9bb4ffa1bebbfc8b3c14b89df10a10354809b845232d5f582e5"),
    "unrarsrc-7.2.3.tar.gz": (
        "https://www.rarlab.com/rar/unrarsrc-7.2.3.tar.gz",
        "3995af0aa32b1505a566da053725551a1f0698dc42b2fdf7ba7d65db0d004e33"),
}


def prepare(args, output):
    lock = json.loads((ROOT / "nzbget-engine.lock.json").read_text())
    if (lock["version"] != "26.3" or lock["source"] != PACKAGE["SOURCE"]
            or set(lock["targets"]) != set(PACKAGE["ASSETS"])):
        raise ValueError("Review and pin corresponding sources for this version and platform set")
    args.cache.mkdir(parents=True, exist_ok=True)
    for name, (url, digest) in SOURCES.items():
        PACKAGE["fetch"](url, args.cache / name, digest)
        shutil.copyfile(args.cache / name, output / name)
        if PACKAGE["sha256"](output / name) != digest:
            raise ValueError("Source changed while preparing release")
    for target, files in lock["targets"].items():
        filename = f"nzbget-{lock['version']}-{target}.zip"
        archive = output / filename
        shutil.copyfile(args.packages / filename, archive)
        PACKAGE["verify_package"](archive, files)
        lock["archiveBytes"][target] = archive.stat().st_size
    for file in ("THIRD_PARTY_NOTICES.md", "nzbget-engine.lock.json",
                 "scripts/package-nzbget.py", "scripts/smoke-nzbget.py"):
        shutil.copyfile(ROOT / file, output / Path(file).name)
    manifest = json.dumps({**lock, "kind": "firelink-nzbget-v1"}, sort_keys=True, separators=(",", ":"))
    unsigned = output / "nzbget-manifest.json"
    unsigned.write_bytes(manifest.encode())
    if args.sign:
        subprocess.run(["node", "node_modules/@tauri-apps/cli/tauri.js",
                        "signer", "sign", str(unsigned.resolve())], cwd=ROOT, check=True)
        signature = unsigned.with_suffix(".json.sig").read_text().strip()
        (output / "nzbget-channel.json").write_text(json.dumps(
            {"manifest": manifest, "signature": signature}), encoding="utf-8")
    sums = "".join(f"{PACKAGE['sha256'](file)}  {file.name}\n" for file in sorted(output.iterdir()))
    (output / "SHA256SUMS").write_bytes(sums.encode())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("packages", "cache", "output"):
        parser.add_argument("--" + option, type=Path, required=True)
    parser.add_argument("--sign", action="store_true", help="Sign with the Tauri signing environment")
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if args.output.exists():
        parser.error("Choose a new output directory")
    with tempfile.TemporaryDirectory(dir=args.output.parent) as temp:
        stage = Path(temp) / "release"
        stage.mkdir()
        prepare(args, stage)
        stage.rename(args.output)
    print(f"Verified local assets in {args.output}. No publication was performed.")
