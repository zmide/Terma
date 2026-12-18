"""Run the pinned upstream XKB rule generators, without installing Meson."""
import os
import pathlib
import re
import subprocess
import sys
import tempfile


def generate_rules(entries, prefix, content, components):
    with tempfile.TemporaryDirectory(prefix="terma-xkb-rules-") as temporary:
        stage = pathlib.Path(temporary)
        for name in components.rglob("*"):
            if name.is_file() and name.name != "manifest.json":
                target = stage / name.relative_to(components)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(name.read_bytes())
        for name, member in entries.items():
            relative = name[len(prefix):]
            if not member.isdir() and relative.startswith("rules/"):
                target = stage / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content(member))
        rules = stage / "rules"
        recipe = (rules / "meson.build").read_text(encoding="utf-8")
        parts_block = re.search(r"parts = \[(.*?)\n\]", recipe, re.S).group(1)
        parts = re.findall(r"'([^']+\.part)'", parts_block)
        assert len(parts) == 24
        compat_block = re.search(r"# non-generated compat parts.*?parts \+= \[(.*?)\]", recipe, re.S).group(1)
        parts += re.findall(r"'([^']+\.part)'", compat_block)
        assert len(parts) == 30
        environment = {**os.environ, "PYTHONUTF8": "1"}

        def run(script, *args):
            result = subprocess.run([sys.executable, "-X", "utf8", str(rules / script), *map(str, args)],
                                    check=True, capture_output=True, timeout=30, env=environment)
            assert len(result.stdout) <= 1024 * 1024
            return result.stdout

        generated = []
        for number, section in (("0420", "symbols"), ("0430", "compatibility"), ("0440", "types")):
            label = "compat" if section == "compatibility" else section
            target = rules / f"{number}-option_{label}.part"
            target.write_bytes(run("generate-options-symbols.py", f"--rules-section={section}",
                                  "--xkb-config-root", stage, rules / "base.xml", rules / "base.extras.xml"))
            generated.append(target)
        for key, mapping, flags in (("lvl_ml_s", "layoutsMapping.lst", []),
                                    ("lvl_mlv_s", "variantsMapping.lst", ["--has-variant"]),
                                    ("lvl_mlv_s_vendors", "variantsMapping-vendors.lst", ["--has-variant", "--vendor"])):
            block = re.search(key + r" = \{(.*?)\}", recipe, re.S).group(1)
            files = re.findall(r"'([0-4])': '([^']+\.part)'", block)
            assert len(files) == 5
            for level, name in files:
                target = rules / name
                run("compat/map-variants.py", f"--number={level}", *flags, target, rules / "compat" / mapping)
                generated.append(target)
        outputs = {}
        for ruleset in ("base", "evdev"):
            inputs = [rules / name.replace("@0@", ruleset) for name in parts] + generated
            assert all(name.is_file() for name in inputs)
            outputs[f"rules/{ruleset}"] = run("merge.py", *inputs)
        return outputs
