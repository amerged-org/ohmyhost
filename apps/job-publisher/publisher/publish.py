"""Move a saved image as opaque OCI content. No image is started by the publisher."""

import json
import re
import subprocess
import sys
from pathlib import Path

root = Path("/tmp/w56-publish")


def save(expected):
    limit = int(expected)
    if not 0 < limit <= 1 << 30:
        raise ValueError()
    root.mkdir(mode=0o700)
    n = 0
    with (root / "image.tar").open("xb") as f:
        while block := sys.stdin.buffer.read(65536):
            n += len(block)
            if n > limit:
                raise ValueError()
            f.write(block)
    if n != limit:
        raise ValueError()


def prepare():
    image = root / "layout"
    image.mkdir()
    subprocess.run(
        [
            "skopeo",
            "--insecure-policy",
            "copy",
            "--dest-compress",
            "--format",
            "v2s2",
            "--digestfile",
            str(root / "expected"),
            "docker-archive:" + str(root / "image.tar"),
            "dir:" + str(image),
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=180,
    )
    digest = (root / "expected").read_text().strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError()
    print(json.dumps({"imageDigest": digest}))


def read_file(value):
    if value == "manifest":
        path = root / "layout" / "manifest.json"
    elif re.fullmatch(r"sha256:[0-9a-f]{64}", value):
        path = root / "layout" / value[7:]
    else:
        raise ValueError()
    with path.open("rb") as f:
        while block := f.read(65536):
            sys.stdout.buffer.write(block)


if __name__ == "__main__":
    try:
        action, value = sys.argv[1:]
        if action == "save":
            save(value)
        elif action == "prepare":
            prepare()
        elif action == "read":
            read_file(value)
        else:
            raise ValueError()
    except (OSError, ValueError, subprocess.SubprocessError, KeyError):
        sys.exit(2)
