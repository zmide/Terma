"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {capture, run} = require("./native-build-tools.cjs");
const {binaryArchitectures} = require("../../scripts/native-binary-check.js");
const build = path.resolve(process.env.TERMA_X11_BUILD || "F:/tmp/build/terma-x11");
const tools = path.resolve(process.env.TERMA_ANDROID_TOOLS_DIR || "F:/TermaAndroid");
const readelf = path.join(tools, "toolchains/android-ndk-r27d/toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-readelf.exe");
const platformLibraries = new Set(["libGLESv2.so", "libandroid.so", "libmediandk.so", "liblog.so",
  "libm.so", "libz.so", "libEGL.so", "libdl.so", "libc.so"]);

function binaries() {
  for (const [abi, architecture] of [["x86_64", "x64"], ["arm64-v8a", "arm64"]])
    for (const name of ["libXlorie.so", "libterma-x11-probe.so"]) {
      const file = path.join(build, "fixture-libs", abi, name);
      assert.deepEqual([...binaryArchitectures(file)], [architecture]);
      const headers = capture(readelf, ["--program-headers", "--wide", file]);
      const loads = headers.split("\n").filter(line => /^\s*LOAD\s/.test(line));
      assert.ok(loads.length >= 2);
      for (const line of loads) {
        assert.ok(Number.parseInt(line.trim().split(/\s+/).at(-1), 16) >= 16384, line);
        assert.ok(!/\bRWE\b/.test(line), "Writable executable mapping: " + line);
      }
      const dynamic = capture(readelf, ["--dynamic", file]);
      assert.ok(!dynamic.includes("(TEXTREL)"));
      for (const [, dependency] of dynamic.matchAll(/\(NEEDED\).*\[([^\]]+)]/g))
        assert.ok(platformLibraries.has(dependency), "Unexpected engine runtime dependency: " + dependency);
      if (name === "libXlorie.so") {
        const symbols = capture(readelf, ["--dyn-syms", "--wide", file]);
        const exports = symbols.split("\n").filter(line => /\bGLOBAL\b.*\bDEFAULT\b/.test(line) && !/\bUND\b/.test(line))
          .map(line => line.trim().split(/\s+/).at(-1)).sort();
        assert.deepEqual(exports, ["JNI_OnLoad", "lorieMain", "termaX11FixtureKeymap",
          "termaX11FixtureRules", "termaX11FixtureServer", "termaX11Start", "termaX11StartSized", "termaX11Await",
          "termaX11Surface", "termaX11Grant", "termaX11Revoke", "termaX11Input"].sort());
      }
    }
  if (process.argv.includes("--production")) productionBinaries(path.join(build, "production-libs"));
  console.log("PASS X11 engine/probe ABI, 16 KiB alignment, permissions, exports and platform dependencies");
}
function main() {
  binaries();
  if (process.argv.includes("--packages"))
    run(process.env.TERMA_PYTHON || "C:/Users/junruo/AppData/Local/Programs/Python/Python312/python.exe",
      [path.join(__dirname, "x11-build/audit-packages.py"), path.resolve(__dirname, "../app/build/outputs/apk")]);
  if (process.argv.includes("--device")) {
    assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/, "Use an owned emulator");
    assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use an owned task output directory");
    const {device} = require("./check-runtime.cjs");
    const processCheck = process.argv.includes("--process");
    const fullscreen = process.argv.includes("--fullscreen");
    const screen = process.argv.includes("--screen") || fullscreen;
    const classes = screen ? [fullscreen ? "com.zmide.terma.NativeX11FullscreenTest" : "com.zmide.terma.NativeX11ScreenTest"]
      : ["com.zmide.terma.NativeX11BuildTest", "com.zmide.terma.NativeX11AssetsTest"];
    if (!screen && processCheck) classes.push("com.zmide.terma.NativeX11ProcessTest", "com.zmide.terma.NativeX11SessionTest", "com.zmide.terma.NativeX11OwnerTest");
    if (!screen && process.argv.includes("--workspace")) classes.push("com.zmide.terma.NativeX11WorkspaceTest", "com.zmide.terma.NativeX11AuthorizationTest", "com.zmide.terma.X11HardwareInputTest", "com.zmide.terma.X11PointerInputTest", "com.zmide.terma.X11TextInputTest");
    const originalIme = screen ? device("shell", "settings", "get", "secure", "show_ime_with_hard_keyboard").trim() : null;
    let report;
    try {
      if (screen) device("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "1");
      report = device("shell", "am", "instrument", "-w", "-e", "class", classes.join(","),
        "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    } finally {
      if (screen && originalIme === "null") device("shell", "settings", "delete", "secure", "show_ime_with_hard_keyboard");
      else if (screen) device("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", originalIme);
    }
    fs.mkdirSync(process.env.TERMA_ANDROID_CHECK_DIR, {recursive:true});
    fs.writeFileSync(path.join(process.env.TERMA_ANDROID_CHECK_DIR, "x11-load.txt"), report);
    assert.match(report, screen ? (fullscreen ? /OK \(3 tests\)/ : /OK \(2 tests\)/) : processCheck ? (process.argv.includes("--workspace") ? /OK \(54 tests\)/ : /OK \(23 tests\)/) : /OK \(6 tests\)/, report);
    if (fullscreen) console.log("PASS Native X11 full screen: scoped system bars, panels, IME, workspace, Back and stop (emulator)");
    else if (screen) console.log("PASS Production Miuix X11 screen: Unicode send, IME reachability, explicit draft lifetime, help/keys and background stop (emulator)");
    else console.log("PASS X11 linker load/unload, missing-library recovery and source/license records (emulator only)");
    if (!screen && processCheck) console.log("PASS Private X11 fixture: exact IPC, signed keymaps, real screen/XKB, private Unix cookie authentication, SECURITY restricted authorization/revocation, real Surface pixels/reattachment and key/mouse roundtrip, foreground window/rotation/background stop, no network listener, native exit isolation and rebinding");
  }
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(error); process.exitCode = 1; }
}

