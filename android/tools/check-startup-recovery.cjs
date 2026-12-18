"use strict";

// Dedicated emulator only. The test APK renders the production native surface;
// it does not inject failed credentials or a browser bridge into the application.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFileSync} = require("node:child_process");
const {device, delay} = require("./check-runtime.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const directory = `F:/TermaAndroid/startup-recovery-${serial}`;

async function main() {
  assert.match(serial, /^emulator-\d+$/);
  const api = Number(device("shell", "getprop", "ro.build.version.sdk"));
  fs.mkdirSync(directory, {recursive:true});
  const languages = api >= 33 ? ["en-US", "zh-CN"] : ["en-US"];
  if (api >= 33)
    device("shell", "pm", "grant", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS");
  try {
    for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
      device("shell", "wm", "size", `${size.width}x${size.height}`);
      for (const language of languages) {
        if (api >= 33)
          device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma",
            "--user", "0", "--locales", language);
        for (const theme of ["light", "dark"]) {
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          await delay(500);
          const report = device("shell", "am", "instrument", "-w", "-e", "class",
            "com.zmide.terma.StartupRecoveryUiTest",
            "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
          assert.match(report, /OK \(1 test\)/, report);
          fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}.png`, execFileSync(adb,
            ["-s", serial, "exec-out", "run-as", "com.zmide.terma",
              "cat", "cache/startup-recovery-check.png"], {windowsHide:true, maxBuffer:12*1024*1024}));
          console.log(`PASS API ${api} transient startup recovery surface and retry action ${size.name} ${language} ${theme}`);
        }
      }
    }
  } finally {
    device("shell", "run-as", "com.zmide.terma", "rm", "-f",
      "cache/startup-recovery-check.png", "cache/startup-recovery-nodes.txt");
    device("shell", "wm", "size", "reset");
    device("shell", "cmd", "uimode", "night", "no");
    if (api >= 33)
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma",
        "--user", "0", "--locales", "");
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
