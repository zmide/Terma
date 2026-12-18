"use strict";

// Extends the existing SAF fixture; it owns no device files outside that tree.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFile, execFileSync} = require("node:child_process");
const execute = require("node:util").promisify(execFile);
const {device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode, revealNode} = require("./check-native.cjs");
const {runWebUiMatrix} = require("./web-ui-driver.cjs");
const directory = process.env.TERMA_ANDROID_CHECK_DIR
  ? require("node:path").join(process.env.TERMA_ANDROID_CHECK_DIR, "export-device-check") : "F:/TermaAndroid/export-device-check";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const find = test => waitNode(node => node.package === "com.zmide.terma" && test.test(node.label));

async function selectFixtureTree(fixture) {
  const legacy = Number(device("shell", "getprop", "ro.build.version.sdk")) < 30;
  const isDownload = node => /^(Download|Downloads|下载)$/.test(node.text) &&
    (node["resource-id"] || "").endsWith(":id/title");
  const isBreadcrumb = node => (node["resource-id"] || "").endsWith(":id/breadcrumb_text");
  const isFixtureFolder = node => node.text === fixture &&
    (node["resource-id"] || "").endsWith(":id/title");
  const folder = async () => {
    const found = nodes().find(isFixtureFolder);
    if (found) tap(found);
    else tap(await waitNode(isFixtureFolder, 40));
  };
  // DocumentsUI remembers the last SAF location. Return from a previously
  // selected fixture subfolder through its breadcrumb before opening this
  // run's unique fixture directory.
  await waitNode(node => isBreadcrumb(node) || isDownload(node) ||
    /^(Show roots|显示根目录)$/.test(node["content-desc"] || ""), 40);
  let visible = nodes();
  if (!visible.some(node => node.text === fixture && isBreadcrumb(node))) {
    if (!visible.some(isFixtureFolder)) {
      const downloadBreadcrumb = visible.find(node => isBreadcrumb(node) &&
        /^(Download|Downloads|下载)$/.test(node.text));
      const pickerTitle = visible.find(node =>
        (node["resource-id"] || "").endsWith(":id/header_title"))?.text || "";
      if (downloadBreadcrumb && /^Files in /.test(pickerTitle)) {
        tap(downloadBreadcrumb);
        await waitNode(isFixtureFolder, 40);
      } else if (visible.some(isDownload)) {
        tap(visible.find(isDownload));
      } else {
        tap(await waitNode(node => /^(Show roots|显示根目录)$/.test(node["content-desc"]), 40));
        if (legacy) {
          let storage = nodes().find(node => /^Android SDK built for/.test(node.text));
          if (!storage) {
            device("shell", "input", "keyevent", "KEYCODE_BACK");
            tap(await waitNode(node => /^(More options|更多选项)$/.test(node["content-desc"])));
            tap(await waitNode(node => /^(Show internal storage|显示内部存储空间)$/.test(node.text)));
            tap(await waitNode(node => /^(Show roots|显示根目录)$/.test(node["content-desc"])));
            storage = await waitNode(node => /^Android SDK built for/.test(node.text));
          }
          tap(storage);
          tap(await waitNode(node => /^(Download|下载)$/.test(node.text)));
        } else {
          tap(await waitNode(node => /^(Downloads|下载)$/.test(node.text)));
        }
      }
      await folder();
    }
  }
  tap(await waitNode(node => /^(USE THIS FOLDER|Use this folder|使用此文件夹|SELECT|选择)$/.test(node.text)));
  // The storage permission confirmation appears asynchronously on Android
  // versions that require it. Poll for either that confirmation or the app
  // returning directly on picker implementations that grant access at once.
  for (let attempt = 0; attempt < 40; attempt++) {
    const visible = nodes();
    const allow = visible.find(node => /^(ALLOW|Allow|允许)$/.test(node.text));
    if (allow) {
      tap(allow);
      break;
    }
    if (visible.some(node => node.package === "com.zmide.terma" && node.text === fixture)) break;
    await delay(250);
  }
  await find(new RegExp("^" + fixture + "$"));
}

