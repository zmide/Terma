"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {hash} = require("./native-build-tools.cjs");
const {copyTree, verifyKeyboard} = require("./stage-x11.cjs");
const sources = require("./x11-sources.cjs");

function validateDelivery(root) {
  assert.ok(fs.lstatSync(root).isDirectory() && !fs.lstatSync(root).isSymbolicLink());
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "delivery.json"), "utf8"));
  assert.equal(manifest.stageOnly, true);
  assert.equal(manifest.rebuildVerified, false);
  assert.equal(manifest.sources, sources.commit);
  assert.equal(manifest.format, 1);
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0 && manifest.files.length <= 5000);
  const names = new Set(), folded = new Set();
  let total = 0;
  for (const file of manifest.files) {
    assert.ok(!/[\\:\x00-\x1f]/.test(file.path));
    assert.ok(file.path.split("/").every(part => part && part !== "." && part !== ".."));
    assert.ok(/^(jniLibs\/(arm64-v8a|x86_64)\/libterma-x11-engine\.so|assets\/x11-(keyboard|licenses)\/.+|x11-source\.zip)$/.test(file.path));
    assert.ok(!folded.has(file.path.toLowerCase())); folded.add(file.path.toLowerCase());
    assert.ok(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= 64 * 1024 * 1024);
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    total += file.bytes; assert.ok(total <= 128 * 1024 * 1024);
    assert.ok(!names.has(file.path)); names.add(file.path);
    const absolute = path.join(root, file.path), stat = fs.lstatSync(absolute);
    assert.ok(stat.isFile() && !stat.isSymbolicLink());
    assert.equal(stat.size, file.bytes); assert.equal(hash(absolute), file.sha256);
  }
  assert.deepEqual([...names].filter(name => name.endsWith(".so")).sort(),
    ["arm64-v8a", "x86_64"].map(abi => "jniLibs/" + abi + "/libterma-x11-engine.so"));
  function scan(directory, prefix = "") {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name), stat = fs.lstatSync(file), relative = prefix + name;
      assert.ok(!stat.isSymbolicLink());
      if (stat.isDirectory()) scan(file, relative + "/");
      else assert.ok(names.has(relative) || relative === "delivery.json", "Unlisted delivery file: " + relative);
    }
  }
  scan(root); verifyKeyboard(path.join(root, "assets/x11-keyboard"));
  assert.ok(names.has("assets/x11-licenses/termux-x11/LICENSE") && names.has("x11-source.zip"));
  console.log("PASS X11 delivery: exact engines, complete file hashes, no fixture libraries and pinned keyboard");
  return manifest;
}
function boundaries(task) {
  const root = fs.mkdtempSync(path.join(task, "delivery-boundaries-"));
  const from = path.join(root, "from"), to = path.join(root, "to");
  fs.mkdirSync(from); fs.mkdirSync(to);
  fs.writeFileSync(path.join(from, "safe.txt"), "sentinel");
  const files = []; copyTree(from, to, files);
  assert.equal(files.length, 1); assert.equal(files[0].sha256, hash(path.join(from, "safe.txt")));
  assert.throws(() => copyTree(from, to, []), /EEXIST/);
  const link = path.join(root, "link");
  fs.symlinkSync(from, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => copyTree(link, to, []), /not a regular/);
  fs.unlinkSync(link);
  fs.symlinkSync(to, path.join(from, "child"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => copyTree(from, path.join(root, "absent"), []), /link is not allowed/);
  fs.unlinkSync(path.join(from, "child"));
  const large = fs.openSync(path.join(from, "large"), "wx"); fs.ftruncateSync(large, 8 * 1024 * 1024 + 1); fs.closeSync(large);
  assert.throws(() => copyTree(from, to, []), /type or size/);
  const keyboard = path.join(root, "keyboard"); fs.mkdirSync(keyboard);
  fs.writeFileSync(path.join(keyboard, "base"), "map");
  const manifest = {version:sources.keyboard.version, source:sources.keyboard.url, sha256:sources.keyboard.sha256,
    files:{base:{bytes:3, sha256:hash(path.join(keyboard, "base"))}}};
  const save = () => fs.writeFileSync(path.join(keyboard, "manifest.json"), JSON.stringify(manifest));
  save(); verifyKeyboard(keyboard);
  fs.writeFileSync(path.join(keyboard, "base"), "bad");
  assert.throws(() => verifyKeyboard(keyboard), /mismatch/);
  manifest.files = {"../outside":{bytes:0, sha256:"0".repeat(64)}}; save();
  assert.throws(() => verifyKeyboard(keyboard), /Unsafe/);
  manifest.sha256 = "0".repeat(64); save(); assert.throws(() => verifyKeyboard(keyboard), /Unpinned/);
  assert.equal(fs.readFileSync(path.join(from, "safe.txt"), "utf8"), "sentinel");
  console.log("PASS X11 delivery boundaries: links, existing targets, oversized files, tampering and traversal rejected");
  console.log("Owned temporary fixtures: " + root);
}
if (require.main === module) {
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use an owned task directory");
  validateDelivery(path.resolve(process.argv[2])); boundaries(process.env.TERMA_ANDROID_CHECK_DIR);
}
module.exports = {validateDelivery};
