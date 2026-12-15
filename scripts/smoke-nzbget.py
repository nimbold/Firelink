#!/usr/bin/env python3
"""Smoke-test the optional NZBGet package on a native release runner."""
import argparse
import base64
import json
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import urllib.request
from urllib.error import URLError
import zipfile

NZB = b"""<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
<file poster="Firelink Fixture" date="1500000000" subject="Firelink fixture &quot;fixture.bin&quot; (1/1)">
<groups><group>alt.binaries.test</group></groups>
<segments><segment bytes="32" number="1">synthetic-fixture@firelink.invalid</segment></segments>
</file></nzb>"""


def smoke(archive):
    with tempfile.TemporaryDirectory(prefix="firelink-nzbget-smoke-") as temporary:
        root = Path(temporary).resolve()
        engine = root / "engine"
        with zipfile.ZipFile(archive) as package:
            package.extractall(engine)
        executable = engine / "nzbget"
        if not executable.is_file():
            executable = engine / "nzbget.exe"
        else:
            executable.chmod(0o700)
        token = secrets.token_hex(16)
        with socket.socket() as socket_probe:
            socket_probe.bind(("127.0.0.1", 0))
            port = socket_probe.getsockname()[1]
        config = root / "smoke.conf"
        config.write_text(
            f"MainDir={root}/job\n"
            "DestDir=${MainDir}/complete\nInterDir=${MainDir}/incomplete\n"
            "QueueDir=${MainDir}/queue\nTempDir=${MainDir}/temp\n"
            "LockFile=${MainDir}/process.lock\n"
            "ScriptDir=\nExtensions=\nWebDir=\nNzbDir=${MainDir}/incoming\n"
            "NzbDirInterval=0\nNzbDirArchiveScan=no\nOutputMode=loggable\nWriteLog=none\nFormAuth=no\n"
            f"ControlIP=127.0.0.1\nControlPort={port}\nControlUsername=firelink\nControlPassword={token}\n",
            encoding="utf-8",
        )
        authorization = "Basic " + base64.b64encode(f"firelink:{token}".encode()).decode()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def rpc(method, params):
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/jsonrpc",
                data=json.dumps({"id": 1, "method": method, "params": params}).encode(),
                headers={"Content-Type": "application/json", "Authorization": authorization},
            )
            with opener.open(req, timeout=2) as response:
                reply = json.load(response)
            if reply.get("error") is not None:
                raise RuntimeError(f"NZBGet rejected {method}: {reply['error']}")
            return reply["result"]

        def start():
            return subprocess.Popen([str(executable), "-c", str(config), "-s"],
                                    cwd=engine, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)

        def wait_for_version(child):
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if child.poll() is not None:
                    raise RuntimeError(f"NZBGet exited during setup ({child.returncode})")
                try:
                    return rpc("version", [])
                except (URLError, TimeoutError):
                    time.sleep(0.1)
            raise TimeoutError("NZBGet did not bind its test endpoint")

        def stop(child):
            if child.poll() is None:
                rpc("shutdown", [])
            if child.wait(timeout=5) != 0:
                raise RuntimeError(f"NZBGet failed to shut down ({child.returncode})")

        child = start()
        try:
            version = wait_for_version(child)
            if rpc("listgroups", [0]):
                raise RuntimeError("Expected an empty, isolated test queue")
            job_id = rpc("append", ["fixture.nzb", base64.b64encode(NZB).decode(),
                                    "", 0, False, True, "firelink-fixture", 0, "SCORE", False, []])
            rows = rpc("listgroups", [0])
            assert job_id > 0 and len(rows) == 1, rows
            assert rows[0]["NZBID"] == job_id and rows[0]["Status"] == "PAUSED", rows
            if Path(rows[0]["DestDir"]).resolve().parent != root / "job" / "incomplete":
                raise RuntimeError("Unexpected NZBGet destination")
            stop(child)
            child = start()
            assert wait_for_version(child) == version
            assert rpc("listgroups", [0])[0]["NZBID"] == job_id
            stop(child)
            print(f"NZBGet {version}: native startup, NZB import, and queue recovery passed.")
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    smoke(parser.parse_args().archive)
