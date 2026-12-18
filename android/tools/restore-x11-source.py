"""Restore an internal source snapshot without extracting paths or creating links outside its root."""
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile
import zipfile


def safe_name(name):
    if (not name or name.startswith("/") or "\\" in name or ":" in name
            or any(ord(char) < 32 for char in name)
            or any(part in ("", ".", "..") for part in name.rstrip("/").split("/"))):
        raise ValueError("Unsafe source entry")
    normalized = name.rstrip("/")
    for part in normalized.split("/"):
        if part.endswith((".", " ")) or part.split(".")[0].upper() in {"CON", "PRN", "AUX", "NUL", *[f"COM{i}" for i in range(1, 10)], *[f"LPT{i}" for i in range(1, 10)]}:
            raise ValueError("Platform-ambiguous source path")
    return normalized


def restore_tar(data, root):
    root.mkdir(parents=True, exist_ok=True)
    seen = set()
    links = []
    total = 0
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        for item in archive:
            name = safe_name(item.name)
            if name.casefold() in seen:
                raise ValueError("Duplicate source path")
            seen.add(name.casefold())
            target = root.joinpath(*PurePosixPath(name).parts)
            if item.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif item.isreg():
                total += item.size
                if item.size > 32 * 1024 * 1024 or total > 256 * 1024 * 1024:
                    raise ValueError("Source tree exceeds size limit")
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as output, archive.extractfile(item) as source:
                    shutil.copyfileobj(source, output)
            elif item.issym():
                # Materialize checked source links as regular files, never filesystem links.
                if item.linkname.startswith("/") or "\\" in item.linkname or ":" in item.linkname:
                    raise ValueError("Unsafe source link")
                links.append((target, target.parent.joinpath(item.linkname).resolve()))
            else:
                raise ValueError("Unsupported source entry type")
    for target, source in links:
        if not source.is_relative_to(root.resolve()) or source.is_symlink() or not source.is_file():
            raise ValueError("Source link escapes its project or has no regular target")
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as output, source.open("rb") as original:
            shutil.copyfileobj(original, output)


def restore(source, destination):
    if destination.exists() or destination.parent.is_symlink():
        raise ValueError("Restore destination must not exist")
    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        if len(entries) > 200 or sum(item.file_size for item in entries) > 512 * 1024 * 1024:
            raise ValueError("Source archive exceeds limits")
        names = [safe_name(item.filename) for item in entries]
        if len(set(name.casefold() for name in names)) != len(names):
            raise ValueError("Duplicate source archive path")
        index = json.loads(archive.read("inventory.json"))["files"]
        if set(names) != set(index) | {"inventory.json"}:
            raise ValueError("Source inventory does not cover the archive")
        for name, record in index.items():
            data = archive.read(name)
            if len(data) != record["bytes"] or hashlib.sha256(data).hexdigest() != record["sha256"]:
                raise ValueError("Source archive digest mismatch")
        sources = json.loads(archive.read("source-manifest.json"))
        projects = {"termux-x11": "", **{name: "lorie/src/main/cpp/" + name
                                       for name in sources["submodules"]}}
        destination.mkdir()
        for name, subdir in projects.items():
            if safe_name(name) != name or "/" in name:
                raise ValueError("Unsafe source project name")
            target = destination / "upstream" / name
            restore_tar(archive.read(f"upstream/{name}.tar"), target)
        checkout = destination / "checkout"
        shutil.copytree(destination / "upstream/termux-x11", checkout)
        for name, subdir in projects.items():
            if not subdir:
                continue
            shutil.copytree(destination / "upstream" / name, checkout / subdir, dirs_exist_ok=True)
        for name in names:
            if name.startswith("terma/"):
                file = destination.joinpath(*PurePosixPath(name).parts)
                file.parent.mkdir(parents=True, exist_ok=True)
                with file.open("xb") as output:
                    output.write(archive.read(name))
        cache = destination / "cache"
        cache.mkdir()
        keyboard = f'xkeyboard-config-{sources["keyboard"]["version"]}.tar.xz'
        data = archive.read("upstream/" + keyboard)
        if hashlib.sha256(data).hexdigest() != sources["keyboard"]["sha256"]:
            raise ValueError("Keyboard source revision mismatch")
        (cache / keyboard).write_bytes(data)
        (destination / "source-manifest.json").write_text(json.dumps(sources), encoding="utf-8")
    print(f"PASS Restored {len(projects)} source trees without filesystem links")


if __name__ == "__main__":
    restore(Path(sys.argv[1]), Path(sys.argv[2]))
