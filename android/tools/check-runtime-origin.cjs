"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const {execFileSync} = require("node:child_process");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const directory = "F:/TermaAndroid/runtime-origin-check";
const packageName = "com.zmide.terma";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";

async function main() {
  assert.match(serial, /^emulator-\d+$/, "Process-stop checks require a disposable emulator");
  fs.mkdirSync(directory, {recursive:true});
  let cdp, mapped = false, contacts = 0;
  const trap = net.createServer(socket => { contacts++; socket.destroy(); });
  try {
    cdp = await openDevTools();
    const origin = await cdp.evaluate("location.origin");
    const port = String(new URL(origin).port);
    assert.equal(device("shell", "run-as", packageName, "cat", "files/runtime-listen-port"), port);
    assert.equal(await cdp.evaluate("fetch('/api/connections',{credentials:'omit'}).then(r=>r.status)"), 401);
    cdp.close();
    device("shell", "am", "force-stop", packageName);
    await new Promise((resolve, reject) => trap.once("error", reject).listen(0, "127.0.0.1", resolve));
    assert.ok(!device("reverse", "--list").split("\n").some(line => line.split(/\s+/)[1] === `tcp:${port}`));
    device("reverse", "--no-rebind", `tcp:${port}`, `tcp:${trap.address().port}`);
    mapped = true;
    device("shell", "am", "start", "-n", packageName + "/.MainActivity");
    let failed = false;
    for (let attempt = 0; attempt < 150 && !failed; attempt++) {
      failed = device("shell", "run-as", packageName, "ls", "files").split(/\s+/).includes("runtime-error");
      if (!failed) await delay(200);
    }
    assert.ok(failed, "Occupied runtime port did not fail closed");
    assert.ok(!device("shell", "run-as", packageName, "ls", "files").split(/\s+/).includes("terma-node-port"),
      "An occupied origin was published as a usable runtime");
    assert.equal(contacts, 0, "Native authentication contacted the occupying service");
    await delay(800);
    fs.writeFileSync(directory + "/occupied-port.png", execFileSync(adb,
      ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
    device("shell", "am", "force-stop", packageName);
    device("reverse", "--remove", `tcp:${port}`); mapped = false;
    device("shell", "am", "start", "-n", packageName + "/.MainActivity");
    cdp = await openDevTools();
    assert.equal(await cdp.evaluate("location.origin"), origin);
    assert.equal(await cdp.evaluate("fetch('/api/connections').then(r=>r.status)"), 200);
    assert.equal(await cdp.evaluate("fetch('/api/connections',{credentials:'omit'}).then(r=>r.status)"), 401);
    console.log("PASS APK stable origin, occupied-port fail-closed, no credential handoff and recovery with authentication");
  } finally {
    cdp?.close();
    if (mapped) {
      device("shell", "am", "force-stop", packageName);
      const port = device("shell", "run-as", packageName, "cat", "files/runtime-listen-port");
      assert.match(port, /^\d{4,5}$/);
      device("reverse", "--remove", `tcp:${port}`);
      device("shell", "am", "start", "-n", packageName + "/.MainActivity");
    }
    await new Promise(resolve => trap.close(resolve));
    if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
  }
}

main().catch(error => {console.error(error); process.exitCode = 1;});
