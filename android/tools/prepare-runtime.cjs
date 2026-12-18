"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");

const root = path.resolve(__dirname, "../..");
const generated = path.join(root, "android/app/build/generated/termaAssets");
const nativeGenerated = path.join(root, "android/app/build/generated/termaNativeLibs");
const project = path.join(generated, "runtime");
const nativeLibraries = path.join(nativeGenerated, "arm64-v8a");
const copied = new Map();
const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

// The Node.js Mobile archive ships libnode.so only. libnode.so links against
// the NDK's shared libc++ runtime, so package the matching toolchain copy and
// verify its pinned digest before Gradle merges the native libraries.
const NDK_LIBCXX_SHA256 = "d523468d62d9b603cb3354294d70d4b2feabf2c3f1e43b0c96c9aabf32813708";
const LIBNODE_SHA256 = "fd0212ffe75fe0e4843642644deffc2658174a5a2bf3803fecab4e8fafec651b";

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function findNdkRoot() {
  const tools = process.env.TERMA_ANDROID_TOOLS_DIR || "F:/TermaAndroid";
  const candidates = [
    process.env.ANDROID_NDK_HOME,
    path.join(tools, "toolchains", "android-ndk-r27d")
  ].filter(Boolean);
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) throw new Error("Missing Android NDK for libc++_shared.so");
  return found;
}

function ndkLibcxx(ndkRoot) {
  const hosts = ["windows-x86_64", "linux-x86_64", "darwin-x86_64"];
  for (const host of hosts) {
    const file = path.join(ndkRoot, "toolchains", "llvm", "prebuilt", host,
      "sysroot", "usr", "lib", "aarch64-linux-android", "libc++_shared.so");
    if (fs.existsSync(file)) return file;
  }
  throw new Error(`Missing NDK libc++_shared.so under ${ndkRoot}`);
}

function prepareNativeLibraries() {
  const tools = process.env.TERMA_ANDROID_TOOLS_DIR || "F:/TermaAndroid";
  const nodeMobile = path.join(tools, "nodejs-mobile-24", "bin", "arm64-v8a", "libnode.so");
  if (!fs.existsSync(nodeMobile)) throw new Error("Missing Node.js Mobile libnode.so");
  if (sha256(nodeMobile) !== LIBNODE_SHA256) throw new Error("Node.js Mobile libnode.so digest mismatch");
  const libcxx = ndkLibcxx(findNdkRoot());
  if (sha256(libcxx) !== NDK_LIBCXX_SHA256) throw new Error("NDK libc++_shared.so digest mismatch");
  if (fs.existsSync(nativeGenerated)) {
    if (fs.lstatSync(nativeGenerated).isSymbolicLink() || fs.realpathSync(nativeGenerated) !== nativeGenerated) {
      throw new Error("Refusing to replace linked Android native libraries");
    }
    fs.rmSync(nativeGenerated, {recursive:true, force:true});
  }
  fs.mkdirSync(nativeLibraries, {recursive:true});
  fs.copyFileSync(libcxx, path.join(nativeLibraries, "libc++_shared.so"));
  fs.copyFileSync(nodeMobile, path.join(nativeLibraries, "libnode.so"));
}

// Frontend vendor bundles are served directly from node_modules. Keep only the
// files referenced by static-content-handler.ts and skip their build-only
// dependency trees; the same allowlist is used by the desktop packaging rules.
const VENDOR_PACKAGE_FILES = new Map([
  ["ace-builds", { prefixes:["src-min-noconflict/"], dirs:["src-min-noconflict", "css", "css/theme"],
    files:["package.json", "LICENSE", "css/ace.css", "css/theme/textmate.css", "css/theme/tomorrow_night.css"] }],
  ["lucide", { dirs:["dist", "dist/umd"], files:["package.json", "LICENSE", "dist/umd/lucide.min.js"] }],
  ["jspdf", { dirs:["dist"], files:["package.json", "LICENSE", "dist/jspdf.umd.min.js"] }],
  ["svg2pdf.js", { dirs:["dist"], files:["package.json", "LICENSE", "dist/svg2pdf.umd.min.js"] }],
  ["@xterm/xterm", { dirs:["css", "lib"], files:["package.json", "LICENSE", "css/xterm.css", "lib/xterm.js", "lib/xterm.mjs"] }],
  ["@xterm/addon-fit", { dirs:["lib"], files:["package.json", "LICENSE", "lib/addon-fit.js", "lib/addon-fit.mjs"] }],
  ["@novnc/novnc", { prefixes:["core/", "vendor/"], dirs:["core", "vendor"], files:["package.json", "LICENSE.txt"] }],
  ["diff", { dirs:["dist"], files:["package.json", "LICENSE", "dist/diff.min.js"] }],
  ["i18next", { dirs:["dist", "dist/umd"], files:["package.json", "LICENSE", "dist/umd/i18next.min.js"] }]
].map(([name, rules]) => [name, {
  prefixes:rules.prefixes || [],
  dirs:new Set(rules.dirs || []),
  files:new Set(rules.files)
}]));
// zmodem.js is only used while building public/vendor/zmodem.js.
const SKIP_RUNTIME_PACKAGES = new Set(["zmodem.js"]);

