"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {device} = require("./check-runtime.cjs");

// Owned emulator only. The production screen is driven by native instrumentation.
const serial = process.env.ANDROID_SERIAL || "";
assert.match(serial, /^emulator-\d+$/);
assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use a task-owned directory");
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "rdp-ui-matrix");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const launch = process.argv.includes("--launch");
const nla = process.argv.includes("--nla");
const hardware = process.argv.includes("--hardware");
const viewport = process.argv.includes("--viewport");
const cursor = process.argv.includes("--cursor");
const keys = process.argv.includes("--keys");
const clipboard = process.argv.includes("--clipboard");
const audio = process.argv.includes("--audio");
const fullscreen = process.argv.includes("--fullscreen");
const dynamic = process.argv.includes("--dynamic");
const originalHardwareIme = device("shell", "settings", "get", "secure", "show_ime_with_hard_keyboard");

function screenshotSet(destination) {
  fs.mkdirSync(destination, {recursive:true});
  for (const name of dynamic ? ["dynamic-pending", "dynamic-applied", "dynamic-window", "dynamic-keyboard", "dynamic-rotated", "dynamic-unsupported", "dynamic-limit"]
    : fullscreen ? ["fullscreen-certificate", "fullscreen-desktop", "fullscreen-keyboard",
      "fullscreen-windowed", "fullscreen-background", "fullscreen-disconnected"]
    : audio ? ["audio-stereo", "audio-mono", "audio-focus-lost", "audio-background"]
    : clipboard ? ["clipboard-phone", "clipboard-remote", "clipboard-closed", "clipboard-cancelled", "clipboard-background"]
    : keys ? ["keys-panel", "keys-bottom", "keys-closed"]
    : cursor ? ["cursor-custom", "cursor-moved", "cursor-hidden", "cursor-cached", "cursor-default",
    "cursor-large", "cursor-zoom", "cursor-mono", "cursor-color", "cursor-invert", "cursor-invert-zoom"]
    : viewport ? ["viewport-zoom", "viewport-pan", "viewport-controls", "viewport-fit", "viewport-resized"]
    : hardware ? ["hardware-keyboard", "hardware-mouse"]
    : nla ? ["nla-certificate", "nla-desktop", "nla-rejected"]
    : launch ? ["launch-options", "launch-password", "launch-keyboard", "launch-certificate", "launch-desktop",
      "launch-standard-options", "launch-saved", "launch-expired"]
    : ["certificate-reject", "certificate", "desktop", "resized", "stopped", "fourk-landscape", "fourk-portrait"]) {
    const bytes = execFileSync(adb, ["-s", serial, "exec-out", "run-as", "com.zmide.terma",
      "cat", `cache/rdp-ui/${name}.png`], {windowsHide:true, maxBuffer:16 * 1024 * 1024});
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    fs.writeFileSync(path.join(destination, `${name}.png`), bytes);
  }
  if (audio) {
    const report = execFileSync(adb, ["-s", serial, "exec-out", "run-as", "com.zmide.terma",
      "cat", "cache/rdp-ui/audio-flinger.txt"], {windowsHide:true, encoding:"utf8"});
    assert.match(report, /Tracks|AudioStream|AAudio|Track/);
    fs.writeFileSync(path.join(destination, "audio-flinger.txt"), report);
  }
}

try {
  fs.mkdirSync(directory, {recursive:true});
  if (launch || fullscreen || dynamic) device("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "1");
  for (const size of [{name:"phone", value:"840x1600"}, {name:"tablet", value:"2100x1600"}]) {
    device("shell", "wm", "size", size.value);
    for (const language of ["en-US", "zh-CN"]) {
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
      for (const theme of ["light", "dark"]) {
        const key = `${size.name}-${language}-${theme}`;
        device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
        device("shell", "settings", "put", "system", "font_scale", size.name === "phone" ? "1.3" : "1.0");
        // Configuration changes can recreate an existing MainActivity asynchronously.
        // Start each case cold after setting all display preferences, so that
        // this is a layout test rather than an unintended mid-login rotation.
        device("shell", "am", "force-stop", "com.zmide.terma");
        device("shell", "run-as", "com.zmide.terma", "rm", "-rf", "cache/rdp-ui");
        const report = execFileSync(process.execPath, [path.join(__dirname, "check-rdp.cjs"),
          dynamic ? "--dynamic-screen-only" : fullscreen ? "--fullscreen-only" : audio ? "--audio-only" : clipboard ? "--clipboard-ui-only" : keys ? "--keys-only" : cursor ? "--cursor-only" : viewport ? "--viewport-only" : hardware ? "--hardware-only" : nla ? "--nla-screen-only" : launch ? "--launch-only" : "--screen-only"],
          {env:process.env, windowsHide:true, encoding:"utf8", timeout:clipboard || audio || fullscreen || dynamic ? 255_000 : 135_000});
        fs.writeFileSync(path.join(directory, `${key}.txt`), report);
        screenshotSet(path.join(directory, key));
        device("shell", "run-as", "com.zmide.terma", "rm", "-rf", "cache/rdp-ui");
        console.log(`PASS native RDP ${key}${size.name === "phone" ? " font 1.3" : ""}`);
      }
    }
  }
} finally {
  if (launch || fullscreen || dynamic) {
    if (originalHardwareIme.trim() === "null") device("shell", "settings", "delete", "secure", "show_ime_with_hard_keyboard");
    else device("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", originalHardwareIme.trim());
  }
  device("shell", "wm", "size", "reset");
  device("shell", "settings", "put", "system", "font_scale", "1.0");
  device("shell", "cmd", "uimode", "night", "no");
  device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "en-US");
}
