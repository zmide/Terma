"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const {selectRuntimePort} = require("../android/runtime/runtime-listen-port.cjs");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "terma-android-port-"));
const file = path.join(directory, "runtime-listen-port");

async function main() {
  const initial = await selectRuntimePort(directory);
  assert.ok(Number.isInteger(initial) && initial >= 1024 && initial <= 65535);
  assert.equal(await selectRuntimePort(directory), initial);
  assert.equal(await selectRuntimePort(directory, initial + 1), initial, "An upgrade hint replaced a saved origin");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const occupied = net.createServer();
  await new Promise((resolve, reject) => occupied.once("error", reject).listen(initial, "127.0.0.1", resolve));
  try {
    assert.equal(await selectRuntimePort(directory), initial, "An occupied origin silently discarded the old workspace");
  } finally { await new Promise(resolve => occupied.close(resolve)); }
  fs.unlinkSync(file);
  assert.equal(await selectRuntimePort(directory, String(initial)), initial, "The previous preview origin was lost on upgrade");
  fs.unlinkSync(file);
  for (const invalid of ["", "0", "80", "65536", "1e4", "02000", "../file", "9000\n9001", "9".repeat(100)]) {
    fs.writeFileSync(file, invalid);
    const before = fs.readFileSync(file);
    await assert.rejects(selectRuntimePort(directory));
    assert.ok(fs.readFileSync(file).equals(before), "Invalid persisted state was overwritten");
    fs.unlinkSync(file);
  }
  fs.mkdirSync(file);
  await assert.rejects(selectRuntimePort(directory));
  fs.rmdirSync(file);
  const outside = path.join(directory, "unrelated");
  fs.writeFileSync(outside, String(initial));
  for (const type of ["symlink", "hardlink"]) {
    try {
      if (type === "symlink") fs.symlinkSync(outside, file);
      else fs.linkSync(outside, file);
    } catch (error) {
      if (type !== "symlink" || !["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) throw error;
      console.log("SKIP Windows symlink creation unavailable");
      continue;
    }
    await assert.rejects(selectRuntimePort(directory));
    assert.equal(fs.readFileSync(outside, "utf8"), String(initial));
    fs.unlinkSync(file);
  }
  fs.unlinkSync(outside);
  const migrated = await selectRuntimePort(directory, "malformed");
  assert.ok(migrated >= 1024 && migrated <= 65535);
  assert.equal(await selectRuntimePort(directory), migrated);
  console.log("Android runtime port passed: stable origin, upgrade, occupied origin, malformed files, directory/link rejection and private permissions");
}

main().catch(error => {console.error(error); process.exitCode = 1;}).finally(() => {
  fs.rmSync(directory, {recursive:true, force:true});
});
