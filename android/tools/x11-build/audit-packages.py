"""Audit exact production X11 delivery and exclude all protocol fixtures from release."""
import hashlib
import io
import json
import pathlib
import sys
import zipfile

root = pathlib.Path(sys.argv[1])
PACKAGED_ABIS = ("arm64-v8a",)
libraries = {"libXlorie.so", "libterma-x11-probe.so", "libterma-x11-engine.so"}
release_only = "--release" in sys.argv[2:]
variants = [("release", "app-release-unsigned.apk")] if release_only else [
    ("debug", "app-debug.apk"), ("release", "app-release-unsigned.apk")]
for variant, filename in variants:
    with zipfile.ZipFile(root / variant / filename) as archive:
        entries = archive.namelist()
        assert not any(pathlib.PurePosixPath(name).name in libraries - {"libterma-x11-engine.so"} for name in entries), variant
        assert not any("xdmcp-pam-" in name or "XdmcpPamInput" in name for name in entries), variant
        for name in entries:
            if name.startswith("classes") and name.endswith(".dex"):
                assert b"XdmcpPamInput" not in archive.read(name), "Standalone shell input fixture entered the APK"
        manifest = json.loads(archive.read("assets/x11-licenses/delivery.json"))
        assert manifest["format"] == 1
        assert manifest["sources"] == "1a7f6db789323674bcc80e989601d304bb490001"
        expected = {"assets/x11-licenses/delivery.json"}
        for record in manifest["files"]:
            manifest_path = record["path"]
            if manifest_path.startswith("jniLibs/"):
                abi = manifest_path.split("/", 2)[1]
                assert abi in ("arm64-v8a", "x86_64"), manifest_path
                if abi not in PACKAGED_ABIS:
                    continue
            name = ("assets/x11-licenses/corresponding-source.zip" if manifest_path == "x11-source.zip"
                    else manifest_path.replace("jniLibs/", "lib/", 1))
            data = archive.read(name)
            assert len(data) == record["bytes"] and hashlib.sha256(data).hexdigest() == record["sha256"], name
            expected.add(name)
        actual = {n for n in entries if n.startswith(("assets/x11-licenses/", "assets/x11-keyboard/"))
                  or n.endswith("/libterma-x11-engine.so")}
        assert actual == expected, (variant, actual ^ expected)
        assert not any(name.startswith("lib/x86_64/") for name in entries), variant
        with zipfile.ZipFile(io.BytesIO(archive.read("assets/x11-licenses/corresponding-source.zip"))) as source:
            index = json.loads(source.read("inventory.json"))["files"]
            assert set(source.namelist()) == set(index) | {"inventory.json"}
            for name, record in index.items():
                data = source.read(name)
                assert len(data) == record["bytes"] and hashlib.sha256(data).hexdigest() == record["sha256"]
        for abi in PACKAGED_ABIS:
            assert f"lib/{abi}/libterma-x11-runtime.so" in entries, (variant, abi)
            for required_library in ("libc++_shared.so", "libnode.so", "libterma-node-runtime.so",
                                     "libterma-rdp.so", "libterma-x11-runtime.so"):
                assert f"lib/{abi}/{required_library}" in entries, (variant, abi, required_library)
        for name in entries:
            if name.endswith(".dex"):
                dex = archive.read(name)
                for marker in (b"Lcom/termux/x11/", b"Lcom/zmide/terma/NativeX11BuildTest;",
                               b"Lcom/zmide/terma/X11BuildFixture;", b"Lcom/zmide/terma/NativeX11ProcessTest;",
                               b"Lcom/zmide/terma/NativeX11AssetsTest;", b"Lcom/zmide/terma/NativeX11SessionTest;", b"Lcom/zmide/terma/NativeX11OwnerTest;"):
                    assert marker not in dex, (variant, marker)
                if variant == "release":
                    assert b"Lcom/zmide/terma/X11ProcessFixtureService;" not in dex
                    assert b"Lcom/zmide/terma/X11ProcessProbe;" not in dex
                    assert b"Lcom/zmide/terma/X11KeymapFixture;" not in dex
                    assert b"Lcom/zmide/terma/X11ServerFixture;" not in dex
                    assert b"Lcom/zmide/terma/X11PreviewActivity;" not in dex
                    assert b"Lcom/zmide/terma/X11SessionFixtureService;" not in dex
                    assert b"Lcom/zmide/terma/X11MissingEngineFixtureService;" not in dex
if not release_only:
    with zipfile.ZipFile(root / "androidTest/debug/app-debug-androidTest.apk") as archive:
        entries = set(archive.namelist())
        for abi in PACKAGED_ABIS:
            for library in libraries:
                assert f"lib/{abi}/{library}" in entries, (abi, library)
        assert not any(name.startswith("lib/x86_64/") for name in entries)
        assert "assets/x11-licenses/source-manifest.json" in entries
        assert "assets/x11-licenses/termux-x11/LICENSE" in entries
        for project in ("bzip2", "libepoxy", "libfontenc", "libtirpc", "libx11", "libxau",
                        "libxcvt", "libxdmcp", "libxfont", "libxkbfile", "libxshmfence",
                        "libxtrans", "pixman", "xkbcomp", "xorgproto", "xserver"):
            assert any(name.startswith(f"assets/x11-licenses/{project}/") for name in entries), project

        assert "assets/x11-keyboard/manifest.json" in entries
        assert "assets/x11-keyboard/rules/base" in entries
        assert "assets/x11-keyboard/rules/evdev" in entries
        assert any(name.startswith("assets/x11-keyboard/geometry/") for name in entries)
        assert "assets/x11-licenses/xkeyboard-config/COPYING" in entries

print("PASS X11 APK delivery: arm64-v8a audited engine, exact keyboard/license/source hashes; release excludes probes, debug hosts and x86_64")
