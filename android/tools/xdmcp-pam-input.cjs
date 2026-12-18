"use strict";
// Standalone platform UI automation keeps the running app/session alive.
// The helper and synthetic input are never packaged with Terma.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {randomBytes} = require("node:crypto");
const {spawn, execFileSync} = require("node:child_process");
const {device} = require("./check-runtime.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";

async function createPamInput() {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/);
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR);
  const output = fs.mkdtempSync(path.join(process.env.TERMA_ANDROID_CHECK_DIR, "pam-input-"));
  const java = "F:/Android/JDK/ms-17.0.19/bin";
  const sdk = "F:/TermaAndroid/sdk-release";
  const android = sdk + "/platforms/android-35/android.jar";
  const automation = "F:/Android/sdk/platforms/android-34/uiautomator.jar";
  const junitRoot = "F:/TermaAndroid/gradle-home/caches/modules-2/files-2.1/junit/junit/4.13.2";
  const junit = fs.readdirSync(junitRoot).map(name => path.join(junitRoot, name, "junit-4.13.2.jar"))
    .find(file => fs.existsSync(file));
  assert.ok(junit);
  const classes = path.join(output, "classes"), dex = path.join(output, "dex");
  fs.mkdirSync(classes); fs.mkdirSync(dex);
  const run = (executable, args, options = {}) => execFileSync(executable, args, {windowsHide:true,
    stdio:"pipe", maxBuffer:1024 * 1024, ...options});
  run(java + "/javac.exe", ["-source", "8", "-target", "8", "-encoding", "UTF-8",
    "-classpath", [android, automation, junit].join(";"), "-d", classes,
    path.join(__dirname, "fixtures/XdmcpPamInput.java")]);
  // d8.bat is a fixed SDK tool; pass it through the existing Java entry point.
  const d8Jar = sdk + "/build-tools/35.0.1/lib/d8.jar";
  run(java + "/java.exe", ["-cp", d8Jar, "com.android.tools.r8.D8", "--min-api", "26",
    "--lib", android, "--classpath", automation, "--classpath", junit, "--output", dex,
    path.join(classes, "com/zmide/terma/check/XdmcpPamInput.class")]);
  const archive = path.join(output, "input.jar");
  run(java + "/jar.exe", ["cf", archive, "-C", dex, "classes.dex"]);
  const directory = "/data/local/tmp/terma-pam-" + randomBytes(12).toString("hex");
  device("shell", "mkdir", "-m", "700", directory);
  device("push", archive, directory + "/input.jar");
  let closed = false;
  return {
    async type(text, x, y) {
      assert.ok(!closed && /^[a-z0-9]{1,64}$/.test(text));
      const receipt = randomBytes(16).toString("hex");
      const payload = Buffer.from(JSON.stringify({text,x,y,receipt}));
      try {
        run(adb, ["-s", process.env.ANDROID_SERIAL, "shell", "sh", "-c",
          `"umask 077; cat > ${directory}/input.json"`],
        {input:payload});
      } finally {payload.fill(0);}
      const result = await new Promise((resolve, reject) => {
        const child = spawn(adb, ["-s", process.env.ANDROID_SERIAL, "shell", "uiautomator", "runtest",
          "/system/framework/android.test.base.jar", "/system/framework/android.test.mock.jar",
          directory + "/input.jar", "-c", "com.zmide.terma.check.XdmcpPamInput",
          "-e", "directory", directory], {windowsHide:true});
        let report = "", expired = false;
        const timer = setTimeout(() => {expired = true;child.kill();}, 30_000);
        child.stdout.on("data", bytes => {report = (report + bytes).slice(-16384);});
        child.stderr.on("data", bytes => {report = (report + bytes).slice(-16384);});
        child.once("error", () => {clearTimeout(timer);reject(Error("Standalone native input could not start"));});
        child.once("exit", code => {
          clearTimeout(timer);
          for (const match of report.matchAll(/pam_geometry=([^\r\n]{1,120})/g))
            console.log("PAM_INPUT_VIEW " + match[1]);
          resolve(!expired && code === 0 && /OK \(1 test\)/.test(report) &&
            !/FAILURES|aborted|shortMsg=|Exception|Error/.test(report) && !report.includes(text));
        });
      });
      assert.equal(result, true, "Standalone native input failed");
      const acknowledged = JSON.parse(device("shell", "cat", directory + "/receipt.json"));
      device("shell", "rm", directory + "/receipt.json");
      assert.equal(acknowledged.receipt, receipt, "Native input did not execute this request");
      assert.equal(acknowledged.count, text.length);
    },
    close() {
      if (closed) return;
      closed = true;
      assert.match(directory, /^\/data\/local\/tmp\/terma-pam-[a-f0-9]{24}$/);
      device("shell", "rm", "-rf", directory);
      assert.ok(!device("shell", "ls", "/data/local/tmp").split(/\s+/).includes(path.posix.basename(directory)));
    }
  };
}
module.exports = {createPamInput};
