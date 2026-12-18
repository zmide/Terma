"""Regression checks for source archive import boundaries; never executes archive code."""
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location("restore", Path(__file__).parents[1] / "restore-x11-source.py")
restore = importlib.util.module_from_spec(spec)
spec.loader.exec_module(restore)


class SourceArchiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        task = os.environ.get("TERMA_ANDROID_CHECK_DIR")
        if not task:
            raise RuntimeError("Use an owned task directory")
        cls.root = Path(tempfile.mkdtemp(prefix="source-boundaries-", dir=task))
        print("Owned temporary fixtures:", cls.root)

    def tar(self, entries):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as archive:
            for name, kind, value in entries:
                item = tarfile.TarInfo(name)
                item.type = kind
                if kind == tarfile.REGTYPE:
                    data = value.encode()
                    item.size = len(data)
                    archive.addfile(item, io.BytesIO(data))
                else:
                    item.linkname = value
                    archive.addfile(item)
        return buffer.getvalue()

    def test_regular_and_safe_materialized_link(self):
        root = self.root / "regular"
        restore.restore_tar(self.tar([("src/value", tarfile.REGTYPE, "source"),
                                     ("link", tarfile.SYMTYPE, "src/value")]), root)
        self.assertEqual((root / "link").read_text(), "source")
        self.assertFalse((root / "link").is_symlink())

    def test_unsafe_names(self):
        for name in ("../outside", "/outside", "x/../outside", "x\\outside", "C:/outside",
                     "x//outside", "x/./outside", "CON", "aux.txt", "x.", "x ", "x\x00bad"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                restore.safe_name(name)

    def test_tar_escape_and_special_types(self):
        entries = [("../outside", tarfile.REGTYPE, "bad"), ("/outside", tarfile.REGTYPE, "bad"),
                   ("link", tarfile.SYMTYPE, "../outside"), ("link", tarfile.SYMTYPE, "/outside"),
                   ("hard", tarfile.LNKTYPE, "target"), ("device", tarfile.CHRTYPE, "")]
        for i, entry in enumerate(entries):
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                restore.restore_tar(self.tar([entry]), self.root / f"reject-{i}")
        self.assertFalse((self.root / "outside").exists())

    def test_case_collision(self):
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            restore.restore_tar(self.tar([("file", tarfile.REGTYPE, "a"),
                                          ("FILE", tarfile.REGTYPE, "b")]), self.root / "case")

    def test_missing_link_target(self):
        with self.assertRaisesRegex(ValueError, "regular target"):
            restore.restore_tar(self.tar([("link", tarfile.SYMTYPE, "missing")]), self.root / "missing")

    def test_bad_inventory_is_rejected_before_creation(self):
        for name, files in (("missing", {"extra.txt": b"unexpected"}),
                            ("hash", {"extra.txt": b"unexpected"})):
            archive = self.root / (name + ".zip")
            with zipfile.ZipFile(archive, "x") as output:
                for file, value in files.items():
                    output.writestr(file, value)
                record = {} if name == "missing" else {"extra.txt": {"bytes": 10, "sha256": "0" * 64}}
                output.writestr("inventory.json", json.dumps({"files": record}))
            destination = self.root / (name + "-output")
            with self.assertRaises(ValueError):
                restore.restore(archive, destination)
            self.assertFalse(destination.exists())

    def test_existing_destination_preserved(self):
        destination = self.root / "existing"
        destination.mkdir()
        (destination / "sentinel").write_text("keep")
        with self.assertRaises(ValueError):
            restore.restore(self.root / "not-opened.zip", destination)
        self.assertEqual((destination / "sentinel").read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
