"use strict";
// Owned emulator only. New XDMCP native confirmation is driven through Kotlin, not an HTTP launch.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {spawn, execFileSync} = require("node:child_process");
const {device} = require("./check-runtime.cjs");
const serial = process.env.ANDROID_SERIAL;
const output = process.env.TERMA_ANDROID_CHECK_DIR;
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
assert.match(serial || "", /^emulator-\d+$/);
assert.ok(output, "Use a task-owned output directory");
const directory = path.join(output, "xdmcp-native");
fs.mkdirSync(directory, {recursive:true});

async function instrument(classes, name, count) {
  device("shell", "am", "force-stop", "com.zmide.terma");
  const report = await new Promise((resolve, reject) => {
    const child = spawn(adb, ["-s", serial, "shell", "am", "instrument", "-w", "-e", "class",
      classes.map(value => "com.zmide.terma." + value).join(","),
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner"], {windowsHide:true, env:process.env});
    let text = "", expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      device("shell", "am", "force-stop", "com.zmide.terma");
      child.kill();
    }, 180_000);
    child.stdout.on("data", bytes => {text += bytes;});
    child.stderr.on("data", bytes => {text += bytes;});
    child.once("error", error => {clearTimeout(timeout);reject(error);});
    child.once("exit", code => {
      clearTimeout(timeout);
      fs.writeFileSync(path.join(directory, name + ".txt"), text);
      if (expired || code !== 0) reject(Error("Native instrumentation failed:\n" + text));
      else resolve(text);
    });
  });
  assert.match(report, new RegExp(`OK \\(${count} tests?\\)`), report);
  console.log(`PASS native XDMCP ${name}: ${count} checks`);
}
async function main() {
  if (!process.argv.includes("--ui")) {
    await instrument(["NodeXdmcpLaunchTest", "NativeX11WorkspaceTest", "NativeX11AuthorizationTest",
      "NodeRdpLaunchTest"], "ownership", 13);
    return;
  }
  const locale = device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0")
    .match(/\[([^\]]*)\]/)?.[1] || "";
  const font = device("shell", "settings", "get", "system", "font_scale").trim();
  const night = device("shell", "cmd", "uimode", "night").match(/Night mode: (yes|no|auto)/)?.[1] || "no";
  const size = device("shell", "wm", "size").match(/Override size: (\d+x\d+)/)?.[1];
  try {
    for (const [kind, dimensions] of [["phone", "840x1600"], ["tablet", "2100x1600"]]) {
      device("shell", "wm", "size", dimensions);
      device("shell", "settings", "put", "system", "font_scale", kind === "phone" ? "1.3" : "1.0");
      for (const language of ["en-US", "zh-CN"]) {
        device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
        for (const theme of ["light", "dark"]) {
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          const key = `${kind}-${language}-${theme}`;
          await instrument(["NativeXdmcpLaunchScreenTest"], key, 1);
          const destination = path.join(directory, key);
          fs.mkdirSync(destination, {recursive:true});
          for (const name of ["details", "confirm", "authentication-workspace", "background"]) {
            const bytes = execFileSync(adb, ["-s", serial, "exec-out", "run-as", "com.zmide.terma",
              "cat", `cache/xdmcp-ui/${name}.png`], {windowsHide:true, maxBuffer:16*1024*1024});
            assert.equal(bytes.subarray(0,8).toString("hex"), "89504e470d0a1a0a");
            fs.writeFileSync(path.join(destination, name + ".png"), bytes);
          }
          device("shell", "run-as", "com.zmide.terma", "rm", "-rf", "cache/xdmcp-ui");
        }
      }
    }
  } finally {
    device("shell", "run-as", "com.zmide.terma", "rm", "-rf", "cache/xdmcp-ui");
    device("shell", "wm", "size", size || "reset");
    if (font === "null") device("shell", "settings", "delete", "system", "font_scale");
    else device("shell", "settings", "put", "system", "font_scale", font);
    device("shell", "cmd", "uimode", "night", night);
    device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", locale);
  }
}
if (require.main === module) main().catch(error => {console.error(error);process.exitCode = 1;});