async function checkExportsUi(cdp, {fixture, root, workspace, api, browser, setClient}) {
  fs.mkdirSync(directory, {recursive:true});
  const preferences = await api("/api/runtime-settings");
  const theme = await cdp.evaluate("localStorage.getItem('theme')");
  const names = [fixture + ".txt", fixture + "-中文.txt"];
  const recursive = process.argv.includes("--recursive-exports");
  const selected = recursive ? [fixture + "-empty", fixture + "-nested", ...names] : names;
  const destination = `${root}/${fixture}-empty`;
  const capture = name => fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb,
    ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
  async function chooseWritable() {
    await browser();
    tap(await find(/^(Choose a writable folder|选择可写文件夹)$/));
    await selectFixtureTree(fixture);
    tap(await find(/^(App settings|应用设置)$/));
    tap(await find(/^(Workspace|工作区)$/));
  }
  const chooseFiles = async () => {
    const bounds = node => node.bounds.match(/\d+/g).map(Number);
    const scroll = (list, down) => {
      const [left, top, right, bottom] = bounds(list);
      const x = String(Math.round((left + right) / 2));
      const start = String(down ? bottom - 24 : top + 24);
      const end = String(down ? top + 24 : bottom - 24);
      device("shell", "input", "swipe", x, start, x, end, "350");
    };
    const initialList = nodes().find(node => node.package === "com.zmide.terma" && node.scrollable === "true");
    if (initialList) scroll(initialList, false);
    for (const name of selected) {
      tap(await revealNode(node => node.package === "com.zmide.terma" &&
        ["Select " + name, "选择 " + name].includes(node["content-desc"])));
    }
    await find(new RegExp(`^(Export \\(${selected.length}\\)|导出 \\(${selected.length}\\))$`));
  };
  try {
    await chooseWritable();
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client; setClient(client);
      await browser();
      tap(await find(new RegExp("^" + fixture + "$")));
      tap(await find(new RegExp("^" + fixture + "-empty$")));
      await find(/^(Copy workspace files here|将工作区文件复制到此处)$/);
      capture(context.stage + "-destination");
      tap(await find(/^(Copy workspace files here|将工作区文件复制到此处)$/));
      await chooseFiles();
      const controls = nodes().filter(node => node.package === "com.zmide.terma" && node.clickable === "true");
      for (const control of controls) {
        const [left, top, right, bottom] = control.bounds.match(/\d+/g).map(Number);
        assert.ok(left >= 0 && right <= context.size.width && top >= 0 && bottom <= context.size.height,
          "Clipped export control: " + control.text);
      }
      capture(context.stage + "-selection");
      tap(await find(new RegExp(`^(Export \\(${selected.length}\\)|导出 \\(${selected.length}\\))$`)));
      const total = recursive ? 7 : 2;
      await find(new RegExp(`^(Exported · ${total}/${total}|导出完成 · ${total}/${total})$`));
      for (const name of names) assert.equal(device("shell", "cat", `${destination}/${name}`), "Terma native copy 中文");
      if (recursive) {
        assert.equal(device("shell", "cat", `${destination}/${fixture}-nested/deeper/中文.txt`), "Terma native copy 中文");
        assert.equal(device("shell", "stat", "-c", "%s", `${destination}/${fixture}-nested/zero.txt`), "0");
        assert.equal(device("shell", "ls", "-A", `${destination}/${fixture}-empty`), "");
      }
      capture(context.stage + "-complete");
      await chooseFiles();
      tap(await find(new RegExp(`^(Export \\(${selected.length}\\)|导出 \\(${selected.length}\\))$`)));
      await find(/^(Export not confirmed\.|未能确认导出结果)/);
      for (const name of names) assert.equal(device("shell", "cat", `${destination}/${name}`), "Terma native copy 中文");
      capture(context.stage + "-duplicate");
      for (const name of names) device("shell", "rm", "-f", `${destination}/${name}`);
      if (recursive) {
        assert.match(root, /^\/sdcard\/Download\/Terma-folder-check-[a-f0-9]{8}$/);
        for (const name of [fixture + "-nested", fixture + "-empty"])
          device("shell", "rm", "-rf", `${destination}/${name}`);
      }
      tap(await find(/^(Back to destination|返回目标文件夹)$/));
      await find(/^(Copy workspace files here|将工作区文件复制到此处)$/);
      tap(await find(/^(App settings|应用设置)$/));
      tap(await find(/^(Workspace|工作区)$/));
      console.log("PASS Native workspace export, explicit writable tree, UTF-8 bytes, no replacement and reachable actions " + context.stage);
    });
    setClient(cdp);
    const report = device("shell", "am", "instrument", "-w", "-e", "class",
      "com.zmide.terma.WorkspaceFileExportsTest", "-e", "fixtureName", fixture,
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    assert.match(report, /OK \(4 tests\)/, report);
    console.log("PASS Native export boundaries: zero bytes, changed source, duplicate preservation, partial cleanup and write revocation");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
    cdp.close();
    cdp = await require("./check-runtime.cjs").openDevTools();
    setClient(cdp);
    return cdp;
  } catch (error) {
    console.error("Export verification failed before cleanup:", error);
    try { capture("failure"); }
    catch (diagnosticError) { console.error("Export failure screenshot also failed:", diagnosticError); }
    try { fs.writeFileSync(directory + "/failure-nodes.json", JSON.stringify(nodes(), null, 2)); }
    catch (diagnosticError) { console.error("Export failure hierarchy also failed:", diagnosticError); }
    throw error;
  } finally {
    setClient(cdp);
    await api("/api/runtime-settings", "PUT", {language:preferences.data.language});
    await cdp.evaluate(`(()=>{const value=${JSON.stringify(theme)};
      if(value===null)localStorage.removeItem('theme');else localStorage.setItem('theme',value);return true;})()`);
  }
}

