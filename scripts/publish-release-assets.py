"""Attach signed installers and an updater manifest to the release that triggered CI."""

import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from urllib.parse import urlencode


def github_api(*args):
    output = subprocess.check_output(["gh", "api", *args], text=True, encoding="utf-8")
    return json.loads(output)


def release_details():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    published = event["release"]
    tag = published["tag_name"]
    match = re.fullmatch(r"v((?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4}))", tag)
    if not match or any(int(part) > 65535 for part in match[1].split(".")):
        raise ValueError("Use a stable release tag vMAJOR.MINOR.PATCH with each number at most 65535.")

    repo = os.environ["GITHUB_REPOSITORY"]
    release_path = f"repos/{repo}/releases/{published['id']}"
    release = github_api(release_path)
    if release["tag_name"] != tag or release["draft"] or release["prerelease"]:
        raise ValueError("The triggering release must still be published with its original stable tag.")
    if release.get("immutable"):
        raise ValueError("Immutable releases prevent attaching assets after publication.")
    if github_api(f"repos/{repo}/commits/{tag}")["sha"] != os.environ["GITHUB_SHA"]:
        raise ValueError("The release tag no longer points to this workflow's build commit.")
    return release_path, release, match[1]


def find_installer(directory, extension):
    installers = list(directory.glob(f"*{extension}"))
    if len(installers) != 1 or not installers[0].is_file():
        raise ValueError(f"Expected exactly one {extension} package in {directory}.")
    return installers[0]


def verify_signature(installer, public_key, version):
    detached = installer.with_name(installer.name + ".sig")
    signature = detached.read_text(encoding="utf-8").strip()
    decoded = detached.with_name(detached.name + ".minisign")
    payload = base64.b64decode(signature, validate=True)
    decoded.write_bytes(payload)
    subprocess.run(
        ["minisign", "-V", "-q", "-p", str(public_key), "-x", str(decoded), "-m", str(installer)],
        check=True,
    )
    comment = payload.decode("utf-8").splitlines()[2]
    if f"version:{version}" not in comment.removeprefix("trusted comment: ").split("\t"):
        raise ValueError(f"The signature of {installer.name} must bind it to version {version}.")
    return signature, detached


def sha256(path):
    with path.open("rb") as source:
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return f"sha256:{digest.hexdigest()}"


def upload_asset(upload_url, name, path, digest):
    asset = github_api(
        f"{upload_url}?{urlencode({'name': name})}",
        "--method", "POST",
        "--header", "Content-Type: application/octet-stream",
        "--input", str(path),
    )
    if asset["state"] != "uploaded" or asset["name"] != name or asset["digest"] != digest:
        raise ValueError(f"GitHub did not report the expected upload for {name}.")
    print(f"Uploaded {name}", flush=True)
    return asset


def archive_sources(source, destination):
    def normalize_metadata(entry):
        entry.uid = entry.gid = entry.mtime = 0
        entry.uname = entry.gname = ""
        return entry

    with destination.open("wb") as target:
        with gzip.GzipFile(fileobj=target, mode="wb", filename="", mtime=0, compresslevel=3) as compressed:
            with tarfile.open(fileobj=compressed, mode="w") as archive:
                archive.add(source, arcname="corresponding-source", filter=normalize_metadata)


def attach(staging, release_path, release, version):
    windows_name = f"Open-LaTeX-IDE-{version}-windows-x64-setup.exe"
    linux_name = f"Open-LaTeX-IDE-{version}-linux-x64.AppImage"
    source_name = f"Open-LaTeX-IDE-{version}-corresponding-source.tar.gz"
    manifest_name = "latest.json"
    expected_names = {windows_name, f"{windows_name}.sig", linux_name, f"{linux_name}.sig", source_name, manifest_name}

    pages = github_api(release_path + "/assets?per_page=100", "--paginate", "--slurp")
    existing = {asset["name"]: asset for page in pages for asset in page}
    if manifest_name in existing:
        if all(name in existing and existing[name]["state"] == "uploaded" for name in expected_names):
            print(f"Release {release['tag_name']} already has all update assets.")
            return
        raise ValueError("The existing latest.json has incomplete release assets. No files were overwritten.")

    public_key = staging / "updater.minisign.pub"
    public_key.write_bytes(base64.b64decode(os.environ["OLI_UPDATE_PUBKEY"].strip(), validate=True))
    platforms = {}
    assets = {}
    for platform, folder, extension, name in [
        ("windows-x86_64", "windows", ".exe", windows_name),
        ("linux-x86_64", "linux", ".AppImage", linux_name),
    ]:
        installer = find_installer(staging / folder, extension)
        signature, detached = verify_signature(installer, public_key, version)
        assets[name] = installer
        assets[f"{name}.sig"] = detached
        platforms[platform] = {"asset": name, "signature": signature}

    source = staging / "source"
    source_record = source / "source-bundle-record.json"
    if not source_record.is_file():
        raise ValueError("Corresponding source bundle record is missing.")
    texlab_patch = json.loads(source_record.read_text(encoding="utf-8"))["texlabPatch"]
    patch_path = source / texlab_patch["file"]
    if patch_path.parent != source or sha256(patch_path) != f"sha256:{texlab_patch['sha256'].lower()}":
        raise ValueError("The corresponding TexLab patch is missing or changed.")
    if not (source / "linux-system" / "linux-bundle-notices.json").is_file():
        raise ValueError("The AppImage system-library notice record is missing.")
    source_archive = staging / source_name
    archive_sources(source, source_archive)
    assets[source_name] = source_archive

    for name, path in assets.items():
        if not 0 < path.stat().st_size < 2 * 1024**3:
            raise ValueError(f"The asset {name} must be nonempty and smaller than GitHub's 2 GiB limit.")
    digests = {name: sha256(path) for name, path in assets.items()}
    for name, digest in digests.items():
        if name in existing and (existing[name]["state"] != "uploaded" or existing[name]["digest"] != digest):
            raise ValueError(f"The existing asset {name} differs from this build. Retry the failed attachment job with the original build artifacts.")

    upload_url = release["upload_url"].removesuffix("{?name,label}")
    for name, path in assets.items():
        if name not in existing:
            existing[name] = upload_asset(upload_url, name, path, digests[name])

    manifest = {
        "version": version,
        "notes": release["body"] or "",
        "pub_date": release["published_at"],
        "platforms": {
            platform: {"url": existing[entry["asset"]]["browser_download_url"], "signature": entry["signature"]}
            for platform, entry in platforms.items()
        },
    }
    path = staging / manifest_name
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    upload_asset(upload_url, manifest_name, path, sha256(path))


if __name__ == "__main__":
    try:
        release_path, release, version = release_details()
        if sys.argv[1:] == ["version"]:
            if any(not os.environ.get(key, "").strip() for key in ("OLI_UPDATE_PUBKEY", "TAURI_SIGNING_PRIVATE_KEY")):
                raise ValueError("Configure the OLI_UPDATE_PUBKEY and TAURI_SIGNING_PRIVATE_KEY Actions secrets first.")
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
                print(f"version={version}", file=output)
        elif len(sys.argv) == 3 and sys.argv[1] == "attach":
            attach(Path(sys.argv[2]), release_path, release, version)
        else:
            raise ValueError("Expected 'version' or 'attach <staging directory>'.")
    except (KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"Release assets: {error}") from None
