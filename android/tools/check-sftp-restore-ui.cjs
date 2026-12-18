"use strict";

// Native-only production dialog matrix. It does not create connections or files.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {device} = require("./check-runtime.cjs");
const serial = process.env.ANDROID_SERIAL || "";
assert.match(serial, /^emulator-\d+$/);
assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use a task-owned output directory");
const fontScale = process.env.TERMA_ANDROID_UI_FONT_SCALE || "2.0";
assert.ok(["1.0", "2.0"].includes(fontScale), "Use normal or doubled system font");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const owner = randomUUID();
const cache = "cache/restore-ui-" + owner;
const font = device("shell", "settings", "get", "system", "font_scale");
const appLocales = Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33;
const override = device("shell", "wm", "size").match(/Override size:\s*(\d+x\d+)/)?.[1];
const density = device("shell", "wm", "density").match(/Override density:\s*(\d+)/)?.[1];
const night = device("shell", "cmd", "uimode", "night").match(/Night mode: (yes|no|auto)/)?.[1];
const locale = appLocales ? device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0")
  .match(/\[(.*?)\]/)?.[1] || "" : "";
const selected = (process.env.TERMA_ANDROID_UI_CASES || "").split(",").filter(Boolean);
const schedulePolicy = process.argv.includes("--schedule-policy");
const newCopies = process.argv.includes("--new-copies");
const deletions = process.argv.includes("--deletions");
const restores = process.argv.includes("--restores");
assert.ok([schedulePolicy, newCopies, deletions, restores].filter(Boolean).length <= 1, "Choose one dialog test scope");
const scope = schedulePolicy ? "schedule-policy" : deletions ? "deletions" : newCopies ? "new-copies"
  : restores ? "restores" : "all";
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "restore-ui-matrix", serial,
  "font-" + fontScale, scope);
const testClass = "com.zmide.terma.SftpRestoreUiTest";
const testSelection = schedulePolicy ? "com.zmide.terma.SftpScheduleUiTest" : deletions
  ? ["protectedRemoteDeletionRequiresExplicitSelection", "protectedDeviceDeletionRequiresPermissionAndSupportedProvider"]
    .map(name => testClass + "#" + name).join(",") : newCopies
  ? ["newUploadOnlyConfirmsCheckedBranches", "newDownloadRequiresWritePermissionAndExplicitSelection"]
    .map(name => testClass + "#" + name).join(",") : restores
  ? ["uploadDialogKeepsLongListAndLargeFontActionsReachable", "downloadDialogRechecksWritePermissionAndRequiresConfirmation"]
    .map(name => testClass + "#" + name).join(",") : testClass;
assert.match(cache, /^cache\/restore-ui-[a-f0-9-]{36}$/);
for (const entry of selected) assert.match(entry, /^(phone|tablet)-(en-US|zh-CN)-(light|dark)$/);

let runError;
try {
  fs.mkdirSync(directory, {recursive:true});
  for (const size of [{name:"phone", value:"840x1600"}, {name:"tablet", value:"1080x1600"}]) {
    for (const language of appLocales ? ["en-US", "zh-CN"] : ["en-US"]) for (const theme of ["light", "dark"]) {
      const stage = `${size.name}-${language}-${theme}`;
      if (selected.length && !selected.includes(stage)) continue;
      // A 160 dpi tablet buffer exercises the wide dp layout within the screen.
      device("shell", "wm", "size", size.value);
      device("shell", "wm", "density", size.name === "tablet" ? "160" : density || "reset");
      device("shell", "settings", "put", "system", "font_scale", fontScale);
      device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
      if (appLocales) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma",
        "--user", "0", "--locales", language);
      device("shell", "am", "force-stop", "com.zmide.terma");
      let stageError;
      try {
        const report = device("shell", "am", "instrument", "-w", "-e", "class",
          testSelection, "-e", "restoreFixtureId", owner,
          "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
        fs.writeFileSync(path.join(directory, stage + ".txt"), report);
        assert.match(report, schedulePolicy ? /OK \(3 tests\)/ : newCopies || deletions || restores ? /OK \(2 tests\)/ : /OK \(10 tests\)/, report);
        console.log(`PASS native ${schedulePolicy ? "schedule policy" : newCopies ? "new copy selection" : deletions ? "protected deletion dialogs" : restores ? "restore dialogs" : "restore/update/copy dialogs"} ${serial} ${stage}, system font ${fontScale}, explicit authorization and reachable actions`);
      } catch (error) {
        stageError = error;
      } finally {
        try {
          const names = device("shell", "run-as", "com.zmide.terma", "ls", cache)
            .split(/\r?\n/).filter(Boolean).sort();
          for (const name of names) {
            assert.match(name, /^(?:(?:update-|conflict-|new-|delete-)?(?:upload|download)-(?:large-font|selected|scrolled|failure)|schedule-(?:intervals|requires|selected|confirmation|directory-selected|directory-confirmation|restore-selected|restore-confirmation))\.png$/);
            const image = execFileSync(adb,
              ["-s", serial, "exec-out", "run-as", "com.zmide.terma", "cat", `${cache}/${name}`],
              {windowsHide:true, maxBuffer:12 * 1024 * 1024});
            assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `Invalid screenshot: ${name}`);
            fs.writeFileSync(path.join(directory, `${stage}-${name}`), image);
          }
          if (schedulePolicy) {
            assert.deepEqual(names, ["schedule-confirmation.png", "schedule-directory-confirmation.png",
              "schedule-directory-selected.png", "schedule-intervals.png", "schedule-requires.png",
              "schedule-restore-confirmation.png", "schedule-restore-selected.png", "schedule-selected.png"]);
          }
        } catch (error) {
          if (stageError) console.error(`Screenshot export also failed for ${stage}:`, error);
          else stageError = error;
        }
        try {
          device("shell", "run-as", "com.zmide.terma", "rm", "-rf", cache);
        } catch (error) {
          if (stageError) console.error(`Device screenshot cleanup also failed for ${stage}:`, error);
          else stageError = error;
        }
      }
      if (stageError) throw stageError;
    }
  }
} catch (error) {
  runError = error;
} finally {
  const restoreErrors = [];
  const restore = (label, action) => {
    try { action(); }
    catch (error) { restoreErrors.push(new Error(`${label}: ${error.message}`)); }
  };
  restore("screen size", () => device("shell", "wm", "size", override || "reset"));
  restore("screen density", () => device("shell", "wm", "density", density || "reset"));
  restore("font scale", () => font === "null"
    ? device("shell", "settings", "delete", "system", "font_scale")
    : device("shell", "settings", "put", "system", "font_scale", font));
  if (night) restore("night mode", () => device("shell", "cmd", "uimode", "night", night));
  if (appLocales) restore("app locale", () => device("shell", "cmd", "locale", "set-app-locales",
    "com.zmide.terma", "--user", "0", "--locales", locale));
  if (restoreErrors.length) {
    for (const error of restoreErrors) console.error(error);
    if (!runError) runError = restoreErrors[0];
  }
}
if (runError) throw runError;
