"""Credential-free customer Dockerfile builder. The outer durable controller owns its lifetime."""

import hashlib
import json
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

BASE = Path("/work/w56")
SOURCE_MAX = 64 << 20
EXPANDED_MAX = 128 << 20
MAX_FILES = 5000
MAX_IMAGE = 1 << 30


def safe_parts(value):
    parts = value.rstrip("/").split("/")
    if not parts or any(
        not p or p in (".", "..") or "\\" in p or "\x00" in p for p in parts
    ):
        raise ValueError("invalid path")
    return parts


def unpack(archive, destination):
    root = None
    total = 0
    count = 0
    with tarfile.open(archive, mode="r|gz") as tar:
        for member in tar:
            count += 1
            parts = safe_parts(member.name)
            if (
                count > MAX_FILES
                or len(member.name) > 1024
                or not (member.isdir() or member.isreg())
            ):
                raise ValueError("unsupported archive")
            if root is None:
                root = parts[0]
            if parts[0] != root or (len(parts) == 1 and not member.isdir()):
                raise ValueError("invalid source root")
            if len(parts) == 1:
                continue
            path = destination.joinpath(*parts[1:])
            if member.isdir():
                path.mkdir(parents=True, exist_ok=True)
                continue
            total += member.size
            if member.size < 0 or total > EXPANDED_MAX:
                raise ValueError("source limit")
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as target:
                shutil.copyfileobj(tar.extractfile(member), target, 65536)
            path.chmod(0o755 if member.mode & 0o111 else 0o644)
    if root is None:
        raise ValueError("empty source")


def command(*args):
    subprocess.run(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
    )


def build(context, dockerfile, expected):
    BASE.mkdir(parents=True, exist_ok=False)
    source = BASE / "source"
    source.mkdir()
    archive = BASE / "source.tar.gz"
    digest = hashlib.sha256()
    size = 0
    with archive.open("xb") as output:
        while block := sys.stdin.buffer.read(65536):
            size += len(block)
            if size > SOURCE_MAX:
                raise ValueError("source limit")
            digest.update(block)
            output.write(block)
    if expected and expected != digest.hexdigest():
        raise ValueError("source digest changed")
    unpack(archive, source)
    ctx = source if context == "." else source.joinpath(*safe_parts(context))
    recipe = ctx.joinpath(*safe_parts(dockerfile))
    if not ctx.is_dir() or not recipe.is_file():
        raise ValueError("missing build context")
    # Supply the public ephemeral CA bundle to the standard secret mount in RUN.
    # It contains only public roots. Neither build stage has provider credentials.
    original = recipe.read_bytes()
    lines = original.splitlines(keepends=True)
    # Transform only Dockerfile instruction lines. Preserve literal heredoc bodies.
    import re

    prepared = []
    heredoc = []
    continued = False
    for line in lines:
        stripped = line.rstrip(b"\r\n")
        if heredoc:
            prepared.append(line)
            if stripped.lstrip(b"\t") == heredoc[0]:
                heredoc.pop(0)
            continue
        new = line
        if not continued and re.match(rb"^\s*RUN(?:\s|$)", line, re.IGNORECASE):
            new = re.sub(
                rb"^(\s*RUN)(?=\s)",
                rb"\1 --mount=type=secret,id=w56_public_ca,target=/etc/ssl/certs/ca-certificates.crt",
                line,
                count=1,
                flags=re.IGNORECASE,
            )
        if not continued and re.match(rb"^\s*(?:RUN|COPY|ADD)\s", line, re.IGNORECASE):
            heredoc.extend(re.findall(rb"<<-?['\"]?([A-Za-z0-9_]+)", stripped))
        prepared.append(new)
        continued = stripped.rstrip().endswith(b"\\")
    built = BASE / "Dockerfile.project"
    built.write_bytes(b"".join(prepared))
    # Docker resolves an instruction-file-specific ignore file next to -f.
    # Carry the original exclusion policy when the CA mount changes its location.
    specific_ignore = recipe.with_name(recipe.name + ".dockerignore")
    if specific_ignore.is_file():
        shutil.copyfile(specific_ignore, built.with_name(built.name + ".dockerignore"))
    command(
        "docker",
        "build",
        "--platform=linux/amd64",
        "--network=default",
        "--secret",
        "id=w56_public_ca,src=/etc/ssl/certs/ca-certificates.crt",
        "-f",
        str(built),
        "-t",
        "w56-project:input",
        str(ctx),
    )
    wrap = BASE / "wrapper"
    wrap.mkdir()
    shutil.copyfile("/opt/omh/omh-job-io", wrap / "omh-job-io")
    (wrap / "Dockerfile").write_text(
        'FROM w56-project:input\nCOPY --chmod=0555 omh-job-io /omh-job-io\nENTRYPOINT ["/omh-job-io","idle"]\n'
    )
    command(
        "docker",
        "build",
        "--platform=linux/amd64",
        "--network=none",
        "-t",
        "w56-version:ready",
        str(wrap),
    )
    target = subprocess.check_output(
        [
            "docker",
            "image",
            "inspect",
            "--format",
            "{{.Os}}/{{.Architecture}}",
            "w56-version:ready",
        ],
        stderr=subprocess.DEVNULL,
        text=True,
    ).strip()
    if target != "linux/amd64":
        raise ValueError("unsupported image platform")
    result = BASE / "image.tar"
    # RLIMIT_FSIZE stops docker's client writing an unbounded file. The provider
    # instance disk remains a hard cap for image layers and the inner daemon.
    import resource

    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_IMAGE, MAX_IMAGE))
    command("docker", "save", "-o", str(result), "w56-version:ready")
    print(json.dumps({"size": result.stat().st_size}))


if __name__ == "__main__":
    try:
        build(*sys.argv[1:])
    except (OSError, ValueError, tarfile.TarError, subprocess.CalledProcessError):
        sys.exit(2)
