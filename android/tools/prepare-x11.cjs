"use strict";

// Reproducible private engines; production artifacts do not include protocol fixtures.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {pipeline} = require("node:stream/promises");
const {Readable, Transform} = require("node:stream");
const {run, capture, hash} = require("./native-build-tools.cjs");
const sources = require("./x11-sources.cjs");
const cache = path.resolve(process.env.TERMA_X11_CACHE || "F:/tmp/cache/terma-x11");
const build = path.resolve(process.env.TERMA_X11_BUILD || "F:/tmp/build/terma-x11");
const tools = path.resolve(process.env.TERMA_ANDROID_TOOLS_DIR || "F:/TermaAndroid");
const snapshot = process.env.TERMA_X11_SOURCE_TREE ? path.resolve(process.env.TERMA_X11_SOURCE_TREE) : null;
const checkout = snapshot ? path.join(snapshot, "checkout") : path.join(cache, "termux-x11");
const cpp = path.join(checkout, "lorie/src/main/cpp");
const sdk = path.join(tools, "sdk-release");
const cmakeBin = path.join(sdk, "cmake/3.31.6/bin");
const cmake = path.join(cmakeBin, "cmake.exe");
const ndk = path.join(tools, "toolchains/android-ndk-r27d");
const llvm = path.join(ndk, "toolchains/llvm/prebuilt/windows-x86_64/bin");
const python = process.env.TERMA_PYTHON || "C:/Users/junruo/AppData/Local/Programs/Python/Python312/python.exe";
const patch = process.env.TERMA_PATCH || "C:/Program Files/Git/usr/bin/patch.exe";
const vcvars = process.env.TERMA_VCVARS64 || "D:/VisualStudio/BuildTools/VC/Auxiliary/Build/vcvars64.bat";
const archiveTar = path.join(process.env.SystemRoot || "C:/Windows", "System32/tar.exe");
const slash = value => value.replaceAll("\\", "/");
const git = args => capture("git", args).trim();

