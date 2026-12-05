import hashlib
import json
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path, PurePosixPath
from urllib.parse import quote


APPRUN_SHA256 = "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f"
APPRUN_SOURCE = "https://github.com/AppImage/AppImageKit/tree/5735cc5bed206497cddfbd2a75e1982c2606c35d"
APPRUN_WRAPPER_SOURCE = (
    "https://github.com/linuxdeploy/linuxdeploy/blob/07333c6e942c7d71782b66be924c5d867f9dfdfc/"
    "src/core/appdir_root_setup.cpp"
)
GTK_HOOK_SOURCE = (
    "https://github.com/tauri-apps/tauri/blob/447fa9f3f993fe77724189e355078b38ce20baea/"
    "crates/tauri-bundler/src/bundle/linux/appimage/linuxdeploy-plugin-gtk.sh"
)
GENERATED_CACHES = {"gschemas.compiled", "giomodule.cache", "immodules.cache", "loaders.cache"}


def output(*args):
    return subprocess.check_output(args, text=True)


def installed_file_owners():
    paths = defaultdict(set)
    names = defaultdict(set)
    queries = [
        "/usr/lib/*", "/usr/libexec/*", "/lib/*",
        "/usr/share/glib-2.0/schemas/*", "/usr/share/doc/*",
    ]
    for line in output("dpkg-query", "--search", *queries).splitlines():
        owners, separator, filename = line.partition(": ")
        if not separator or not filename.startswith("/"):
            continue
        path = PurePosixPath(filename).relative_to("/").as_posix()
        if path.startswith("lib/"):
            path = f"usr/{path}"
        path = path.replace("usr/lib/x86_64-linux-gnu/", "usr/lib/", 1)
        packages = owners.split(", ")
        paths[path].update(packages)
        names[PurePosixPath(path).name].update(packages)
    return paths, names


def record_packages(root, destination):
    paths, names = installed_file_owners()
    grouped = defaultdict(list)
    generated = {}
    unresolved = []
    for path in sorted((root / "usr").rglob("*")):
        if not path.is_file() and not path.is_symlink():
            continue
        relative = path.relative_to(root).as_posix()
        if {"sidecars", "licenses"}.intersection(PurePosixPath(relative).parts):
            continue
        if relative in {
            "usr/bin/open-latex-ide",
            "usr/share/applications/Open LaTeX IDE.desktop",
            "usr/share/icons/hicolor/256x256/apps/open-latex-ide.png",
            "usr/share/icons/hicolor/512x512/apps/open-latex-ide.png",
        }:
            continue
        if path.name in GENERATED_CACHES:
            generated[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
            continue
        normalized = relative.replace("usr/lib/x86_64-linux-gnu/", "usr/lib/", 1)
        owners = paths.get(normalized)
        if not owners and normalized.startswith("usr/share/doc/") and path.name == "copyright":
            # Debian packages may share a copyright through a symlink at the package doc directory.
            owners = paths.get(PurePosixPath(normalized).parent.as_posix())
        if not owners and path.name != "copyright":
            owners = names.get(path.name)
        owners = owners or set()
        if len(owners) != 1:
            unresolved.append(f"{relative} ({', '.join(sorted(owners)) or 'no installed package'})")
        else:
            grouped[next(iter(owners))].append(relative)
    if unresolved:
        raise ValueError("Missing or ambiguous AppImage file provenance:\n" + "\n".join(unresolved))

    notices = destination / "notices"
    notices.mkdir(parents=True, exist_ok=True)
    packages = []
    fields = "${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n"
    for row in output("dpkg-query", "--show", f"--showformat={fields}", *sorted(grouped)).splitlines():
        binary, version, source, source_version = row.split("\t")
        notice = Path("/usr/share/doc") / binary.partition(":")[0] / "copyright"
        if not notice.is_file():
            raise ValueError(f"Installed package copyright missing for {binary}")
        notice_name = binary.replace(":", "-") + ".copyright"
        (notices / notice_name).write_bytes(notice.read_bytes())
        packages.append({
            "package": binary,
            "version": version,
            "sourcePackage": source,
            "sourceVersion": source_version,
            "sourceUrl": f"https://launchpad.net/ubuntu/+source/{quote(source)}/{quote(source_version)}",
            "notice": f"notices/{notice_name}",
            "files": grouped[binary],
        })
    return packages, generated


def record_appimage_tools(image, root):
    apprun = hashlib.sha256((root / "AppRun.wrapped").read_bytes()).hexdigest()
    if apprun != APPRUN_SHA256:
        raise ValueError("AppRun differs from the recorded AppImageKit release binary")
    hook = root / "apprun-hooks/linuxdeploy-plugin-gtk.sh"
    offset = int(output(str(image), "--appimage-offset").strip())
    with image.open("rb") as stream:
        digest = hashlib.sha256(stream.read(offset))
        runtime = digest.hexdigest()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    version = subprocess.check_output([str(image), "--appimage-version"], stderr=subprocess.STDOUT, text=True).strip()
    runtime_repository = "https://github.com/AppImage/type2-runtime"
    commit = re.fullmatch(rf"AppImage runtime version: (?:{re.escape(runtime_repository)}/commit/)?([0-9a-f]{{7,40}})", version)
    if not commit:
        raise ValueError(f"AppImage runtime did not report a source revision: {version}")
    return digest.hexdigest(), {
        "appRun": {
            "sha256": apprun,
            "sourceUrl": APPRUN_SOURCE,
            "notice": "third-party/notices/appimage/AppImageKit-LICENSE",
        },
        "appRunWrapper": {
            "sha256": hashlib.sha256((root / "AppRun").read_bytes()).hexdigest(),
            "sourceUrl": APPRUN_WRAPPER_SOURCE,
            "notice": "third-party/notices/appimage/linuxdeploy-LICENSE",
        },
        "runtime": {
            "sha256": runtime,
            "versionOutput": version,
            "sourceUrl": f"{runtime_repository}/commit/{commit[1]}",
            "notice": "third-party/notices/appimage/AppImage-runtime-LICENSE",
        },
        "gtkHook": {"sha256": hashlib.sha256(hook.read_bytes()).hexdigest(), "sourceUrl": GTK_HOOK_SOURCE},
    }


def main():
    if len(sys.argv) != 4:
        raise SystemExit("Usage: record-linux-bundle-notices.py <extracted AppImage> <record directory> <AppImage>")
    root, destination, image = [Path(value).resolve() for value in sys.argv[1:]]
    packages, generated = record_packages(root, destination)
    if not packages:
        raise ValueError("No Linux system packages were found in the extracted AppImage")
    image_digest, tools = record_appimage_tools(image, root)
    record = {
        "appImage": {"name": image.name, "sha256": image_digest},
        "packages": packages,
        "generatedCaches": generated,
        "appImageTools": tools,
    }
    (destination / "linux-bundle-notices.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(f"Recorded package provenance and notices for {len(packages)} Linux system packages")


if __name__ == "__main__":
    main()
