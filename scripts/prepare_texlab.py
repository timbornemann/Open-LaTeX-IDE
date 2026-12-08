"""Build the patched TexLab sidecar from its pinned source and Cargo.lock."""

import hashlib
import json
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[1]
THIRD_PARTY = ROOT / "third-party"
CACHE = ROOT / "sidecars-cache"
TARGETS = {
    "windows": ("x86_64-pc-windows-msvc", "texlab.exe"),
    "linux": ("x86_64-unknown-linux-gnu", "texlab"),
}


def sha256(path):
    with path.open("rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest().upper()


def source_archive(item):
    directory = CACHE / "source-bundle"
    directory.mkdir(parents=True, exist_ok=True)
    archive = directory / item["file"]
    if not archive.exists():
        with tempfile.TemporaryDirectory(dir=directory) as temporary:
            download = Path(temporary) / archive.name
            with urlopen(item["url"], timeout=60) as source, download.open("xb") as output:
                shutil.copyfileobj(source, output)
            if sha256(download) != item["sha256"]:
                raise ValueError(f"TexLab source checksum mismatch: {archive.name}")
            download.replace(archive)
    if sha256(archive) != item["sha256"]:
        raise ValueError(f"TexLab source checksum mismatch: {archive}")
    return archive


def extract_source(archive, destination):
    with tarfile.open(archive, "r:gz") as source:
        for entry in source:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts or any(char in entry.name for char in "\\:"):
                raise ValueError(f"Unsafe TexLab source path: {entry.name}")
            target = destination.joinpath(*path.parts)
            if entry.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif entry.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.extractfile(entry) as content, target.open("xb") as output:
                    shutil.copyfileobj(content, output)
            else:
                raise ValueError(f"Unsupported TexLab source entry: {entry.name}")


def build_texlab(platform):
    target, executable = TARGETS[platform]
    manifest = json.loads((THIRD_PARTY / "sidecars.json").read_text(encoding="utf-8"))["texlab"]
    sources = json.loads((THIRD_PARTY / "source-bundle.json").read_text(encoding="utf-8"))["sources"]
    source = next(item for item in sources if item["file"] == manifest["sourceArchive"])
    archive = source_archive(source)
    patch = THIRD_PARTY / manifest["patch"]
    inputs = {
        "target": target,
        "sourceSha256": source["sha256"],
        "patchSha256": sha256(patch),
        "rustc": subprocess.check_output(["rustc", "-vV"], text=True).strip(),
        "cargo": subprocess.check_output(["cargo", "-V"], text=True).strip(),
    }
    key = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).hexdigest()[:20]
    cache = CACHE / "texlab-build"
    cache.mkdir(parents=True, exist_ok=True)
    built = cache / key
    binary = built / executable
    if not built.exists():
        with tempfile.TemporaryDirectory(dir=cache) as temporary:
            stage = Path(temporary)
            extract_source(archive, stage)
            checkout = stage / f"texlab-{manifest['version']}"
            # Use an isolated Git root so apply cannot affect the parent checkout.
            subprocess.run(["git", "init", "--quiet"], cwd=checkout, check=True)
            subprocess.run(["git", "apply", str(patch)], cwd=checkout, check=True)
            subprocess.run(
                ["cargo", "build", "--locked", "--release", "--target", target,
                 "--package", "texlab", "--bin", "texlab", "--target-dir", str(stage / "target")],
                cwd=checkout,
                check=True,
            )
            result = stage / "result"
            result.mkdir()
            compiled = stage / "target" / target / "release" / executable
            shutil.copy2(compiled, result / executable)
            record = {**inputs, "binarySha256": sha256(compiled)}
            (result / "build.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
            try:
                result.rename(built)
            except OSError:
                if not built.is_dir():
                    raise
    record = json.loads((built / "build.json").read_text(encoding="utf-8"))
    if record != {**inputs, "binarySha256": sha256(binary)}:
        raise ValueError(f"Prepared TexLab failed verification: {built}")
    return binary


def prepare_texlab(platform, destination):
    binary = build_texlab(platform)
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_file() and sha256(destination) == sha256(binary):
        return
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        staged = Path(temporary) / binary.name
        shutil.copy2(binary, staged)
        staged.replace(destination)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in TARGETS:
        raise SystemExit("Usage: prepare_texlab.py <windows|linux> <destination>")
    destination = Path(sys.argv[2]).absolute()
    prepare_texlab(sys.argv[1], destination)
    print(f"Prepared verified TexLab sidecar at {destination}")
