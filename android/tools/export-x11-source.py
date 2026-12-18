"""Capture pinned upstream snapshots, actual build patches and Terma build sources."""
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tarfile
import zipfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], check=True,
                          capture_output=True).stdout


def checked_file(file):
    if file.is_symlink() or not file.is_file():
        raise ValueError(f"Not a regular source file: {file}")
    return file.read_bytes()


def safe_name(name):
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name:
        raise ValueError(f"Unsafe archive name: {name}")
    return name


def export(project, cache, output, sources):
    records = {}
    if output.exists() or output.parent.is_symlink():
        raise ValueError("Source destination must be a fresh regular directory")
    checkout = cache / "termux-x11"
    projects = {"termux-x11": (checkout, sources["commit"], sources["url"])}
    projects.update({name: (checkout / "lorie/src/main/cpp" / name, commit, url)
                     for name, (commit, url) in sources["submodules"].items()})
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        def add(name, data):
            safe_name(name)
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
            records[name] = {"bytes": len(data), "sha256": digest(data)}

        for name, (root, commit, url) in projects.items():
            if root.is_symlink() or git(root, "rev-parse", "HEAD").decode().strip() != commit:
                raise ValueError(f"Source revision mismatch: {name}")
            if git(root, "remote", "get-url", "origin").decode().strip() != url:
                raise ValueError(f"Source remote mismatch: {name}")
            snapshot = git(root, "archive", "--format=tar", commit)
            with tarfile.open(fileobj=io.BytesIO(snapshot)) as original:
                for member in original:
                    safe_name(member.name)
            add(f"upstream/{name}.tar", snapshot)
            # These are the actual tracked changes in the tree used by CMake,
            # including patches applied to the pinned submodules. No Git config enters the archive.
            patch = git(root, "diff", "--binary", "--no-ext-diff", "--no-textconv",
                        "--ignore-submodules=all", commit, "--")
            if patch:
                add(f"patches/{name}.patch", patch)

        keyboard = cache / f'xkeyboard-config-{sources["keyboard"]["version"]}.tar.xz'
        data = checked_file(keyboard)
        if digest(data) != sources["keyboard"]["sha256"]:
            raise ValueError("Keyboard source archive hash mismatch")
        add("upstream/" + keyboard.name, data)
        selected = [project / "LICENSE", project / "THIRD_PARTY_NOTICES.md"]
        selected.extend(project / "android/tools" / name for name in
                        ("prepare-x11.cjs", "x11-sources.cjs", "native-build-tools.cjs",
                         "stage-x11.cjs", "export-x11-source.py", "restore-x11-source.py"))
        selected.extend(sorted((project / "android/tools/x11-build").rglob("*")))
        for file in selected:
            if file.is_dir():
                if file.is_symlink():
                    raise ValueError("Source directory link is not allowed")
                continue
            if "__pycache__" in file.parts or file.suffix == ".pyc":
                continue
            add("terma/" + file.relative_to(project).as_posix(), checked_file(file))
        add("source-manifest.json", (json.dumps(sources, indent=2) + "\n").encode())
        add("README.txt", (
            "Terma private X11 engine source snapshot\n\n"
            "upstream/*.tar contains the complete pinned Git trees (submodules are separate).\n"
            "patches/*.patch captures tracked changes in the actual build checkout.\n"
            "terma/android/tools contains the build recipe and private transport/input adapters.\n"
            "The xkeyboard-config source archive is included with its original hash.\n"
            "No Git credentials, SDK, NDK, generated binaries or runtime data are included.\n\n"
            "Restore each upstream tree and its submodules at the revisions in source-manifest.json;\n"
            "the Terma prepare-x11.cjs recipe re-applies upstream and private adapter changes.\n"
            "Restore with terma/android/tools/restore-x11-source.py, then set TERMA_X11_SOURCE_TREE\n"
            "to its output directory when running the archived prepare-x11.cjs.\n"
            "Current build prerequisites: Windows, Node.js, Python 3, Git, CMake 3.31.6,\n"
            "Android NDK r27d/API 26, SDK build-tools 35.0.1, MSVC and patch.\n"
            "This is internal delivery preparation. Offline rebuilding from this archive has\n"
            "not been verified; it is not a completed release or compliance claim.\n"
        ).encode())
        index = (json.dumps({"format": 1, "files": records}, indent=2) + "\n").encode()
        info = zipfile.ZipInfo("inventory.json", (1980, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        archive.writestr(info, index)
    # Re-read every entry after closing the archive; no extraction is needed.
    with zipfile.ZipFile(output) as archive:
        if archive.testzip() is not None or len(archive.namelist()) != len(records) + 1:
            raise ValueError("Incomplete source archive")
        for name, record in records.items():
            data = archive.read(name)
            if len(data) != record["bytes"] or digest(data) != record["sha256"]:
                raise ValueError(f"Source archive verification failed: {name}")
    print(f"PASS X11 source snapshot: {len(projects)} pinned projects, {len(records)} entries")


if __name__ == "__main__":
    project, cache, output, manifest = map(Path, sys.argv[1:])
    export(project.resolve(), cache.resolve(), output, json.loads(manifest.read_text(encoding="utf-8")))
