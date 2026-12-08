import hashlib
import json
import os
import posixpath
import shutil
import tarfile
import tempfile
from pathlib import Path, PurePosixPath
from urllib.request import urlopen
from prepare_texlab import prepare_texlab


ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "sidecars-cache" / "linux-x64"


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest().upper()


def archive_for(item):
    archive = CACHE / item["archive"]
    if not archive.exists():
        with tempfile.TemporaryDirectory(dir=CACHE) as temporary:
            download = Path(temporary) / archive.name
            with urlopen(item["url"], timeout=60) as source, download.open("xb") as output:
                shutil.copyfileobj(source, output)
            if sha256(download) != item["sha256"]:
                raise ValueError(f"SHA-256 mismatch for {item['name']}")
            download.replace(archive)
    elif sha256(archive) != item["sha256"]:
        raise ValueError(f"SHA-256 mismatch for {archive}")
    return archive


def extract_archive(archive, destination):
    files = set()
    links = {}
    with tarfile.open(archive, "r:gz") as source:
        for entry in source:
            name = PurePosixPath(entry.name)
            if name.is_absolute() or ".." in name.parts or "\\" in entry.name:
                raise ValueError(f"Unsafe sidecar archive path: {entry.name}")
            target = destination.joinpath(*name.parts)
            if entry.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            if name in files or name in links:
                raise ValueError(f"Duplicate sidecar archive path: {entry.name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            if entry.isfile():
                with source.extractfile(entry) as content, target.open("xb") as output:
                    shutil.copyfileobj(content, output)
                target.chmod(0o644 | (entry.mode & 0o111))
                files.add(name)
            elif entry.issym():
                links[name] = PurePosixPath(posixpath.normpath(name.parent / entry.linkname))
            else:
                raise ValueError(f"Unsupported sidecar archive entry: {entry.name}")
    # Tauri resource copies must keep the JDK's notice aliases even when links are not preserved.
    for name, link in links.items():
        if link not in files:
            raise ValueError(f"Sidecar archive link must refer to an archived file: {name}")
        shutil.copy2(destination.joinpath(*link.parts), destination.joinpath(*name.parts))


def curate_ltex(runtime, manifest):
    notices = ("LICENSE.md", "ACKNOWLEDGMENTS.md")
    included = {
        item["path"]: item["sha256"]
        for item in manifest["files"]
        if item["path"] in notices or item["path"].endswith(".jar")
    }
    excluded = {item["path"]: item["sha256"] for item in manifest["excluded"]}
    actual = {
        path.relative_to(runtime).as_posix(): sha256(path)
        for path in [*runtime.rglob("*.jar"), *(runtime / notice for notice in notices)]
    }
    expected = included | excluded
    if actual != expected:
        differences = sorted(name for name in actual.keys() | expected.keys()
                             if actual.get(name) != expected.get(name))
        raise ValueError(f"Linux LTeX+ JARs differ from the reviewed set: {', '.join(differences)}")
    for path in excluded:
        (runtime / path).unlink()


def file_records(directory):
    files = {}
    for path in directory.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Unexpected link in prepared sidecars: {path}")
        if path.is_file():
            files[path.relative_to(directory)] = (sha256(path), path.stat().st_mode & 0o111)
    return files


def main():
    third_party = ROOT / "third-party"
    manifest = json.loads((third_party / "sidecars.json").read_text(encoding="utf-8"))
    curated = json.loads((third_party / "ltex-curated-runtime.json").read_text(encoding="utf-8"))
    sidecars = {item["name"]: item for item in manifest["linuxX64"]}
    ltex = sidecars["LTeX+ LS"]
    if ltex["version"] != curated["version"]:
        raise ValueError("Linux LTeX+ version differs from the reviewed runtime")
    CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=CACHE) as temporary:
        stage = Path(temporary)
        prepared = stage / "prepared"
        prepared.mkdir()
        prepare_texlab("linux", prepared / "texlab")
        extract_archive(archive_for(ltex), stage)
        runtime = stage / curated["root"]
        curate_ltex(runtime, curated)
        runtime.rename(prepared / "ltex")
        entry_points = (prepared / "texlab", prepared / "ltex/bin/ltex-ls-plus")
        for executable in entry_points:
            if not executable.is_file() or not os.access(executable, os.X_OK):
                raise ValueError(f"Non-executable sidecar entry point: {executable}")
        destination = CACHE / "prepared"
        if destination.is_symlink():
            raise ValueError(f"Unexpected link in prepared sidecars: {destination}")
        if destination.exists():
            texlab = Path("texlab")
            installed, expected = file_records(destination), file_records(prepared)
            old_texlab, new_texlab = installed.pop(texlab, None), expected.pop(texlab)
            if installed != expected:
                raise ValueError(f"Prepared sidecars changed. Remove {destination} and rerun.")
            if old_texlab != new_texlab:
                (prepared / texlab).replace(destination / texlab)
        else:
            prepared.rename(destination)
    print(f"Verified Linux x64 TexLab and curated LTeX+ at {destination}")


if __name__ == "__main__":
    main()
