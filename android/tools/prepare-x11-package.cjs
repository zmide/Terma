"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {hash, run} = require("./native-build-tools.cjs");
const {validateDelivery} = require("./check-x11-delivery.cjs");
const {productionBinaries} = require("./check-x11.cjs");
const project = path.resolve(__dirname, "../..");
const output = path.join(project, "android/app/build/generated/x11");

function noLinks(root) {
  const stat = fs.lstatSync(root);
  assert.ok(!stat.isSymbolicLink(), "Linked X11 package path");
  if (stat.isDirectory()) for (const name of fs.readdirSync(root)) noLinks(path.join(root, name));
}
function prepare(delivery, target = output) {
  assert.equal(target, output, "Only the app-owned generated X11 directory is writable");
  const root = fs.realpathSync(delivery);
  assert.equal(root.toLowerCase(), path.resolve(delivery).toLowerCase(), "Delivery path alias");
  noLinks(root);
  const manifest = validateDelivery(root);
  productionBinaries(path.join(root, "jniLibs"));
  const python = process.env.TERMA_PYTHON || "C:/Users/junruo/AppData/Local/Programs/Python/Python312/python.exe";
  run(python, ["-B", path.join(__dirname, "check-x11-source.py"), path.join(root, "x11-source.zip"),
    project, path.join(root, "assets/x11-licenses/source-manifest.json")]);
  const parent = path.dirname(output);
  fs.mkdirSync(parent, {recursive:true});
  assert.equal(fs.realpathSync(parent).toLowerCase(), parent.toLowerCase(), "Linked generated directory");
  if (fs.existsSync(output)) { noLinks(output); fs.rmSync(output, {recursive:true}); }
  fs.mkdirSync(output);
  try {
    for (const file of manifest.files) {
      const relative = file.path === "x11-source.zip" ? "assets/x11-licenses/corresponding-source.zip" : file.path;
      const to = path.join(output, relative);
      fs.mkdirSync(path.dirname(to), {recursive:true});
      fs.copyFileSync(path.join(root, file.path), to, fs.constants.COPYFILE_EXCL);
      assert.equal(hash(to), file.sha256, "X11 delivery changed while copying");
    }
    fs.writeFileSync(path.join(output, "assets/x11-licenses/delivery.json"), JSON.stringify(manifest, null, 2) + "\n", {flag:"wx"});
    console.log("PASS Prepared audited X11 APK inputs; feature availability remains owned by a foreground native session");
  } catch (error) { noLinks(output); fs.rmSync(output, {recursive:true}); throw error; }
}
if (require.main === module) {
  try {
    assert.ok(process.env.TERMA_X11_DELIVERY, "Set TERMA_X11_DELIVERY to an audited stage-x11.cjs delivery directory");
    prepare(process.env.TERMA_X11_DELIVERY);
  } catch (error) { console.error(error); process.exitCode = 1; }
}
module.exports = {prepare};
