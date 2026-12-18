"""Pinned XKB fixture assets; archive links are materialized, never created on disk."""
import hashlib
import json
import pathlib
import posixpath
import sys
import tarfile
from keyboard_rules import generate_rules

archive, destination = map(pathlib.Path, sys.argv[1:])
record = json.loads((destination / "x11-licenses/source-manifest.json").read_text(encoding="utf-8"))["keyboard"]
expected = record["sha256"]
assert hashlib.sha256(archive.read_bytes()).hexdigest() == expected
prefix = f"xkeyboard-config-{record['version']}/"
selected = {"keycodes", "types", "compat", "symbols", "geometry"}
with tarfile.open(archive) as source:
    members = source.getmembers()
    assert len(members) < 2500
    entries = {member.name.rstrip("/"): member for member in members}
    assert len(entries) == len(members), "Duplicate archive member"
    for name, member in entries.items():
        assert name == prefix[:-1] or name.startswith(prefix)
        assert not name.startswith("/") and ":" not in name and "\\" not in name
        assert ".." not in pathlib.PurePosixPath(name).parts
        assert member.isdir() or member.isfile() or member.issym(), name

    def content(member):
        seen = set()
        while member.issym():
            assert member.name not in seen and len(seen) < 8
            seen.add(member.name)
            assert not member.linkname.startswith("/") and ":" not in member.linkname
            name = posixpath.normpath(posixpath.join(posixpath.dirname(member.name), member.linkname))
            assert name.startswith(prefix) and "\\" not in name
            member = entries[name]
        assert member.isfile() and member.size <= 1024 * 1024
        return source.extractfile(member).read()

    inventory = {}
    total = 0
    for name, member in entries.items():
        relative = name[len(prefix):]
        if member.isdir() or relative.split("/")[0] not in selected:
            continue
        data = content(member)
        total += len(data)
        assert total <= 12 * 1024 * 1024 and len(inventory) < 1024
        target = destination / "x11-keyboard" / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        assert not target.is_symlink()
        target.write_bytes(data)
        inventory[relative] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    for relative, data in generate_rules(entries, prefix, content, destination / "x11-keyboard").items():
        total += len(data)
        assert total <= 12 * 1024 * 1024 and len(inventory) < 1024
        target = destination / "x11-keyboard" / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        assert not target.is_symlink()
        target.write_bytes(data)
        inventory[relative] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    notice = destination / "x11-licenses/xkeyboard-config/COPYING"
    notice.parent.mkdir(parents=True, exist_ok=True)
    notice.write_bytes(content(entries[prefix + "COPYING"]))
    manifest = {"version": record["version"], "source": record["url"],
                "sha256": expected, "files": inventory}
    (destination / "x11-keyboard/manifest.json").write_text(json.dumps(manifest, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Prepared {len(inventory)} pinned XKB fixture files ({total} bytes), links materialized")
