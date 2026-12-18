"use strict";

// Internal delivery preparation only. This does not enable X11 or modify any APK input.
const fs = require("node:fs");
const path = require("node:path");
const {run, hash} = require("./native-build-tools.cjs");
const sources = require("./x11-sources.cjs");
const project = path.resolve(__dirname, "../..");
const build = path.resolve(process.env.TERMA_X11_BUILD || "F:/tmp/build/terma-x11");
const cache = path.resolve(process.env.TERMA_X11_CACHE || "F:/tmp/cache/terma-x11");
const python = process.env.TERMA_PYTHON || "C:/Users/junruo/AppData/Local/Programs/Python/Python312/python.exe";

function regular(file, directory = false) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()))
    throw Error("X11 delivery path is not a regular " + (directory ? "directory" : "file") + ": " + file);
  return stat;
}
function copyTree(source, destination, files, prefix = "") {
  regular(source, true);
  for (const name of fs.readdirSync(source).sort()) {
    if (!name || name === "." || name === ".." || /[\\/:\x00-\x1f]/.test(name))
      throw Error("Unsafe X11 asset name");
    const from = path.join(source, name), to = path.join(destination, name);
    const relative = prefix + name;
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) throw Error("X11 asset link is not allowed");
    if (stat.isDirectory()) {
      fs.mkdirSync(to);
      copyTree(from, to, files, relative + "/");
    } else {
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || files.length >= 5000)
        throw Error("Unexpected X11 asset type or size");
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      files.push({path:relative, bytes:stat.size, sha256:hash(to)});
      if (hash(from) !== files.at(-1).sha256) throw Error("X11 asset changed while copying");
    }
  }
}
function verifyKeyboard(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  if (manifest.sha256 !== sources.keyboard.sha256 || manifest.version !== sources.keyboard.version ||
      manifest.source !== sources.keyboard.url) throw Error("Unpinned keyboard manifest");
  for (const [name, record] of Object.entries(manifest.files)) {
    if (name.split("/").some(part => !part || part === "." || part === "..") ||
        /[\\:\x00-\x1f]/.test(name)) throw Error("Unsafe keyboard manifest path");
    const file = path.join(directory, name);
    if (regular(file).size !== record.bytes || hash(file) !== record.sha256)
      throw Error("Keyboard source data mismatch: " + name);
  }
}
function main() {
  regular(build, true); regular(cache, true);
  // Reuse the existing ELF/ABI/export/W^X/dependency checks; do not add a second policy.
  run(process.execPath, [path.join(__dirname, "check-x11.cjs"), "--production"]);
  const deliveryRoot = path.resolve(process.env.TERMA_X11_DELIVERY_ROOT || build);
  regular(deliveryRoot, true);
  const output = fs.mkdtempSync(path.join(deliveryRoot, "delivery-"));
  const files = [];
  const abiRoot = path.join(output, "jniLibs"); fs.mkdirSync(abiRoot);
  for (const abi of ["arm64-v8a", "x86_64"]) {
    const parent = path.join(build, "production-libs", abi); regular(parent, true);
    const from = path.join(parent, "libterma-x11-engine.so"); regular(from);
    const target = path.join(abiRoot, abi); fs.mkdirSync(target);
    // Explicit allowlist: stale libXlorie.so and protocol probes are never copied.
    const to = path.join(target, "libterma-x11-engine.so");
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    if (hash(from) !== hash(to)) throw Error("Engine changed while copying");
    files.push({path:"jniLibs/" + abi + "/libterma-x11-engine.so", bytes:fs.statSync(to).size, sha256:hash(to)});
  }
  const assets = path.join(output, "assets"); fs.mkdirSync(assets);
  for (const name of ["x11-keyboard", "x11-licenses"]) {
    const destination = path.join(assets, name); fs.mkdirSync(destination);
    copyTree(path.join(build, "fixture-assets", name), destination, files, "assets/" + name + "/");
  }
  verifyKeyboard(path.join(assets, "x11-keyboard"));
  const inventory = path.join(assets, "x11-licenses/source-manifest.json");
  if (JSON.stringify(JSON.parse(fs.readFileSync(inventory, "utf8"))) !== JSON.stringify(sources))
    throw Error("Source/license inventory is stale");
  const source = path.join(output, "x11-source.zip");
  run(python, ["-B", path.join(__dirname, "export-x11-source.py"), project, cache, source, inventory],
    {env:{...process.env, PYTHONDONTWRITEBYTECODE:"1"}});
  files.push({path:"x11-source.zip", bytes:fs.statSync(source).size, sha256:hash(source)});
  fs.writeFileSync(path.join(output, "delivery.json"), JSON.stringify({format:1, sources:sources.commit,
    stageOnly:true, rebuildVerified:false, files}, null, 2) + "\n", {flag:"wx"});
  console.log("Prepared internal X11 delivery (not APK input): " + output);
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(error); process.exitCode = 1; }
}
module.exports = {copyTree, verifyKeyboard};
