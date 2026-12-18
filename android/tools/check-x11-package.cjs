"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {validateDelivery} = require("./check-x11-delivery.cjs");
const task = process.env.TERMA_ANDROID_CHECK_DIR;
assert.ok(task, "Use an owned task directory");
const source = path.resolve(process.argv[2]);
validateDelivery(source);
const root = fs.mkdtempSync(path.join(task, "package-boundaries-"));
fs.cpSync(source, root, {recursive:true});
const file = path.join(root, "delivery.json");
const original = fs.readFileSync(file, "utf8");
function reject(change) {
  const manifest = JSON.parse(original); change(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => validateDelivery(root));
  fs.writeFileSync(file, original);
}
reject(manifest => { manifest.sources = "0".repeat(40); });
reject(manifest => { manifest.files[0].path = "../outside"; });
reject(manifest => { manifest.files[0].sha256 = "0".repeat(64); });
reject(manifest => { manifest.files[0].bytes += 1; });
reject(manifest => { manifest.files.push({...manifest.files[0]}); });
reject(manifest => { manifest.files[0].bytes = 128 * 1024 * 1024; });
fs.writeFileSync(path.join(root, "unlisted.txt"), "must reject");
assert.throws(() => validateDelivery(root), /Unlisted/);
fs.unlinkSync(path.join(root, "unlisted.txt"));
const before = fs.readFileSync(path.resolve(__dirname, "../app/build/generated/x11/assets/x11-licenses/delivery.json"));
const result = spawnSync(process.execPath, [path.join(__dirname, "prepare-x11-package.cjs")],
  {env:{...process.env, TERMA_X11_DELIVERY:""}, encoding:"utf8", windowsHide:true});
assert.notEqual(result.status, 0); assert.match(result.stderr, /TERMA_X11_DELIVERY/);
assert.deepEqual(fs.readFileSync(path.resolve(__dirname, "../app/build/generated/x11/assets/x11-licenses/delivery.json")), before);
console.log("PASS X11 package boundaries: stale revisions, traversal, tampering, size, duplicates, unlisted files and missing build input rejected");
console.log("Owned boundary fixtures: " + root);
