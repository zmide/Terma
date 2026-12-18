"use strict";

// Disposable emulator only. An unavailable system provider must not crash the
// Activity or prevent access to native settings; this does not prove Web parity.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFileSync} = require("node:child_process");
const {device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const directory = `F:/TermaAndroid/webview-recovery-${serial}`;
const find = pattern => waitNode(node => node.package === "com.zmide.terma" && pattern.test(node.label));

async function main() {
  assert.match(serial, /^emulator-\d+$/);
  const api = Number(device("shell", "getprop", "ro.build.version.sdk"));
  const original = device("shell", "dumpsys", "webviewupdate");
  const current = /Current WebView package \(name, version\): \(([\w.]+), ([\d.]+)\)/.exec(original);
  const provider = current?.[1];
  const disable = process.argv.includes("--disable-provider");
  const old = process.argv.includes("--old-provider");
  assert.ok(old ? current && Number(current[2].split(".")[0]) < 113 :
    disable ? provider : !provider, "Select a missing/old-provider image, or explicitly disable its provider");
  fs.mkdirSync(directory, {recursive:true});
  let originPort;
  try {
    if (disable) device("shell", "pm", "disable-user", "--user", "0", provider);
    const languages = api >= 33 ? ["en-US", "zh-CN"] : ["en-US"];
    for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
      device("shell", "wm", "size", `${size.width}x${size.height}`);
      for (const language of languages) {
        if (api >= 33) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma",
          "--user", "0", "--locales", language);
        for (const theme of ["light", "dark"]) {
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          device("shell", "am", "force-stop", "com.zmide.terma");
          device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
          await find(/Android (System WebView|系统 WebView)/);
          await find(/^(Restart app|重新启动)$/);
          const readyPort = device("shell", "run-as", "com.zmide.terma", "cat", "files/terma-node-port");
          assert.match(readyPort, /^[1-9]\d{3,4}$/);
          if (originPort) assert.equal(readyPort, originPort, "Native recovery changed the saved workspace origin");
          originPort = readyPort;
          assert.equal(device("shell", "run-as", "com.zmide.terma", "cat", "files/runtime-listen-port"), readyPort);
          await delay(500);
          assert.ok(!nodes().some(node => node.class === "android.webkit.WebView"));
          fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}.png`, execFileSync(adb,
            ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
          tap(await find(/^(App settings|应用设置)$/));
          await find(/^(Device files|本机文件)$/);
          device("shell", "input", "keyevent", "KEYCODE_BACK");
          await find(/Android (System WebView|系统 WebView)/);
          console.log(`PASS API ${api} ${old ? "old" : "missing"} WebView recovery ${size.name} ${language} ${theme}`);
        }
      }
    }
    tap(await find(/^(Restart app|重新启动)$/));
    await delay(2000);
    await find(/Android (System WebView|系统 WebView)/);
    const pid = device("shell", "pidof", "com.zmide.terma");
    assert.doesNotMatch(device("logcat", "-d", "--pid=" + pid, "-s", "AndroidRuntime:E"), /FATAL EXCEPTION/);
    console.log("PASS Unavailable-provider restart remains recoverable without an Activity crash");
  } finally {
    if (disable) device("shell", "pm", "enable", "--user", "0", provider);
    device("shell", "wm", "size", "reset");
    device("shell", "cmd", "uimode", "night", "no");
    if (api >= 33) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma",
      "--user", "0", "--locales", "");
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
