"use strict";

// Called with a disposable emulator and a real SAF-authorized fixture tree.
// The target process is deliberately ended by its production Exit action.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFile, execFileSync} = require("node:child_process");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const directory = "F:/TermaAndroid/download-device-check";
const controls = pattern => nodes().filter(node => pattern.test(node.text));
const files = root => device("shell", "ls", "-A", root).split(/\r?\n/).filter(Boolean);
const capture = name => fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb,
  ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));

async function wait(check, description) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (check()) return;
    await delay(150);
  }
  assert.fail(description);
}

async function expand(pattern) {
  device("shell", "cmd", "statusbar", "expand-notifications");
  for (let attempt = 0; attempt < 12; attempt++) {
    const visible = nodes();
    if (visible.some(node => pattern.test(node.text))) return;
    const button = visible.find(node => node["resource-id"] === "android:id/expand_button" &&
      /^(Expand|展开)$/.test(node["content-desc"]));
    if (button) tap(button);
    else {
      const list = visible.find(node => node["resource-id"] === "com.android.systemui:id/notification_stack_scroller");
      assert.ok(list, "The Android notification list is not visible");
      const [left, top, right, bottom] = list.bounds.match(/\d+/g).map(Number);
      const x = String(Math.round((left + right) / 2));
      device("shell", "input", "swipe", x, String(Math.round(top + (bottom - top) * .85)),
        x, String(Math.round(top + (bottom - top) * .4)), "350");
    }
    await delay(300);
  }
  await waitNode(node => pattern.test(node.text));
}

async function checkDownloadUi({fixture, root}) {
  assert.match(serial, /^emulator-\d+$/);
  assert.match(root, /^\/sdcard\/Download\/Terma-folder-check-[a-f0-9]{8}$/);
  assert.equal(files(root).length, 0, "Only the isolated download fixture may be used");
  fs.mkdirSync(directory, {recursive:true});
  let cdp, originalLanguage, originalTheme;
  try {
    cdp = await openDevTools();
    originalLanguage = await cdp.evaluate("fetch('/api/runtime-settings').then(r=>r.json()).then(s=>s.language)");
    originalTheme = await cdp.evaluate("localStorage.getItem('theme')");
    const selected = (process.env.TERMA_ANDROID_UI_CASES || "").split(",").filter(Boolean);
    for (const name of selected) assert.match(name, /^(phone|tablet)-(en-US|zh-CN)-(light|dark)$/);
    for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
      if (selected.length && !selected.some(name => name.startsWith(size.name + "-"))) continue;
      device("shell", "wm", "size", `${size.width}x${size.height}`);
      for (const language of ["en-US", "zh-CN"]) {
        if (selected.length && !selected.some(name => name.startsWith(`${size.name}-${language}-`))) continue;
        device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
        for (const theme of ["light", "dark"]) {
          const stage = `${size.name}-${language}-${theme}`;
          if (selected.length && !selected.includes(stage)) continue;
          device("shell", "cmd", "statusbar", "collapse");
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
          cdp?.close(); cdp = await openDevTools();
          assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
            headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(language)}})})
            .then(r=>r.status)`), 200);
          await cdp.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)});true`);
          cdp.close(); cdp = null;
          let runner;
          const instrument = new Promise(resolve => {
            runner = execFile(adb, ["-s", serial, "shell", "am", "instrument", "-w", "-e", "class",
              "com.zmide.terma.NativeDownloadsTest#notificationStopAndExitCancellation",
              "-e", "fixtureName", fixture, "-e", "interactive", "true",
              "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner"],
            {windowsHide:true, timeout:150000}, (error, stdout, stderr) => resolve({error, stdout, stderr}));
          });
          try {
            await wait(() => files(root).length === 2, "Two native downloads did not start");
            // Instrumentation starts a fresh target process. Open the real
            // Activity so its production foreground service owns the Exit action.
            device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
            await expand(/^(STOP|Stop|停止)$/);
            assert.ok(controls(language === "zh-CN" ? /^正在保存文件/ : /^Saving file/).length > 0,
              "Running notification must use the app language");
            capture(stage + "-running");
            tap(await waitNode(node => /^(STOP|Stop|停止)$/.test(node.text)));
            await wait(() => files(root).length === 1, "Stop must remove one incomplete document");
            await waitNode(node => /^(File save stopped|文件保存已停止)$/.test(node.text));
            capture(stage + "-stopped");
            await expand(/^(EXIT AND CLOSE CONNECTIONS|Exit and close connections|退出并关闭连接)$/);
            capture(stage + "-exit");
            tap(await waitNode(node => /^(EXIT AND CLOSE CONNECTIONS|Exit and close connections|退出并关闭连接)$/.test(node.text)));
            await wait(() => {
              try { return device("shell", "pidof", "com.zmide.terma") === ""; }
              catch (error) { if (error.status === 1) return true; throw error; }
            }, "Exit must end the embedded runtime");
            assert.deepEqual(files(root), [], "Exit must remove the other incomplete document");
            const report = await instrument;
            assert.ok(!report.error || report.error.code === 1, "Unexpected adb failure");
            assert.doesNotMatch(report.stdout + report.stderr, /FAILURES!!!|AssertionError|TimeoutCancellationException/);
            console.log("PASS Native notification Stop, partial cleanup and actual service Exit " + stage);
          } catch (error) {
            capture(stage + "-failure");
            fs.writeFileSync(`${directory}/${stage}-failure-nodes.json`, JSON.stringify(nodes(), null, 2));
            throw new Error(`${stage}: ${error.message}`, {cause:error});
          } finally {
            // The process should already be gone after Exit; do not leave an
            // interactive instrumentation runner waiting after a failed check.
            if (runner.exitCode === null) {
              device("shell", "am", "force-stop", "com.zmide.terma");
              await instrument;
            }
          }
        }
      }
    }
  } finally {
    device("shell", "cmd", "statusbar", "collapse");
    device("shell", "wm", "size", "reset");
    device("shell", "cmd", "uimode", "night", "no");
    device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp?.close(); cdp = await openDevTools();
    if (originalLanguage !== undefined) await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(originalLanguage)}})}).then(r=>r.status)`);
    if (originalTheme !== undefined) await cdp.evaluate(`(()=>{const theme=${JSON.stringify(originalTheme)};
      if(theme===null)localStorage.removeItem('theme');else localStorage.setItem('theme',theme);return true;})()`);
    cdp.close();
    if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
  }
}

module.exports = {checkDownloadUi};
