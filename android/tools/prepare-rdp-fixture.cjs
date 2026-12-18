"use strict";

// Build a separate instrumentation-only protocol peer. It must never enter the main APK.
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const tools = path.resolve(process.env.TERMA_ANDROID_TOOLS_DIR || "F:/TermaAndroid");
const build = path.resolve(process.env.TERMA_RDP_BUILD || "F:/tmp/build/terma-rdp");
const cache = path.resolve(process.env.TERMA_RDP_CACHE || "F:/tmp/cache/terma-rdp");
const cmakeBin = path.join(tools, "sdk-release/cmake/3.31.6/bin");
const abi = "arm64-v8a";
const output = path.join(build, "fixture-build-" + abi);
function run(command, args) {
  const result = spawnSync(command, args, {stdio:"inherit", windowsHide:true});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(path.basename(command) + " failed: " + result.status);
}
function main() {
  run(path.join(cmakeBin, "cmake.exe"), ["-S", path.join(__dirname, "rdp-fixture"), "-B", output, "-G", "Ninja",
    "-DCMAKE_MAKE_PROGRAM=" + path.join(cmakeBin, "ninja.exe"),
    "-DCMAKE_TOOLCHAIN_FILE=" + path.join(tools, "toolchains/android-ndk-r27d/build/cmake/android.toolchain.cmake"),
    "-DANDROID_ABI=" + abi, "-DANDROID_PLATFORM=android-26", "-DANDROID_STL=c++_static",
    "-DCMAKE_BUILD_TYPE=Debug", "-DTERMA_RDP_CACHE=" + cache, "-DTERMA_RDP_BUILD=" + build]);
  run(path.join(cmakeBin, "cmake.exe"), ["--build", output, "--target", "terma-rdp-fixture", "-j", "8"]);
  const libraryDirectory = path.join(build, "fixture-libs/" + abi);
  fs.mkdirSync(libraryDirectory, {recursive:true});
  fs.copyFileSync(path.join(output, "libterma-rdp-fixture.so"), path.join(libraryDirectory, "libterma-rdp-fixture.so"));
  console.log(`Prepared ${abi} instrumentation-only RDP peer (not a production server)`);
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
