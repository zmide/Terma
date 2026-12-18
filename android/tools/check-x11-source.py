"""Validate corresponding source and pinned native build inputs without extraction."""
import hashlib
import json
from pathlib import Path
import sys
import zipfile
from importlib.util import spec_from_file_location, module_from_spec


def validate(source, project, expected):
    spec = spec_from_file_location("x11_restore", Path(__file__).with_name("restore-x11-source.py"))
    helper = module_from_spec(spec)
    spec.loader.exec_module(helper)
    with zipfile.ZipFile(source) as archive:
        items = archive.infolist()
        if len(items) > 200 or sum(i.file_size for i in items) > 512 * 1024 * 1024:
            raise ValueError("Source archive exceeds limits")
        names = [helper.safe_name(i.filename) for i in items]
        if len(set(n.casefold() for n in names)) != len(names):
            raise ValueError("Duplicate source archive path")
        index = json.loads(archive.read("inventory.json"))["files"]
        if set(names) != set(index) | {"inventory.json"}:
            raise ValueError("Incomplete source inventory")
        for name, record in index.items():
            data = archive.read(name)
            if len(data) != record["bytes"] or hashlib.sha256(data).hexdigest() != record["sha256"]:
                raise ValueError("Source archive digest mismatch")
        if json.loads(archive.read("source-manifest.json")) != json.loads(expected.read_text(encoding="utf-8")):
            raise ValueError("Unpinned source revisions")
        selected = ["prepare-x11.cjs", "native-build-tools.cjs", "x11-sources.cjs"]
        selected += [p.relative_to(project / "android/tools").as_posix()
                     for p in sorted((project / "android/tools/x11-build").rglob("*"))
                     if p.is_file() and (p.suffix in {".c", ".cpp", ".h", ".inc", ".cjs"}
                                       or p.name == "CMakeLists.txt")]
        for name in selected:
            if archive.read("terma/android/tools/" + name) != (project / "android/tools" / name).read_bytes():
                raise ValueError("Stale native build source: " + name)
    print("PASS Corresponding X11 source: complete hashes, pinned revisions and current native recipe")


if __name__ == "__main__":
    validate(*map(Path, sys.argv[1:]))