function productionBinaries(directory) {
    for (const [abi, architecture] of [["x86_64", "x64"], ["arm64-v8a", "arm64"]]) {
      const file = path.join(directory, abi, "libterma-x11-engine.so");
      assert.deepEqual([...binaryArchitectures(file)], [architecture]);
      const headers = capture(readelf, ["--program-headers", "--wide", file]);
      for (const line of headers.split("\n").filter(line => /^\s*LOAD\s/.test(line))) {
        assert.ok(Number.parseInt(line.trim().split(/\s+/).at(-1), 16) >= 16384, line);
        assert.ok(!/\bRWE\b/.test(line));
      }
      const dynamic = capture(readelf, ["--dynamic", file]);
      assert.ok(!dynamic.includes("(TEXTREL)"));
      for (const [, dependency] of dynamic.matchAll(/\(NEEDED\).*\[([^\]]+)]/g))
        assert.ok(platformLibraries.has(dependency), dependency);
      const symbols = capture(readelf, ["--dyn-syms", "--wide", file]);
      const exports = symbols.split("\n").filter(line => /\bGLOBAL\b.*\bDEFAULT\b/.test(line) && !/\bUND\b/.test(line))
        .map(line => line.trim().split(/\s+/).at(-1)).sort();
      assert.deepEqual(exports, ["termaX11Start", "termaX11StartSized", "termaX11Await", "termaX11Surface", "termaX11Grant", "termaX11Revoke", "termaX11Input"].sort());
      const bytes = fs.readFileSync(file);
      for (const symbol of ["termaX11Fixture", "sendPrivateX11FixtureInput", "drawPattern", "checkRestrictedClient"])
        assert.ok(!bytes.includes(Buffer.from(symbol)), "Production contains protocol fixture: " + symbol);
    }
  console.log("PASS Production X11 ABI: private lifecycle/surface/grant/input only, no fixture or upstream launcher exports");
}
module.exports = {productionBinaries};
