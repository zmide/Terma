"use strict";

// The emulator checks native navigation/empty state and lifecycle only.
// System USB grants and serial IO need a real OTG device; no USB broadcasts are forged.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL;
assert.match(serial || "", /^emulator-\d+$/);
const root = process.env.TERMA_ANDROID_CHECK_DIR;
assert.ok(root, "Use a task-owned output directory");
const directory = path.join(root, "usb-devices");
const find = expression => waitNode(node => node.package === "com.zmide.terma" && expression.test(node.label));
const capture = name => fs.writeFileSync(path.join(directory, name + ".png"), execFileSync(adb,
  ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));

function syntheticStates(stage) {
  const owner = randomUUID();
  assert.match(owner, /^[a-f0-9-]{36}$/);
  const owned = "cache/usb-ui-" + owner;
  try {
    const report = device("shell", "am", "instrument", "-w", "-e", "class",
      "com.zmide.terma.UsbDevicesUiTest", "-e", "usbFixtureId", owner,
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    fs.writeFileSync(path.join(directory, stage + "-synthetic.txt"), report);
    for (const name of ["available", "unrecognized", "pending", "denied", "authorized", "detached", "failed"]) {
      const file = owned + "/" + name + ".png";
      if (device("shell", "run-as", "com.zmide.terma", "find", owned, "-name", name + ".png") === file)
        fs.writeFileSync(path.join(directory, stage + "-" + name + ".png"), execFileSync(adb,
          ["-s", serial, "exec-out", "run-as", "com.zmide.terma", "cat", file],
          {windowsHide:true, maxBuffer:12*1024*1024}));
    }
    assert.match(report, /OK \(1 test\)/, report);
    for (const name of ["available", "unrecognized", "pending", "denied", "authorized", "detached", "failed"])
      assert.ok(fs.statSync(path.join(directory, stage + "-" + name + ".png")).size > 0);
    console.log("PASS Synthetic USB UI: driver metadata, authorization, duplicate suppression, denial, grant, detach and failure " + stage);
  } finally {
    device("shell", "run-as", "com.zmide.terma", "rm", "-rf", owned);
    // finish() is asynchronous. Reopen a fresh production Activity.
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
  }
}

async function openUsb() {
  tap(await find(/^(App settings|应用设置)$/));
  for (let attempt = 0; attempt < 6; attempt++) {
    const visible = nodes();
    const button = visible.find(node => /^(USB devices|USB 设备)$/.test(node.text));
    const list = visible.find(node => node.package === "com.zmide.terma" && node.scrollable === "true");
    const size = device("shell", "wm", "size").match(/(?:Override|Physical) size: (\d+)x(\d+)/g).at(-1).match(/(\d+)x(\d+)/);
    if (button) {
      const [, top, , bottom] = button.bounds.match(/\d+/g).map(Number);
      if (top > 100 && bottom < +size[2] - 60) { tap(button); return; }
    }
    assert.ok(list, "USB settings entry cannot be reached");
    const [left, top, right, bottom] = list.bounds.match(/\d+/g).map(Number);
    const x = String(Math.round((left + right) / 2));
    device("shell", "input", "swipe", x, String(bottom - 60), x, String(top + 60), "350");
  }
  assert.fail("USB settings entry did not scroll into view");
}

async function main() {
  fs.mkdirSync(directory, {recursive:true});
  const size = device("shell", "wm", "size");
  const night = device("shell", "cmd", "uimode", "night");
  const sdk = Number(device("shell", "getprop", "ro.build.version.sdk"));
  const locales = sdk >= 33 ? device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0") : null;
  try {
    const report = device("shell", "am", "instrument", "-w", "-e", "class",
      "com.zmide.terma.NativeUsbAccessTest", "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    assert.match(report, /OK \(14 tests\)/, report);
    console.log("PASS USB policy, framework enumeration and receiver lifecycle: 14 checks");
    const serialReport = device("shell", "am", "instrument", "-w", "-e", "class",
      "com.zmide.terma.NativeUsbSerialTest", "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    fs.writeFileSync(path.join(directory, "serial-core.txt"), serialReport);
    assert.match(serialReport, /OK \(16 tests\)/, serialReport);
    console.log("PASS USB serial permission, session ownership, bounded IO and packaged license: 16 checks");
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
    if (process.argv.includes("--native-only")) { syntheticStates("native-" + serial); return; }
    assert.ok(sdk >= 33, "The eight-case native app locale driver requires API 33+");
    const selected = (process.env.TERMA_ANDROID_UI_CASES || "").split(",").filter(Boolean);
    for (const name of selected) assert.match(name, /^(phone|tablet)-(en-US|zh-CN)-(light|dark)$/);
    // These are entirely native screens. System locale/theme changes suffice;
    // no WebView state, browser storage or backend preferences are modified.
    for (const viewport of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}])
    for (const language of ["en-US", "zh-CN"])
    for (const theme of ["light", "dark"]) {
      const stage = `${viewport.name}-${language}-${theme}`;
      if (selected.length && !selected.includes(stage)) continue;
      device("shell", "am", "force-stop", "com.zmide.terma");
      device("shell", "wm", "size", `${viewport.width}x${viewport.height}`);
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
      device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
      device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
      await find(language === "zh-CN" ? /^应用设置$/ : /^App settings$/);
      await openUsb();
      await find(language === "zh-CN" ? /^上一?级$/ : /^Up$/);
      await find(/^(No USB devices detected|未检测到 USB 设备|This system does not report USB|当前系统未报告 USB)/);
      await find(/^(After authorization|授权后)/);
      const visible = nodes().filter(node => node.package === "com.zmide.terma");
      assert.ok(!visible.some(node => /^(Authorize device|授权设备|Waiting for system authorization|等待系统授权)/.test(node.text)),
        "An absent device must not have an authorization action");
      for (const control of visible.filter(node => node.clickable === "true")) {
        const [left, top, right, bottom] = control.bounds.match(/\d+/g).map(Number);
        assert.ok(left >= 0 && top >= 0 && right <= viewport.width && bottom <= viewport.height,
          "USB control outside the viewport: " + control.text);
      }
      capture(stage + "-empty");
      tap(await find(/^(Refresh|刷新)$/));
      await find(/^(No USB devices detected|未检测到 USB 设备|This system does not report USB|当前系统未报告 USB)/);
      device("shell", "input", "keyevent", "KEYCODE_HOME");
      await delay(700);
      device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
      await find(/^(After authorization|授权后)/);
      capture(stage + "-resumed");
      device("shell", "input", "keyevent", "KEYCODE_BACK");
      await find(/^(SFTP schedules|SFTP 定时传输)$/);
      tap(await find(/^(Workspace|工作区)$/));
      console.log("PASS USB native empty state, refresh, foreground return, Back and reachable actions " + stage);
      syntheticStates(stage);
    }
  } catch (error) {
    try {
      capture("failure");
      fs.writeFileSync(path.join(directory, "failure-nodes.json"), JSON.stringify(nodes(), null, 2));
    } catch (captureError) { console.error("USB failure capture failed:", captureError.message); }
    throw error;
  } finally {
    device("shell", "wm", "size", size.match(/Override size: (\d+x\d+)/)?.[1] || "reset");
    device("shell", "cmd", "uimode", "night", /Night mode: yes/.test(night) ? "yes" : /Night mode: auto/.test(night) ? "auto" : "no");
    if (locales !== null) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
      "--locales", locales.match(/\[([^\]]*)\]/)?.[1] || "");
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