function vendorFileAllowed(relative, rules) {
  if (!relative) return true;
  if (rules.files.has(relative) || rules.dirs.has(relative)) return true;
  return rules.prefixes.some(prefix => relative.startsWith(prefix));
}

function copyPackage(name, from = root) {
  const lookup = createRequire(path.join(from, "package.json"));
  const packageFile = (lookup.resolve.paths(name) || [])
    .map(directory => path.join(directory, name, "package.json"))
    .find(file => fs.existsSync(file));
  if (!packageFile) throw new Error(`Missing Android runtime dependency: ${name}`);
  const packageRoot = path.dirname(packageFile);
  const metadata = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  if (copied.has(name)) {
    if (copied.get(name) !== metadata.version) throw new Error(`Conflicting Android dependency versions: ${name}`);
    return;
  }
  const target = path.join(project, "node_modules", name);
  copied.set(name, metadata.version);
  const vendorRules = VENDOR_PACKAGE_FILES.get(name);
  fs.cpSync(packageRoot, target, {
    recursive:true,
    filter(source) {
      const relative = path.relative(packageRoot, source).replaceAll("\\", "/");
      if (vendorRules && !vendorFileAllowed(relative, vendorRules)) return false;
      return !/(^|\/)(node_modules|test|tests|examples|\.git|build|prebuilds)(\/|$)/.test(relative)
        && !/\.(node|map|tsbuildinfo)$/.test(relative);
    }
  });
  if (vendorRules) return;
  for (const dependency of Object.keys(metadata.dependencies || {})) copyPackage(dependency, packageRoot);
}

// This is an app-owned generated build directory, never user data or an SDK.
fs.mkdirSync(path.join(root, "android/app/build"), {recursive:true});
const appBuild = fs.realpathSync(path.join(root, "android/app/build"));
if (path.resolve(generated) !== path.join(appBuild, "generated", "termaAssets")) {
  throw new Error("Android generated assets must remain inside the application build directory");
}
if (fs.existsSync(generated)) {
  if (fs.lstatSync(generated).isSymbolicLink() || fs.realpathSync(generated) !== generated) {
    throw new Error("Refusing to replace linked Android assets");
  }
  fs.rmSync(generated, {recursive:true, force:true});
}
fs.mkdirSync(project, {recursive:true});
prepareNativeLibraries();
for (const entry of ["dist", "public", "frontend/dist", "package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  fs.cpSync(path.join(root, entry), path.join(project, entry), {
    recursive:true,
    filter:source => !source.endsWith(".map")
  });
}
const androidVersion = fs.readFileSync(path.join(root, "android/app/build.gradle"), "utf8").match(/versionName\s+"([^"]+)"/)?.[1];
if (!androidVersion) throw new Error("Android application version is missing");
fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({...packageJson, version:androidVersion}, null, 2));
for (const name of Object.keys(packageJson.dependencies)) {
  if (!SKIP_RUNTIME_PACKAGES.has(name)) copyPackage(name);
}
// Reuse the same checked ssh2 patch used by desktop/fnOS builds.
const patchDir = path.join(project, "scripts");
fs.mkdirSync(patchDir, {recursive:true});
fs.copyFileSync(path.join(root, "scripts/patch-ssh2-sftp-raw.js"), path.join(patchDir, "patch-ssh2-sftp-raw.js"));
const patched = spawnSync(process.execPath, [path.join(patchDir, "patch-ssh2-sftp-raw.js")], {stdio:"inherit"});
if (patched.status !== 0) throw new Error("Failed to prepare Android SFTP runtime");
fs.cpSync(path.join(root, "android/runtime"), project, {recursive:true});
const revision = crypto.createHash("sha256");
function hashDirectory(directory) {
  for (const item of fs.readdirSync(directory, {withFileTypes:true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(directory, item.name);
    if (item.isDirectory()) hashDirectory(full);
    else {
      revision.update(path.relative(project, full));
      revision.update(fs.readFileSync(full));
    }
  }
}
hashDirectory(project);
fs.writeFileSync(path.join(generated, "runtime-version"), revision.digest("hex"));
console.log(`Prepared Terma ${packageJson.version} Android runtime (${copied.size} packages)`);