module.exports = {checkExportsUi, selectFixtureTree, checkProcessInterruption};

async function checkProcessInterruption(fixture, options = {}) {
  const test = options.test || "com.zmide.terma.NativeSftpCopiesTest#interruptedManualCopyBlocksScheduledWritesUntilOriginalScopeIsReviewed";
  const runner = "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner";
  const args = phase => ["shell", "am", "instrument", "-w", "-e", "class", test,
    "-e", "fixtureName", fixture, "-e", "processKillPhase", phase, ...(options.arguments || []), runner];
  const preparing = require("node:child_process").spawn(adb, ["-s", serial, ...args("prepare")],
    {windowsHide:true, stdio:["ignore", "pipe", "pipe"]});
  let output = "", done = false, verifying = false;
  for (const stream of [preparing.stdout, preparing.stderr])
    stream.on("data", data => {output = (output + data).slice(-65536);});
  const exited = new Promise((resolve, reject) => {
    preparing.once("error", reject);
    preparing.once("close", () => {done = true; resolve();});
  });
  const marker = `no_backup/${fixture}-kill.ready`;
  try {
    let ready, released = false;
    const deadline = Date.now() + (options.prepareTimeout || 60000);
    while (Date.now() < deadline && !ready && !done) {
      if (device("shell", "run-as", "com.zmide.terma", "ls", "no_backup").split(/\r?\n/)
        .includes(`${fixture}-kill.ready`)) {
        const current = JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", marker));
        if (current.phase === "baseline" && !released && options.afterBaseline) {
          await options.afterBaseline(current);
          released = true;
        } else if ((!options.ready || options.ready(current)) && current.phase !== "baseline") ready = current;
      }
      if (!ready) await delay(250);
    }
    assert.ok(ready, "Copy did not reach the persisted partial write: " + output);
    assert.ok(Number.isSafeInteger(ready.pid) && ready.pid > 0);
    assert.match(ready.operation, /^[a-f0-9-]{36}$/);
    assert.ok(device("shell", "pidof", "com.zmide.terma").split(/\s+/).includes(String(ready.pid)));
    await options.beforeKill?.(ready);
    device("shell", "am", "force-stop", "com.zmide.terma");
    await Promise.race([exited, delay(10000).then(() => {throw Error("Killed instrumentation did not exit");})]);
    assert.doesNotMatch(output, /OK \(/, "Preparation must end by process termination");
    const persisted = JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", marker));
    assert.equal(persisted.operation, ready.operation);
    await options.beforeVerify?.(persisted);
    // Keep the host's SSH/SFTP peer responsive while Android verifies recovery.
    verifying = true;
    const verified = await execute(adb, ["-s", serial, ...args("verify")],
      {encoding:"utf8", windowsHide:true, timeout:180000, maxBuffer:4 * 1024 * 1024});
    verifying = false;
    const report = verified.stdout + verified.stderr;
    assert.match(report, /OK \(1 test\)/, report);
    await options.afterVerify?.(persisted);
    if (options.success) console.log(options.success + " on " + serial);
    else console.log("PASS SFTP process interruption: partial SAF bytes survive force-stop; restarted scheduler is paused; manual/scheduled writes remain blocked until exact review on " + serial);
  } finally {
    if (!done || verifying) {
      device("shell", "am", "force-stop", "com.zmide.terma");
      await Promise.race([exited, delay(10000)]);
      if (!done) preparing.kill();
    }
  }
}

async function nativeOnly() {
  const scopes = [["--sync"], ["--sftp-copies"], ["--sftp-uploads"], ["--sftp-conflicts"],
    ["--sftp-content"], ["--sftp-updates"], ["--sftp-remote-updates"], ["--sftp-baseline"],
    ["--sftp-schedules"], ["--sftp-recovery"], ["--sftp-process-kill"], ["--sftp-deletions"],
    ["--sftp-directory-deletions"], ["--sftp-directory-process-kill"], ["--sftp-update-process-kill"],
    ["--sftp-restore-process-kill"],
    ["--downloads", "--download-ui"]];
  const supported = new Set(["--native-only", "--recursive-exports", ...scopes.flat()]);
  for (const argument of process.argv.slice(2))
    assert.ok(supported.has(argument), "Unknown verification option: " + argument);
  assert.ok(scopes.filter(scope => scope.some(option => process.argv.includes(option))).length <= 1,
    "Choose one verification scope");
  assert.match(serial, /^emulator-\d+$/);
  const fixture = "Terma-folder-check-" + require("node:crypto").randomUUID().slice(0, 8);
  const root = "/sdcard/Download/" + fixture;
  fs.mkdirSync(directory, {recursive:true});
  device("shell", "mkdir", "-p", root);
  try {
    if (process.argv.includes("--sftp-uploads") && Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33)
      device("shell", "pm", "grant", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS");
    device("shell", "input", "keyevent", "KEYCODE_WAKEUP");
    device("shell", "wm", "dismiss-keyguard");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    tap(await find(/^(App settings|应用设置)$/));
    tap(await find(/^(Device files|本机文件)$/));
    tap(await find(/^(Choose a writable folder|选择可写文件夹)$/));
    await selectFixtureTree(fixture);
    fs.writeFileSync(`${directory}/native-${serial}-authorized.png`, execFileSync(adb,
      ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
    const sync = process.argv.includes("--sync");
    const copies = process.argv.includes("--sftp-copies");
    const uploads = process.argv.includes("--sftp-uploads");
    const conflicts = process.argv.includes("--sftp-conflicts");
    const contents = process.argv.includes("--sftp-content");
    const updates = process.argv.includes("--sftp-updates");
    const remoteUpdates = process.argv.includes("--sftp-remote-updates");
    const baselines = process.argv.includes("--sftp-baseline");
    const schedules = process.argv.includes("--sftp-schedules");
    const recovery = process.argv.includes("--sftp-recovery");
    const directoryDeletions = process.argv.includes("--sftp-directory-deletions");
    const deletions = directoryDeletions || process.argv.includes("--sftp-deletions");
    if ((sync || copies || uploads || conflicts || contents || updates || remoteUpdates || baselines || schedules || deletions) && !process.argv.includes("--native-only") && Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33)
      await require("./check-sftp-sync-ui.cjs").checkSyncUi({fixture, copies, uploads, conflicts, contents:contents || baselines || deletions,
        updates, remoteUpdates, baselines:baselines || deletions, schedules, deletions, directoryDeletions});
    const downloads = process.argv.includes("--downloads") || process.argv.includes("--download-ui");
    if (downloads && Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33)
      device("shell", "pm", "grant", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS");
    if (process.argv.includes("--download-ui")) {
      await require("./check-download-ui.cjs").checkDownloadUi({fixture, root});
      return;
    }
    if (process.argv.includes("--sftp-process-kill")) {
      await checkProcessInterruption(fixture);
      return;
    }
    if (["--sftp-directory-process-kill", "--sftp-update-process-kill", "--sftp-restore-process-kill"]
      .some(option => process.argv.includes(option))) {
      await require("./check-sftp-interruption.cjs").checkSftpInterruption(fixture, checkProcessInterruption,
        process.argv.includes("--sftp-restore-process-kill") ? "restore"
          : process.argv.includes("--sftp-update-process-kill") ? "update" : "directory");
      return;
    }
    const report = device("shell", "am", "instrument", "-w", "-e", "class",
      recovery ? [
        "NativeSftpRecoveryScopeTest",
        "NativeSftpSchedulesTest",
        "NativeSftpCopiesTest#interruptedManualCopyBlocksScheduledWritesUntilOriginalScopeIsReviewed"
      ].map(name => "com.zmide.terma." + name).join(",") : deletions ? [
        "NativeSftpDeletionsTest",
        "NativeSftpDirectoryPreservationTest",
        "NativeSftpUploadsTest#protectedDeletionKeepsARecoverableBackupInEitherDirection",
        "NativeSftpUploadsTest#protectedDeletionRejectsChangedScopeBaselineSourceAndMissingSide",
        "NativeSftpUploadsTest#protectedDeletionLostAcknowledgmentOrCancellationKeepsBackup",
        "NativeSftpUploadsTest#protectedDeletionOnlyRenamesSelectedNestedOrEmptyFiles"
      ].map(name => "com.zmide.terma." + name).join(",") : schedules ? [
        "com.zmide.terma.NativeSftpSchedulesTest",
        "com.zmide.terma.NativeSftpScheduledRestoresTest",
        "com.zmide.terma.NativeSftpCopiesTest#scheduledDownloadCopiesOnlyNewBranchesAndKeepsConflictsAcrossRuns",
        "com.zmide.terma.NativeSftpCopiesTest#scheduledDownloadRejectsChangedAccountAndStaleDirectoryBeforeWriting",
        "com.zmide.terma.NativeSftpCopiesTest#scheduledDownloadKeepsTrackedMissingFilesAndPausesOnDamagedBaseline",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledUploadCopiesOnlyNewBranchesAcrossRuns",
        "com.zmide.terma.NativeSftpUploadsTest#bidirectionalScheduleAddsBothSidesAcrossRunsWithoutReplacingConflicts",
        "com.zmide.terma.NativeSftpUploadsTest#bidirectionalScheduleKeepsTrackedMissingItemsOnBothSides",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledDeletionsPreserveBothBackupsAtCombinedLimitAcrossRuns",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledDeletionsRejectCombinedExcessBeforeAnyWritesAndPause",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledUploadRejectsCheckpointChangesBeforeWriting",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledUpdatesReplaceOnlyOneSidedChangesAndKeepHistoryAcrossRuns",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledUpdatesRequireSavedBaselineAndKeepOldAddOnlyPolicy",
        "com.zmide.terma.NativeSftpUploadsTest#scheduledUpdateRenameFailurePausesWithoutAdvancingBaseline",
        "com.zmide.terma.NativeSftpUploadsTest#failedBidirectionalDownloadNeverStartsUploadOrKeepsScheduleEnabled",
        "com.zmide.terma.NativeSftpUploadsTest#bidirectionalCancellationOrAccountChangeAfterDownloadStopsFurtherCopies"
      ].join(",") :
      remoteUpdates ? [
        "verifiedUpdateUploadsUtf8OrEmptyFileAndPreservesRemoteBackup",
        "verifiedUploadRejectsRemoteOrLocalChangesSincePreview",
        "verifiedUploadRefusesAlteredStageAndPreservesOriginal",
        "verifiedUploadRenameRaceOrLostAcknowledgmentKeepsRecoverableFiles",
        "verifiedUploadCancellationAfterBackupKeepsBothVersionsAndDoesNotInstall"
      ].map(name => "com.zmide.terma.NativeSftpUploadsTest#" + name).join(",") :
      updates ? [
        "updateExistingFileKeepsVerifiedOriginalAndInstallsUtf8OrEmptyContents",
        "updateRejectsSameMetadataEditAfterPreviewWithoutRenamingOriginal",
        "updateRejectsChangedStagedBytesAndCleansOnlyItsNewDocument",
        "updateRejectsLocalConcurrentEditAtFinalDownloadAndKeepsRecoveryStage",
        "updateInterruptedAfterBackupPreservesBothVersionsAndDestinationRace",
        "updateSelectionRequiresDirectionVerifiedHashesAndRegularFilePair"
      ].map(name => "com.zmide.terma.NativeSftpContentTest#" + name).join(",") :
      baselines ? [
        "NativeSftpRestoreTest",
        "NativeSftpCopiesTest#explicitRestoreDownloadsMissingFileAndRejectsStaleSourceAccountOrDestination",
        "NativeSftpUploadsTest#explicitRestoreUploadsMissingFileAndRejectsStaleSourceAccountOrDestination",
        "NativeSftpCopiesTest#restoreDownloadsWholeTrackedTreeAndRejectsChangedMembershipOrBaseline",
        "NativeSftpUploadsTest#restoreUploadsWholeTrackedTreeAndRejectsChangedMembershipOrBaseline",
        "NativeSftpContentTest", "NativeSftpBaselineTest"
      ].map(name => "com.zmide.terma." + name).join(",") :
      contents ? "com.zmide.terma.NativeSftpContentTest" : conflicts ? [
        "NativeSftpCopiesTest#conflictDownloadPreservesFilesAndCopiesCompleteTypeCollisionBranch",
        "NativeSftpCopiesTest#conflictDownloadRejectsStaleMembershipBeforeCreatingDirectory",
        "NativeSftpCopiesTest#conflictDownloadCancellationKeepsOriginalAndReportsPartialDirectory",
        "NativeSftpCopiesTest#conflictDirectoryRaceKeepsPreexistingDirectory",
        "NativeSftpCopiesTest#conflictSelectionIncludesUnchangedChildrenAndRespectsDirectionAndLimits",
        "NativeSftpUploadsTest#conflictUploadKeepsOriginalAndCopiesWholeLocalBranch",
        "NativeSftpUploadsTest#conflictUploadRejectsChangedSourceAndExclusiveDirectoryRace",
        "NativeSftpUploadsTest#conflictUploadCancellationKeepsOriginalAndCleansTask"
      ].map(name => "com.zmide.terma." + name).join(",") :
      uploads ? "com.zmide.terma.NativeSftpUploadsTest" : copies ? "com.zmide.terma.NativeSftpCopiesTest" : sync ? "com.zmide.terma.NativeSftpSyncTest,com.zmide.terma.NativeSftpSyncCompareTest,com.zmide.terma.SftpSyncUiTest"
        : "com.zmide.terma." + (downloads ? "NativeDownloadsTest" : "WorkspaceFileExportsTest"), "-e", "fixtureName", fixture,
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    assert.match(report, recovery ? /OK \(32 tests\)/ : deletions ? /OK \(21 tests\)/ : remoteUpdates ? /OK \(5 tests\)/ : updates ? /OK \(6 tests\)/ : schedules ? /OK \(40 tests\)/ : baselines ? /OK \(34 tests\)/ : contents ? /OK \(16 tests\)/ : conflicts ? /OK \(8 tests\)/ : uploads ? /OK \(37 tests\)/ : copies ? /OK \(33 tests\)/ : sync ? /OK \(13 tests\)/ : downloads ? /OK \(3 tests\)/ : /OK \(4 tests\)/, report);
    if (recovery) {
      console.log("PASS SFTP recovery: reopened/corrupted/linked storage, exact/stale review and interrupted manual-copy barrier before scheduled writes on " + serial);
      return;
    }
    if (deletions) {
      console.log("PASS protected deletion: files and whole directories in both directions, inclusive subtree/hash verification, explicit branch selection, old scheduled-grant rejection, races/cancellation/lost acknowledgment and retained backups on " + serial);
      return;
    }
    if (remoteUpdates) console.log("PASS SFTP verified updates: original backup, UTF-8/empty bytes, stale content, altered upload, rename races/lost acknowledgment and owned task cleanup on " + serial);
    if (updates) console.log("PASS SAF verified updates: original backup, UTF-8/empty bytes, preview/concurrent edits, altered download, strict selection and owned task cleanup on " + serial);
    if (!updates && !remoteUpdates) console.log(schedules ? "PASS SFTP schedules: persistence, credential exclusion, allowlisted intervals, overlap rejection, single claims, pause/delete races, crash recovery, combined deletion limits and real scheduled upload/download across runs on " + serial :
      baselines ? "PASS SAF/SFTP baseline: verified persistence, corruption, scope identity, stale saves, bounded state, three-way changes and original preservation on " + serial :
      contents ? "PASS SAF/SFTP content comparison: equal metadata with different bytes, equal content across timestamps, zero bytes, bounds, source/permission/response protection, cancellation and owned task cleanup on " + serial :
      conflicts ? "PASS SAF/SFTP conflict copies: both directions, whole branches, original preservation, stale sources, exclusive races, cancellation and task cleanup on " + serial :
      uploads ? "PASS SFTP uploads: recursive/empty items, UTF-8/zero bytes, source/job boundaries, conflict/race preservation, cancellation, owned task cleanup and read revocation on " + serial
      : copies ? "PASS SFTP copies: recursive/empty directories, UTF-8/zero bytes, changing membership, source/job boundaries, destination race, cancellation, staging cleanup and write revocation on " + serial
      : sync ? "PASS SAF/SFTP comparison: real tree, pagination, exclusions, path/link/permission boundaries and cancellation on " + serial : downloads
      ? "PASS Native downloads on " + serial + ": authenticated HTTP, staged file bytes, incomplete/source/redirect protection, notification Stop and all-task cancellation"
      : "PASS Native export instrumented contracts on " + serial + ": recursive/empty directories, bounded scan, UTF-8, zero bytes, duplicate/source/path protection, cancel cleanup and write revocation");
  } catch (error) {
    console.error("Native verification failed before cleanup:", error);
    try {
      fs.writeFileSync(`${directory}/native-${serial}-failure-nodes.json`, JSON.stringify(nodes(), null, 2));
    } catch (diagnosticError) { console.error("Native failure hierarchy also failed:", diagnosticError); }
    try {
      fs.writeFileSync(`${directory}/native-${serial}-failure.png`, execFileSync(adb,
        ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
    } catch (diagnosticError) { console.error("Native failure screenshot also failed:", diagnosticError); }
    throw error;
  } finally {
    if (/mCurrentFocus=.*com\.google\.android\.documentsui/.test(device("shell", "dumpsys", "window")))
      device("shell", "input", "keyevent", "KEYCODE_BACK");
    try {
      const cleanup = device("shell", "am", "instrument", "-w", "-e", "class",
        "com.zmide.terma.NativeFoldersTest", "-e", "fixtureName", fixture, "-e", "cleanupOnly", "true",
        "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
      assert.match(cleanup, /OK \(1 test\)/, cleanup);
    } finally {
      device("shell", "rm", "-rf", root);
      device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
      device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
    }
  }
}

if (require.main === module) nativeOnly().catch(error => {console.error(error);process.exitCode = 1;});
