"use strict";

// Only the explicitly named emulator's private synthetic checkpoints are changed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {createHash, randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const {runWebUiMatrix} = require("./web-ui-driver.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL;
assert.match(serial || "", /^emulator-\d+$/);
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "baseline-management");
const digest = text => createHash("sha256").update(text).digest("hex");
const id = randomUUID();
const keys = [1, 2, 3].map(number => digest(id + number));
const storage = "no_backup/sftp-baselines/";
const find = expression => waitNode(node => node.package === "com.zmide.terma" && expression.test(node.label));
const recordPath = key => {
  assert.ok(keys.includes(key));
  return storage + key + ".json";
};
const write = (key, text) => execFileSync(adb, ["-s", serial, "shell", "run-as", "com.zmide.terma",
  "tee", recordPath(key)], {input:text, windowsHide:true});
function save(key, time) {
  const payload = JSON.stringify({version:1, key, savedAt:time, entries:[]});
  write(key, JSON.stringify({payload, sha256:digest(payload)}));
}
const clean = () => keys.forEach(key => ["", ".bak", ".new"].forEach(suffix =>
  device("shell", "run-as", "com.zmide.terma", "rm", "-f", recordPath(key) + suffix)));
const capture = name => fs.writeFileSync(path.join(directory, name + ".png"), execFileSync(adb,
  ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));

async function main() {
  fs.mkdirSync(directory, {recursive:true});
  let cdp, preferences, storageState;
  const size = device("shell", "wm", "size");
  const night = device("shell", "cmd", "uimode", "night");
  const locales = Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33
    ? device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0") : null;
  try {
    const native = device("shell", "am", "instrument", "-w", "-r", "-e", "class",
      "com.zmide.terma.NativeSftpBaselineManagementTest",
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    assert.match(native, /OK \(6 tests\)/, native);
    console.log(native);
    console.log("PASS Baseline management contracts (platform-denied hard-link creation may be skipped): stale/invalid batch selection, damaged/oversized/interrupted records, limits, symlink rejection and unrelated-file preservation " + serial);
    if (process.argv.includes("--native-only")) return;
    assert.ok(Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33);
    const current = device("shell", "run-as", "com.zmide.terma", "find", "no_backup", "-maxdepth", "2", "-type", "f");
    assert.equal(current.split(/\r?\n/).filter(name => /^no_backup\/sftp-baselines\/[a-f0-9]{64}\.json/.test(name)).length, 0,
      "Use an emulator with no existing baseline records; never select a user's checkpoints");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    preferences = await cdp.evaluate("fetch('/api/runtime-settings').then(r=>r.json())");
    storageState = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client;
      device("shell", "run-as", "com.zmide.terma", "mkdir", "-p", storage);
      save(keys[0], 1700000000000);
      save(keys[1], 1700000001000);
      write(keys[2], "synthetic damaged checkpoint");
      tap(await find(/^(App settings|应用设置)$/));
      tap(await find(/^(SFTP baselines|SFTP 同步基线)$/));
      await find(/^(3 \/ 32 checkpoints|3 \/ 32 条基线)$/);
      await find(/^(Damaged or incomplete checkpoint|基线已损坏或未完整写入)/);
      capture(context.stage + "-list");
      const single = await waitNode(node => node.package === "com.zmide.terma" &&
        node.checkable === "true" && node["content-desc"].endsWith(keys[0].slice(0, 12)));
      tap(single);
      tap(await find(/^(Remove selected \(1\)|清除所选（1）)$/));
      await find(/^(Remove 1 selected checkpoint\?|清除选中的 1 条基线)/);
      capture(context.stage + "-confirmation");
      tap(await find(/^(Close|关闭)$/));
      await find(/^(3 \/ 32 checkpoints|3 \/ 32 条基线)$/);
      assert.ok(keys.every(key => device("shell", "run-as", "com.zmide.terma", "cat", recordPath(key)).length > 0));
      tap(await find(/^(Remove selected \(1\)|清除所选（1）)$/));
      await find(/^(Confirm removal|确认清除)$/);
      save(keys[0], 1700000002000);
      tap(await find(/^(Confirm removal|确认清除)$/));
      await find(/^(Could not confirm the operation|未能确认操作结果)/);
      assert.ok(keys.every(key => device("shell", "run-as", "com.zmide.terma", "cat", recordPath(key)).length > 0));
      capture(context.stage + "-stale");
      tap(await find(/^(Refresh|刷新)$/));
      await find(/^(3 \/ 32 checkpoints|3 \/ 32 条基线)$/);
      tap(await find(/^(Select all|全选)$/));
      tap(await find(/^(Remove selected \(3\)|清除所选（3）)$/));
      await find(/^(Confirm removal|确认清除)$/);
      const controls = nodes().filter(node => node.package === "com.zmide.terma" && node.clickable === "true");
      for (const control of controls) {
        const [left, top, right, bottom] = control.bounds.match(/\d+/g).map(Number);
        assert.ok(left >= 0 && top >= 0 && right <= context.size.width && bottom <= context.size.height,
          "Clipped baseline confirmation control: " + control.text);
      }
      tap(await find(/^(Confirm removal|确认清除)$/));
      await find(/^(No saved checkpoints\.|没有已保存的基线。)$/);
      for (const key of keys) assert.equal(device("shell", "run-as", "com.zmide.terma", "find", storage,
        "-maxdepth", "1", "-name", key + ".json*"), "");
      capture(context.stage + "-empty");
      tap(await find(/^(Up|上一级)$/));
      await find(/^(SFTP baselines|SFTP 同步基线)$/);
      tap(await find(/^(Workspace|工作区)$/));
      console.log("PASS Baseline list, explicit single/batch confirmation, cancel, stale-state preservation, refresh, removal and reachable Back " + context.stage);
    });
  } catch (error) {
    capture("failure");
    fs.writeFileSync(path.join(directory, "failure-nodes.json"), JSON.stringify(nodes(), null, 2));
    throw error;
  } finally {
    clean();
    if (cdp && preferences) {
      await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({language:${JSON.stringify(preferences.language)}})}).then(r=>r.status)`);
      if (storageState) await cdp.evaluate(`(()=>{localStorage.clear();for(const [key,value] of Object.entries(${JSON.stringify(storageState)}))
        localStorage.setItem(key,value);return true})()`);
    }
    cdp?.close();
    device("shell", "wm", "size", size.match(/Override size: (\d+x\d+)/)?.[1] || "reset");
    device("shell", "cmd", "uimode", "night", /Night mode: yes/.test(night) ? "yes" : /Night mode: auto/.test(night) ? "auto" : "no");
    if (locales !== null) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
      "--locales", locales.match(/\[([^\]]*)\]/)?.[1] || "");
    const forward = "tcp:" + (process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
    if (cdp && device("forward", "--list").includes(forward)) device("forward", "--remove", forward);
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