function source() {
  if (snapshot) {
    const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, "source-manifest.json"), "utf8"));
    if (JSON.stringify(manifest) !== JSON.stringify(sources) || fs.lstatSync(checkout).isSymbolicLink())
      throw Error("Offline X11 source does not match the pinned inventory");
    return;
  }
  if (!fs.existsSync(checkout)) {
    run("git", ["clone", "--no-checkout", "--filter=blob:none", sources.url, checkout]);
    run("git", ["-C", checkout, "checkout", "--detach", sources.commit]);
  }
  if (fs.lstatSync(checkout).isSymbolicLink() ||
      git(["-C", checkout, "rev-parse", "HEAD"]) !== sources.commit ||
      git(["-C", checkout, "remote", "get-url", "origin"]) !== sources.url)
    throw Error("X11 cache is not the pinned source checkout");
  const pinnedModules = capture("git", ["-C", checkout, "show", `${sources.commit}:.gitmodules`]);
  if (fs.readFileSync(path.join(checkout, ".gitmodules"), "utf8").replaceAll("\r\n", "\n") !==
      pinnedModules.replaceAll("\r\n", "\n"))
    throw Error("X11 submodule configuration differs from the pinned source");
  for (const [name, [commit, url]] of Object.entries(sources.submodules)) {
    const tree = git(["-C", checkout, "ls-tree", "HEAD", "lorie/src/main/cpp/" + name]);
    const remote = git(["-C", checkout, "config", "-f", ".gitmodules",
      "--get", `submodule.app/src/main/cpp/${name}.url`]);
    if (!tree.startsWith(`160000 commit ${commit}\t`) || remote !== url)
      throw Error("Unexpected X11 submodule source: " + name);
  }
  run("git", ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never",
    "-C", checkout, "submodule", "update", "--init", "--depth=1", "--jobs=4"]);
  for (const [name, [commit]] of Object.entries(sources.submodules))
    if (git(["-C", path.join(cpp, name), "rev-parse", "HEAD"]) !== commit)
      throw Error("X11 submodule commit mismatch: " + name);
}
async function pinnedArchive(record, filename) {
  const archive = path.join(cache, filename);
  if (!fs.existsSync(archive)) {
    if (snapshot) throw Error("Offline prerequisite is missing: " + filename);
    const response = await fetch(record.url, {signal:AbortSignal.timeout(120000)});
    if (!response.ok || !response.body || new URL(response.url).protocol !== "https:")
      throw Error("Cannot download pinned dependency: " + filename);
    const pending = archive + ".part-" + crypto.randomUUID();
    let received = 0;
    const limit = new Transform({transform(chunk, encoding, done) {
      received += chunk.length;
      done(received > 16 * 1024 * 1024 ? Error("Pinned archive exceeds limit") : null, chunk);
    }});
    try {
      await pipeline(Readable.fromWeb(response.body), limit, fs.createWriteStream(pending, {flags:"wx"}));
      if (hash(pending) !== record.sha256) throw Error("Source digest mismatch: " + filename);
      fs.renameSync(pending, archive);
    } finally {
      if (fs.existsSync(pending)) fs.unlinkSync(pending);
    }
  }
  if (hash(archive) !== record.sha256) throw Error("Cached source digest mismatch: " + filename);
  return archive;
}
async function bison() {
  const archive = await pinnedArchive(sources.bison, `win_flex_bison-${sources.bison.version}.zip`);
  const directory = path.join(cache, "winflexbison-" + sources.bison.version);
  const executable = path.join(directory, "win_bison.exe");
  if (!fs.existsSync(executable)) {
    // Windows bsdtar extracts the pinned zip regardless of Git's GNU tar on PATH.
    const tar = fs.existsSync(archiveTar) ? archiveTar : "tar";
    const entries = capture(tar, ["-tf", archive]).trim().split(/\r?\n/);
    if (entries.some(name => /^[\\/]/.test(name) || name.includes(":") ||
        name.replaceAll("\\", "/").split("/").includes("..")))
      throw Error("Bison archive contains an unsafe path");
    fs.mkdirSync(directory, {recursive:true});
    run(tar, ["-xf", archive, "-C", directory]);
  }
  if (!capture(executable, ["--version"]).startsWith("bison (GNU Bison) 3.8.2"))
    throw Error("Unexpected Bison executable");
  return executable;
}
function original(relative) {
  if (snapshot) return fs.readFileSync(path.join(snapshot, "upstream/termux-x11/lorie/src/main/cpp", relative), "utf8").replaceAll("\r\n", "\n");
  return capture("git", ["-C", checkout, "show", `${sources.commit}:lorie/src/main/cpp/${relative}`])
    .replaceAll("\r\n", "\n");
}
function prepareRecipes() {
  // Materialize pinned headers without Windows symlink privileges or old cache links.
  for (const [name, before, after] of [
    ["xorgproto", 'execute_process(COMMAND ${CMAKE_COMMAND} -E create_symlink "${CMAKE_CURRENT_SOURCE_DIR}/libxtrans" "${CMAKE_CURRENT_BINARY_DIR}/X11/Xtrans")',
      'file(COPY "${CMAKE_CURRENT_SOURCE_DIR}/libxtrans/" DESTINATION "${CMAKE_CURRENT_BINARY_DIR}/terma-headers/X11/Xtrans")'],
    ["xshmfence", 'execute_process(COMMAND ${CMAKE_COMMAND} -E create_symlink "${CMAKE_CURRENT_SOURCE_DIR}/libxshmfence/src/xshmfence.h" "${CMAKE_CURRENT_BINARY_DIR}/X11/xshmfence.h")',
      'file(MAKE_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}/terma-headers/X11")\nconfigure_file("${CMAKE_CURRENT_SOURCE_DIR}/libxshmfence/src/xshmfence.h" "${CMAKE_CURRENT_BINARY_DIR}/terma-headers/X11/xshmfence.h" COPYONLY)']
  ]) {
    const recipe = original("recipes/" + name + ".cmake");
    if (recipe.split(before).length !== 2) throw Error("Pinned X11 header recipe changed: " + name);
    fs.writeFileSync(path.join(cpp, "recipes/" + name + ".cmake"), recipe.replace(before, after));
  }
  // Fail configuration on unapplied patches. The upstream bash recipe ignores process failures.
  let main = original("CMakeLists.txt").replace(
    /function\(target_apply_patch patch_target d p\)[\s\S]*?endfunction\(\)/,
    `function(target_apply_patch patch_target d p)
    execute_process(COMMAND "\${TERMA_PATCH_EXECUTABLE}" -p1 -d "\${d}" -i "\${p}" -R --dry-run --silent
        RESULT_VARIABLE reversed OUTPUT_QUIET ERROR_QUIET)
    if (NOT reversed EQUAL 0)
        execute_process(COMMAND "\${TERMA_PATCH_EXECUTABLE}" -p1 -d "\${d}" -i "\${p}" --dry-run --silent
            RESULT_VARIABLE applicable OUTPUT_QUIET ERROR_QUIET)
        if (NOT applicable EQUAL 0)
            message(FATAL_ERROR "Pinned patch does not apply: \${p}")
        endif()
        execute_process(COMMAND "\${TERMA_PATCH_EXECUTABLE}" -p1 -d "\${d}" -i "\${p}" --silent
            RESULT_VARIABLE applied)
        if (NOT applied EQUAL 0)
            message(FATAL_ERROR "Pinned patch failed: \${p}")
        endif()
    endif()
endfunction()`);
  main = 'include_directories(BEFORE "${CMAKE_CURRENT_BINARY_DIR}/terma-headers")\n' + main;
  const recipe = original("recipes/xkbcomp.cmake").replace(
    /add_custom_command\([\s\S]*?(?=\nBISON_TARGET)/,
    `add_custom_command(
        OUTPUT "\${CMAKE_CURRENT_BINARY_DIR}/ks_tables.h"
        COMMAND "\${Python3_EXECUTABLE}" "\${TERMA_KEYSYMS_GENERATOR}"
            "\${TERMA_MAKEKEYS}" "\${CMAKE_CURRENT_SOURCE_DIR}/xorgproto/include/X11"
            "\${CMAKE_CURRENT_BINARY_DIR}/ks_tables.h"
        COMMENT "Generating source code (ks_tables.h)" VERBATIM)
`)
    // -iquote resolves Xlib's quoted headers without shadowing Bionic <xlocale.h> on NTFS.
    .replace('        "libx11/include/X11"\n', "") +
    '\ntarget_compile_options(xkbcomp PRIVATE "-iquote${CMAKE_CURRENT_SOURCE_DIR}/libx11/include/X11")\n';
  if (!main.includes("Pinned patch failed:") || recipe.includes("/usr/bin/gcc"))
    throw Error("Pinned X11 build recipe changed");
  const adapter = slash(path.join(__dirname, "x11-build/keymap-entry.c"));
  const server = slash(path.join(__dirname, "x11-build/server-entry.cpp"));
  const transport = slash(path.join(__dirname, "x11-build/server-transport.cpp"));
  require("./x11-build/server-recipe.cjs").prepareServer(cpp, original);
  const exports = original("lorie/libXlorie.map").replace("        lorieMain;",
    "        lorieMain;\n        termaX11FixtureKeymap;\n        termaX11FixtureRules;\n        termaX11FixtureServer;\n        termaX11Start;\n        termaX11StartSized;\n        termaX11Await;\n        termaX11Surface;\n        termaX11Grant;\n        termaX11Revoke;\n        termaX11Input;");
  fs.writeFileSync(path.join(cpp, "lorie/libXlorie-test.map"), exports);
  fs.writeFileSync(path.join(cpp, "lorie/libXlorie.map"),
    "{ global: termaX11Start; termaX11StartSized; termaX11Await; termaX11Surface; termaX11Grant; termaX11Revoke; termaX11Input; local: *; };\n");
  fs.writeFileSync(path.join(cpp, "CMakeLists.txt"), main + '\ntarget_sources(Xau PRIVATE "libxau/AuWrite.c")\n' +
    `\noption(TERMA_X11_TESTING "Compile instrumentation-only protocol assertions" OFF)
    target_sources(Xlorie PRIVATE "${server}" "${transport}")
    if(TERMA_X11_TESTING)
      target_sources(Xlorie PRIVATE "${adapter}")
      target_compile_definitions(Xlorie PRIVATE TERMA_X11_TESTING=1)
    endif()\n`);
  const xserverFile = path.join(cpp, "recipes/xserver.cmake");
  let xserverRecipe = fs.readFileSync(xserverFile, "utf8");
  const map = '${CMAKE_CURRENT_SOURCE_DIR}/lorie/libXlorie.map';
  if (!xserverRecipe.includes(map)) throw Error("Pinned engine linker map recipe changed");
  xserverRecipe = xserverRecipe.replaceAll(map, '${TERMA_X11_EXPORT_MAP}');
  fs.writeFileSync(xserverFile, 'if(TERMA_X11_TESTING)\n' +
    '  set(TERMA_X11_EXPORT_MAP "${CMAKE_CURRENT_SOURCE_DIR}/lorie/libXlorie-test.map")\n' +
    'else()\n  set(TERMA_X11_EXPORT_MAP "${CMAKE_CURRENT_SOURCE_DIR}/lorie/libXlorie.map")\nendif()\n' + xserverRecipe);
  fs.writeFileSync(path.join(cpp, "recipes/xkbcomp.cmake"), recipe);
}
function makekeys() {
  const directory = path.join(build, "host-tools");
  fs.mkdirSync(directory, {recursive:true});
  const executable = path.join(directory, "makekeys.exe");
  const sourceFile = path.join(cpp, "libx11/src/util/makekeys.c");
  const objectFile = path.join(directory, "makekeys.obj");
  // These arguments go through cmd for vcvars; reject shell metacharacters before quoting.
  for (const value of [vcvars, executable, sourceFile, objectFile])
    if (/["%!\r\n&|<>^]/.test(value)) throw Error("Unsafe host compiler path");
  const command = `"${vcvars}" >nul && cl /nologo /O2 /D_CRT_SECURE_NO_WARNINGS ` +
    `"/Fe:${executable}" "/Fo:${objectFile}" "${sourceFile}"`;
  run("cmd.exe", ["/d", "/s", "/c", '"' + command + '"'], {windowsVerbatimArguments:true});
  return executable;
}
function aidl() {
  const directory = path.join(build, "aidl");
  const java = path.join(directory, "java");
  const sourceDirectory = path.join(checkout, "lorie/src/main/aidl");
  fs.mkdirSync(java, {recursive:true});
  for (const name of ["ICmdEntryInterface", "IRemoteCmdImterface"]) {
    // Windows aidl requires consistently native separators for input and -I, unlike CMake.
    run(path.join(sdk, "build-tools/35.0.1/aidl.exe"), [
      "-p" + path.join(sdk, "platforms/android-35/framework.aidl"),
      "-I" + sourceDirectory, "-o" + java,
      path.join(sourceDirectory, "com/termux/x11", name + ".aidl")]);
    const generated = fs.readFileSync(path.join(java, "com/termux/x11", name + ".java"), "utf8");
    const descriptor = /DESCRIPTOR = "([^"]+)"/.exec(generated)?.[1];
    const codes = [...generated.matchAll(
      /TRANSACTION_(\w+) = \(android\.os\.IBinder\.FIRST_CALL_TRANSACTION \+ (\d+)\)/g)];
    if (descriptor !== "com.termux.x11." + name || codes.length !== (name === "ICmdEntryInterface" ? 7 : 1))
      throw Error("Unexpected generated X11 AIDL contract");
    fs.writeFileSync(path.join(directory, name + ".h"),
      `#pragma once\n#define ${name}_DESCRIPTOR "${descriptor}"\nenum {\n` +
      codes.map(([, method, index]) => `    ${name}_${method} = ${1 + Number(index)},`).join("\n") + "\n};\n");
  }
  return directory;
}
function buildEngine(abi, bisonExecutable, hostGenerator, headers, production = false) {
  const directory = path.join(build, production ? "production-" + abi : abi);
  run(cmake, ["-S", cpp, "-B", directory, "-G", "Ninja",
    "-DCMAKE_MAKE_PROGRAM=" + slash(path.join(cmakeBin, "ninja.exe")),
    "-DCMAKE_TOOLCHAIN_FILE=" + slash(path.join(ndk, "build/cmake/android.toolchain.cmake")),
    "-DANDROID_ABI=" + abi, "-DANDROID_PLATFORM=android-26", "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON",
    "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,-z,max-page-size=16384",
    "-DPython3_EXECUTABLE=" + slash(python), "-DBISON_EXECUTABLE=" + slash(bisonExecutable),
    "-DTERMA_PATCH_EXECUTABLE=" + slash(patch), "-DTERMA_MAKEKEYS=" + slash(hostGenerator),
    "-DTERMA_KEYSYMS_GENERATOR=" + slash(path.join(__dirname, "x11-build/generate-keysyms.py")),
    "-DLOADER=" + slash(path.join(checkout, "shell-loader/src/main/c/loader.cpp")),
    "-DAIDL_HEADERS=" + slash(headers), "-DAPPLICATION_ID=com.zmide.terma", "-DTERMA_X11_TESTING=" + (production ? "OFF" : "ON")]);
  run(cmake, ["--build", directory, "--target", "Xlorie", "--parallel", "6"]);
  const fixtures = path.join(build, production ? "production-libs" : "fixture-libs", abi);
  fs.mkdirSync(fixtures, {recursive:true});
  const library = path.join(fixtures, production ? "libterma-x11-engine.so" : "libXlorie.so");
  run(path.join(llvm, "llvm-strip.exe"), ["--strip-debug", "-o", library, path.join(directory, "libXlorie.so")]);
  if (production) {
    // Exercise the exact production binary through the existing private test host.
    // It remains outside the app APK until a foreground session owner is ready.
    fs.copyFileSync(library, path.join(build, "fixture-libs", abi, "libterma-x11-engine.so"));
    return;
  }
  const probe = path.join(build, "probe-" + abi);
  run(cmake, ["-S", path.join(__dirname, "x11-build"), "-B", probe, "-G", "Ninja",
    "-DCMAKE_MAKE_PROGRAM=" + slash(path.join(cmakeBin, "ninja.exe")),
    "-DCMAKE_TOOLCHAIN_FILE=" + slash(path.join(ndk, "build/cmake/android.toolchain.cmake")),
    "-DANDROID_ABI=" + abi, "-DANDROID_PLATFORM=android-26", "-DANDROID_STL=c++_static"]);
  run(cmake, ["--build", probe, "--parallel", "6"]);
  fs.copyFileSync(path.join(probe, "libterma-x11-probe.so"), path.join(fixtures, "libterma-x11-probe.so"));
}
function licenses() {
  const directory = path.join(build, "fixture-assets/x11-licenses");
  fs.mkdirSync(directory, {recursive:true});
  const texts = [{name:"termux-x11/LICENSE", file:path.join(checkout, "LICENSE")},
    {name:"libmd-source-notice.txt", file:path.join(cpp, "recipes/md.cmake")}];
  for (const name of Object.keys(sources.submodules)) {
    const root = path.join(cpp, name);
    for (const entry of fs.readdirSync(root))
      if (/^(COPYING|LICENSE|NOTICE)/.test(entry) && fs.statSync(path.join(root, entry)).isFile())
        texts.push({name:name + "/" + entry, file:path.join(root, entry)});
  }
  if (texts.length < 18) throw Error("X11 dependency license inventory is incomplete");
  for (const item of texts) {
    const destination = path.join(directory, item.name);
    fs.mkdirSync(path.dirname(destination), {recursive:true});
    fs.copyFileSync(item.file, destination);
  }
  fs.writeFileSync(path.join(directory, "source-manifest.json"), JSON.stringify(sources, null, 2) + "\n");
}
async function main() {
  if (process.platform !== "win32") throw Error("X11 preflight currently supports the verified Windows toolchain");
  for (const directory of [cache, build]) fs.mkdirSync(directory, {recursive:true});
  for (const file of [cmake, python, patch, vcvars, path.join(ndk, "source.properties")])
    if (!fs.existsSync(file)) throw Error("Missing native build prerequisite: " + file);
  source();
  const bisonExecutable = await bison();
  prepareRecipes();
  const generator = makekeys();
  const headers = aidl();
  for (const abi of ["x86_64", "arm64-v8a"]) {
    buildEngine(abi, bisonExecutable, generator, headers);
    if (process.argv.includes("--production")) buildEngine(abi, bisonExecutable, generator, headers, true);
  }
  const keyboard = await pinnedArchive(sources.keyboard, `xkeyboard-config-${sources.keyboard.version}.tar.xz`);
  licenses();
  run(python, [path.join(__dirname, "x11-build/prepare-keyboard.py"),
    keyboard, path.join(build, "fixture-assets")], {env:{...process.env, PYTHONDONTWRITEBYTECODE:"1"}});
  console.log("Built pinned private X11 engines and separate protocol fixtures (API 26, 16 KiB)");
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {sources};
