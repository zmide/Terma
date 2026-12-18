"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFileSync} = require("node:child_process");
const {openDevTools, openRuntimeApi, device, delay, createRuntimeFixture} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const {runWebUiMatrix} = require("./web-ui-driver.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const directory = process.env.TERMA_ANDROID_CHECK_DIR
  ? require("node:path").join(process.env.TERMA_ANDROID_CHECK_DIR, "sftp-sync-check") : "F:/TermaAndroid/sftp-sync-check";
const waitForUpdate = async (upload, stage, inspect, count = 1, deleting = false) => {
  assert.ok(Number.isInteger(count) && count > 0 && count <= 1000);
  const completed = deleting
    ? new RegExp(`^(Missing side confirmed; backups retained|已确认缺失，备份已保留) · ${count}/${count}(?:\\s|$)`)
    : new RegExp(`^(${upload ? "Uploaded" : "Copied"} · ${count}/${count}|${upload ? "上传完成" : "复制完成"} · ${count}/${count})(?:\\s|$)`);
  const failed = /^(Copy not confirmed|未能确认复制结果|Stopped|已停止|Missing-side confirmation (?:stopped|failed)|缺失确认(?:已停止|失败)) · /;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const visible = nodes().filter(node => node.package === "com.zmide.terma" && node.text);
    const result = visible.find(node => completed.test(node.text));
    if (result && (!inspect || (await inspect()).complete === true)) return result;
    const error = visible.find(node => failed.test(node.text));
    if (error) throw new Error(`${stage} ended without confirmation: ${error.text}`);
    // File effects can appear before backup verification and task cleanup finish.
    await delay(300);
  }
  const visible = nodes().filter(node => node.package === "com.zmide.terma" && node.text)
    .map(node => node.text).join(" | ");
  throw new Error(`${stage} did not finish within 180 seconds; visible text: ${visible}; diagnostics: ${JSON.stringify(inspect ? await inspect() : {})}`);
};
const find = async test => {
  try { return await waitNode(node => node.package === "com.zmide.terma" && test.test(node.label)); }
  catch (error) {
    const visible = nodes().filter(node => node.package === "com.zmide.terma" && node.text)
      .map(node => node.text).join(" | ");
    throw new Error(`${error.message}; waiting for ${test}; visible text: ${visible}`, {cause:error});
  }
};

async function checkSyncUi({fixture, copies = false, uploads = false, conflicts = false, contents = false,
  updates = false, remoteUpdates = false, baselines = false, schedules = false, deletions = false,
  directoryDeletions = false}) {
  assert.ok(!directoryDeletions || deletions && baselines);
  const scheduleBoth = schedules && process.env.TERMA_ANDROID_SCHEDULE_BOTH === "1";
  const scheduleUpdates = schedules && process.env.TERMA_ANDROID_SCHEDULE_UPDATES === "1";
  const scheduleDirectories = schedules && process.env.TERMA_ANDROID_SCHEDULE_DIRECTORIES === "1";
  const scheduleRestores = schedules && process.env.TERMA_ANDROID_SCHEDULE_RESTORES === "1";
  assert.ok(!scheduleDirectories || scheduleBoth && scheduleUpdates,
    "Directory schedule verification requires the verified bidirectional baseline");
  assert.ok(!scheduleRestores || scheduleBoth && scheduleUpdates && !scheduleDirectories,
    "Restoration verification requires both directions and excludes deletion propagation");
  fs.mkdirSync(directory, {recursive:true});
  // The SAF grant was selected on the native file page. Cold WebView startup
  // now waits until the workspace actually owns the foreground.
  tap(await find(/^(App settings|应用设置)$/));
  tap(await find(/^(Workspace|工作区)$/));
  let cdp = await openDevTools();
  let runtimeApi = await openRuntimeApi(cdp);
  const preferences = (await runtimeApi.api("/api/runtime-settings")).data;
  const storage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
  const peer = await createRuntimeFixture({execute(command, channel) {
    if (!/^terma_directory='[./]';/.test(command) || !command.includes("__TERMA_DIRECTORY_V1__")) return false;
    channel.write("__TERMA_DIRECTORY_V1__\n/\n");
    channel.exit(0); channel.end();
    return true;
  }});
  if (copies) {
    ["/tree", "/tree/empty", "/tree/deep"].forEach(path => peer.directories.add(path));
    peer.files.set("/tree/deep/nested.txt", Buffer.from("Recursive copy\n"));
    peer.files.set("/tree/zero.txt", Buffer.alloc(0));
  }
  const name = "Android comparison " + require("node:crypto").randomUUID();
  let connectionId, trustId;
  const baselineFiles = () => device("shell", "run-as", "com.zmide.terma", "find", "no_backup", "-maxdepth", "2", "-type", "f")
    .split(/\r?\n/).filter(path => /^no_backup\/sftp-baselines\/[a-f0-9]{64}\.json(?:\.bak|\.new)?$/.test(path));
  const initialBaselineFiles = baselines || scheduleUpdates ? new Set(baselineFiles()) : null;
  const scheduleFile = "no_backup/sftp-schedules.json";
  const scheduleFiles = () => device("shell", "run-as", "com.zmide.terma", "find", "no_backup",
    "-maxdepth", "1", "-type", "f", "-name", "sftp-schedules.json*").split(/\r?\n/).filter(Boolean);
  const scheduleTasks = () => {
    if (!scheduleFiles().length) return [];
    const envelope = JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", scheduleFile));
    assert.equal(require("node:crypto").createHash("sha256").update(envelope.payload).digest("hex"), envelope.sha256);
    return JSON.parse(envelope.payload).tasks;
  };
  const api = (route, method = "GET", body, expectedStatuses) =>
    runtimeApi.api(route, method, body, expectedStatuses);
  const capture = name => fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb,
    ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
  const assertNoCompletedProgress = () => assert.ok(!nodes().some(node =>
    node.package === "com.zmide.terma" && /^(Copied|Uploaded|复制完成|上传完成) · \d+\/\d+/.test(node.text)),
    "A previous copy's completion leaked into a new comparison");
  const restoreConfirmation = async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const visible = nodes();
      const bounds = node => node.bounds.match(/\d+/g).map(Number);
      const action = visible.find(node => node.package === "com.zmide.terma" &&
        /^(Confirm restoration|确认恢复)$/.test(node.text) && visible.some(parent => {
          if (parent.clickable !== "true" || parent.enabled !== "true") return false;
          const [left, top, right, bottom] = bounds(parent), [l, t, r, b] = bounds(node);
          return left <= l && top <= t && right >= r && bottom >= b;
        }));
      if (action) return action;
      await delay(300);
    }
    throw new Error("Restore confirmation button is not reachable");
  };
  const assertRestoreDialogActionsVisible = async () => {
    const close = await find(/^(Close|关闭)$/);
    const confirm = await restoreConfirmation();
    const dimensions = device("shell", "wm", "size").match(/(?:Physical|Override) size:\s*(\d+)x(\d+)/g);
    assert.ok(dimensions?.length, "Unable to read emulator display size");
    const [, width, height] = dimensions.at(-1).match(/(\d+)x(\d+)/);
    const bounds = node => node.bounds.match(/\d+/g).map(Number);
    for (const action of [close, confirm]) {
      const [left, top, right, bottom] = bounds(action);
      assert.ok(left >= 0 && top >= 0 && right <= Number(width) && bottom <= Number(height),
        `Restore dialog action is outside the ${width}x${height} viewport: ${action.text} ${action.bounds}`);
      assert.ok(right > left && bottom > top, `Restore dialog action has empty bounds: ${action.text}`);
    }
    const closeBounds = bounds(close), confirmBounds = bounds(confirm);
    assert.ok(closeBounds[3] <= confirmBounds[1] || confirmBounds[3] <= closeBounds[1],
      "Restore dialog actions overlap");
  };
  const resultList = visible => visible.filter(node => node.package === "com.zmide.terma" && node.scrollable === "true")
    .sort((a, b) => {
      const area = node => {const [l,t,r,b] = node.bounds.match(/\d+/g).map(Number); return (r-l)*(b-t);};
      return area(b)-area(a);
    })[0];
  const chooseConnection = async pattern => {
    for (let attempt = 0; attempt < 16; attempt++) {
      const visible = nodes();
      const row = visible.find(node => node.package === "com.zmide.terma" && pattern.test(node.text));
      if (row) { tap(row); return; }
      // The account selector scrolls independently from the comparison results.
      const list = visible.find(node => node.package === "com.zmide.terma" && node.scrollable === "true");
      assert.ok(list, "Saved connection list is not available");
      const [left, top, right, bottom] = list.bounds.match(/\d+/g).map(Number);
      const x = String(Math.round((left + right) / 2));
      device("shell", "input", "swipe", x, String(bottom - 12), x, String(top + 12), "350");
      await delay(200);
    }
    throw new Error("Fixture connection did not scroll into view");
  };
  const scrollResults = () => {
    const list = resultList(nodes());
    if (!list) return;
    const [left, top, right, bottom] = list.bounds.match(/\d+/g).map(Number);
    const x = String(Math.round((left + right) / 2));
    device("shell", "input", "swipe", x, String(bottom - 32), x, String(top + 32), "350");
  };
  const revealAction = async pattern => {
    let down = true, previous = "", stationary = 0, settledAction = "";
    const comparisonDeadline = Date.now() + 300000;
    for (let attempt = 0; attempt < 48; attempt++) {
      const visible = nodes();
      if ((scheduleDirectories || scheduleRestores) && visible.some(node =>
        /^(Comparing…|正在比较…|Checking folders and saving the paused task…|正在复核目录并保存暂停任务…)$/.test(node.text))) {
        assert.ok(Date.now() < comparisonDeadline, "Verified comparison did not finish within five minutes");
        attempt--;
        await delay(500);
        continue;
      }
      const action = visible.find(node => node.package === "com.zmide.terma" && pattern.test(node.text));
      const list = resultList(visible);
      const viewport = visible.find(node => node.package === "com.zmide.terma" && node.class === "android.webkit.WebView") ||
        visible.find(node => node.package === "com.zmide.terma" && node.class === "android.widget.FrameLayout");
      const actionBounds = action?.bounds.match(/\d+/g).map(Number);
      const viewportBounds = viewport?.bounds.match(/\d+/g).map(Number);
      if (actionBounds && viewportBounds &&
          actionBounds[0] >= viewportBounds[0] && actionBounds[1] >= viewportBounds[1] &&
          actionBounds[2] <= viewportBounds[2] && actionBounds[3] <= viewportBounds[3]) {
        // A lazy item can move while its scroll settles or a policy section
        // changes height. Re-read the real target before tapping its center;
        // an old save-button coordinate can otherwise land on Close.
        const position = action.text + action.bounds + (list?.bounds || "");
        if (settledAction === position) return action;
        settledAction = position;
        await delay(300);
        continue;
      }
      settledAction = "";
      if (!list) {
        if (action) return action;
        await delay(300);
        continue;
      }
      const [left, top, right, bottom] = list.bounds.match(/\d+/g).map(Number);
      const position = visible.filter(node => node.package === "com.zmide.terma" && node.text)
        .map(node => node.text + node.bounds).join("\n");
      stationary = position === previous ? stationary + 1 : 0;
      previous = position;
      if (actionBounds) down = actionBounds[3] > bottom;
      else if (stationary >= 2) { down = !down; stationary = 0; }
      const x = String(Math.round((left + right) / 2));
      // Long native policy text can span several viewports. Sweep both ends
      // with overlapping steps so an offscreen success label remains reachable.
      const middle = Math.round((top + bottom) / 2), step = Math.round((bottom - top) / 3);
      device("shell", "input", "swipe", x, String(middle), x, String(middle + (down ? -step : step)), "350");
      await delay(300);
    }
    capture("action-failure");
    fs.writeFileSync(directory + "/action-failure.json", JSON.stringify(nodes(), null, 2));
    throw new Error("Comparison action did not scroll into view: " + pattern);
  };
  let verificationError;
  try {
    if (schedules) assert.deepEqual(scheduleFiles(), [], "Use a clean emulator for schedule verification");
    const created = await api("/api/connections", "POST", {name, group_name:"Android checks", ssh_host:"10.0.2.2",
      ssh_port:peer.sshPort, ssh_user:"tester", auth_type:"password", ssh_password:"android-fixture-password", x11_mode:"off"});
    assert.equal(created.status, 201); connectionId = created.data.id;
    const preflight = await api("/api/ssh/preflight", "POST", {connection_id:connectionId}, [409]);
    assert.equal(preflight.status, 409);
    assert.equal(preflight.data.challenge.fingerprint, peer.fingerprint);
    assert.equal((await api("/api/ssh/host-trust", "POST", {token:preflight.data.challenge.token, mode:"persist"})).status, 200);
    trustId = (await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts
      .find(item => item.host === "10.0.2.2" && item.port === peer.sshPort)?.id;
    assert.ok(trustId);
    device("shell", "touch", `/sdcard/Download/${fixture}/local-only.txt`);
    const localVersion = Buffer.from("Device version 中文\n");
    const remoteVersion = Buffer.from(peer.files.get("/hello.txt"));
    if (conflicts || updates || remoteUpdates) execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
      {input:localVersion, windowsHide:true});
    const unselectedLocal = Buffer.from("Keep device version\n");
    const unselectedRemote = Buffer.from("Keep SFTP version\n");
    if (conflicts || updates || remoteUpdates) {
      peer.files.set("/unselected.txt", unselectedRemote);
      execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/unselected.txt`],
        {input:unselectedLocal, windowsHide:true});
    }
    const leaveOtherFileUnselected = async () => {
      tap(await waitNode(node => node.package === "com.zmide.terma" &&
        /^(Select|选择) unselected.txt$/.test(node["content-desc"]) && node.checked === "true"));
      await find(conflicts ? /^(Files or folders selected: 1 \/ 2|已选择 1 \/ 2 个文件或目录)$/
        : /^(Files selected: 1 \/ 2|已选择 1 \/ 2 个文件)$/);
    };
    const assertUnselectedUnchanged = () => {
      assert.deepEqual(peer.files.get("/unselected.txt"), unselectedRemote);
      assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
        `/sdcard/Download/${fixture}/unselected.txt`], {windowsHide:true}), unselectedLocal);
    };
    if (scheduleUpdates) {
      assert.ok(scheduleBoth, "Automatic update verification requires both directions");
      execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
        {input:remoteVersion, windowsHide:true});
      peer.files.set("/local-only.txt", Buffer.alloc(0));
    }
    const directoryBody = Buffer.from("Preserved scheduled folder 中文\n");
    const scheduleTrees = ["device-missing", "remote-missing"];
    const resetScheduleTrees = () => {
      for (const tree of scheduleTrees) {
        device("shell", "mkdir", "-p", `/sdcard/Download/${fixture}/${tree}/empty`);
        execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/${tree}/body.txt`],
          {input:directoryBody, windowsHide:true});
        peer.directories.add("/" + tree); peer.directories.add("/" + tree + "/empty");
        peer.files.set("/" + tree + "/body.txt", directoryBody);
      }
    };
    if (scheduleDirectories || scheduleRestores) resetScheduleTrees();
    if (scheduleDirectories) {
      // Missing branches affect 6 of 32 tracked entries; both file and directory
      // budgets must pass together before the foreground worker writes anything.
      for (let index = 0; index < 10; index++) {
        const path = `kept-${index}.txt`;
        device("shell", "touch", `/sdcard/Download/${fixture}/${path}`);
        peer.files.set("/" + path, Buffer.alloc(0));
      }
      for (let index = 0; index < 14; index++) {
        const path = `kept-directory-${index}`;
        device("shell", "mkdir", `/sdcard/Download/${fixture}/${path}`);
        peer.directories.add("/" + path);
      }
    }
    if (contents) {
      execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
        {input:remoteVersion, windowsHide:true});
      peer.files.set("/hello.txt", Buffer.from(remoteVersion).fill(88, 0, 1));
    }
    if (uploads) {
      device("shell", "mkdir", "-p", `/sdcard/Download/${fixture}/upload-tree/empty`, `/sdcard/Download/${fixture}/upload-tree/deep`);
      device("shell", "touch", `/sdcard/Download/${fixture}/upload-tree/zero.txt`);
      execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/upload-tree/deep/source.txt`],
        {input:Buffer.from("Native upload 中文\n"), windowsHide:true});
    }
    tap(await find(/^(App settings|应用设置)$/));
    tap(await find(/^(Workspace|工作区)$/));
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client;
      runtimeApi.close();
      runtimeApi = await openRuntimeApi(cdp);
      tap(await find(/^(App settings|应用设置)$/));
      tap(await find(/^(Device files|本机文件)$/));
      tap(await find(new RegExp("^" + fixture + "$")));
      tap(await find(/^(Compare with SFTP|与 SFTP 比较)$/));
      await find(/^(SFTP comparison|SFTP 同步比较)$/);
      const row = name + " · 10.0.2.2:" + peer.sshPort;
      await chooseConnection(new RegExp("^" + row.replace(/[.*+?^${}()|[\]\\]/g,"\\$&") + "$"));
      const controls = nodes();
      for (const node of controls.filter(node => node.package === "com.zmide.terma" && node.clickable === "true")) {
        const [left, top, right, bottom] = node.bounds.match(/\d+/g).map(Number);
        assert.ok(left >= 0 && top >= 0 && right <= context.size.width && bottom <= context.size.height,
          "Clipped comparison control: " + node.text);
      }
      await delay(400);
      if ((schedules && !scheduleBoth) || updates) tap(await revealAction(/^(Download|下载)$/));
      if (remoteUpdates) tap(await revealAction(/^(Upload|上传)$/));
      if (contents || updates || remoteUpdates || scheduleUpdates)
        tap(await revealAction(/^(Verify file contents \(SHA-256\)|校验文件内容（SHA-256）)$/));
      capture(context.stage + "-options");
      tap(await revealAction(/^(Compare folders|比较目录)$/));
      if (schedules) {
        if (scheduleDirectories) {
          // The full verified fixture hashes 14 regular files on each side.
          // Wait for the actual comparison, before the bounded scroll search.
          const deadline = Date.now() + 300000;
          while (nodes().some(node => /^(Comparing…|正在比较…)$/.test(node.text)) && Date.now() < deadline)
            await delay(500);
          assert.ok(!nodes().some(node => /^(Comparing…|正在比较…)$/.test(node.text)),
            "Verified directory comparison did not finish within five minutes");
        }
        if (scheduleUpdates) {
          await revealAction(scheduleDirectories
            ? /^(Device items: 32 · remote items: 32 · pending actions: 0|本机项目：32 · 远端项目：32 · 待处理：0)$/
            : scheduleRestores
              ? /^(Device items: 8 · remote items: 8 · pending actions: 0|本机项目：8 · 远端项目：8 · 待处理：0)$/
            : /^(Device items: 2 · remote items: 2 · pending actions: 0|本机项目：2 · 远端项目：2 · 待处理：0)$/);
          tap(await revealAction(/^(Save verified baseline|保存校验基线)$/));
          await revealAction(/^(Verified baseline loaded\.|已加载校验基线。)/);
          tap(await revealAction(/^(Update verified one-sided changes|更新已校验的单侧变化)$/));
          capture(context.stage + "-schedule-update-policy");
          if (scheduleRestores) {
            tap(await revealAction(/^(Restore unchanged missing files and folders|恢复内容未变的缺失文件和目录)$/));
            capture(context.stage + "-schedule-restore-policy");
          }
          if (scheduleDirectories) {
            tap(await revealAction(/^(Propagate device deletions to SFTP with backups|本机删除同步到 SFTP，并保留备份)$/));
            tap(await revealAction(/^(Propagate SFTP deletions to device with backups|SFTP 删除同步到本机，并保留备份)$/));
            tap(await revealAction(/^(Also preserve whole missing folders in the selected directions|所选方向同时保全完整缺失目录)$/));
            capture(context.stage + "-schedule-directory-policy");
          }
        } else await revealAction(scheduleBoth
          ? /^(Device items: 1 · remote items: 1 · pending actions: 2|本机项目：1 · 远端项目：1 · 待处理：2)$/
          : /^(Device items: 1 · remote items: 1 · pending actions: 1|本机项目：1 · 远端项目：1 · 待处理：1)$/);
        tap(await revealAction(/^(Create a schedule|创建定时任务)$/));
        await revealAction(/^(Save a paused schedule|为当前目录和账号保存每)/);
        capture(context.stage + "-schedule-confirmation");
        tap(await revealAction(/^(Save paused schedule|保存暂停的任务)$/));
        if (scheduleDirectories) {
          const deadline = Date.now() + 300000;
          while (scheduleTasks().length === 0 && Date.now() < deadline) await delay(500);
          assert.equal(scheduleTasks().length, 1, "Verified schedule did not save within five minutes");
        }
        await revealAction(/^(Saved paused\.|已保存并暂停)/);
        assert.equal(scheduleTasks().length, 1);
        assert.equal(scheduleTasks()[0].enabled, false, "Saving must not start a transfer");
        assert.equal(scheduleTasks()[0].mode, scheduleBoth ? "BIDIRECTIONAL" : "DOWNLOAD");
        assert.equal(scheduleTasks()[0].updateExisting, scheduleUpdates);
        assert.equal(scheduleTasks()[0].restoreMissing, scheduleRestores);
        assert.equal(scheduleTasks()[0].deleteDirectories, scheduleDirectories);
        assert.equal(scheduleTasks()[0].deleteRemote, scheduleDirectories);
        assert.equal(scheduleTasks()[0].deleteDevice, scheduleDirectories);
        if (scheduleBoth) {
          const envelope = JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", scheduleFile));
          assert.equal(JSON.parse(envelope.payload).version, scheduleRestores ? 7 : scheduleDirectories ? 6 : scheduleUpdates ? 4 : 3);
        }
        const scheduledRemote = scheduleUpdates ? Buffer.from("Updated remote 中文\n") : remoteVersion;
        const scheduledLocal = scheduleUpdates ? Buffer.from("Updated device 中文\n") : Buffer.alloc(0);
        if (scheduleUpdates) {
          peer.files.set("/hello.txt", scheduledRemote);
          execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/local-only.txt`],
            {input:scheduledLocal, windowsHide:true});
        } else assert.equal(device("shell", "test", "!", "-f", `/sdcard/Download/${fixture}/hello.txt`), "");
        if (scheduleDirectories || scheduleRestores) {
          device("shell", "rm", "-r", `/sdcard/Download/${fixture}/remote-missing`);
          peer.files.delete("/device-missing/body.txt");
          peer.directories.delete("/device-missing/empty"); peer.directories.delete("/device-missing");
        }
        tap(await revealAction(/^(SFTP schedules|SFTP 定时传输)$/));
        await find(/^(Paused|已暂停)$/);
        capture(context.stage + "-schedule-paused");
        const once = process.env.TERMA_ANDROID_SCHEDULE_ONCE === "1";
        const start = async () => {
          tap(await revealAction(once ? /^(Run once|仅执行一次)$/ : /^(Enable and run|启用并执行)$/));
          if (once) {
            await find(/^(Run “|按已保存的复制策略仅执行“)/);
            tap(await revealAction(/^(Run once|仅执行一次)$/));
          }
        };
        await start();
        const background = process.env.TERMA_ANDROID_SCHEDULE_BACKGROUND === "1";
        if (background) device("shell", "input", "keyevent", "KEYCODE_HOME");
        let complete = false;
        const copyDeadline = Date.now() + (scheduleDirectories ? 600000 : 180000);
        while (Date.now() < copyDeadline) {
          const [task] = scheduleTasks();
          assert.ok(task && !["ATTENTION", "INTERRUPTED"].includes(task.result), "Scheduled copy failed");
          if (task.result === "COMPLETE" && task.enabled === !once && !task.runOnce) { complete = true; break; }
          await delay(1000);
        }
        assert.ok(complete, "Foreground service did not execute the scheduled copy");
        if (background) device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
        await revealAction(once ? /^(Last copy completed · paused|上次复制完成 · 已暂停)$/ : /^(Scheduled|等待定时执行)$/);
        const bytes = execFileSync(adb, ["-s", serial, "exec-out", "cat",
          `/sdcard/Download/${fixture}/hello.txt`], {windowsHide:true});
        assert.deepEqual(bytes, scheduledRemote);
        if (scheduleBoth) {
          assert.deepEqual(peer.files.get("/local-only.txt"), scheduledLocal);
          assert.deepEqual(peer.files.get("/hello.txt"), scheduledRemote);
        }
        const localBackups = device("shell", "ls", "-a", `/sdcard/Download/${fixture}`).split(/\r?\n/)
          .filter(name => /^Terma-original-[a-f0-9-]+$/.test(name))
          .filter(name => {
            if (!scheduleDirectories) return true;
            try { device("shell", "test", "-f", `/sdcard/Download/${fixture}/${name}`); return true; }
            catch { return false; }
          });
        const remoteBackups = [...peer.files.keys()].filter(name => /^\/Terma-original-[a-f0-9-]+$/.test(name));
        let localDirectoryBackup, remoteDirectoryBackup;
        if (scheduleRestores) {
          for (const tree of scheduleTrees) {
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
              `/sdcard/Download/${fixture}/${tree}/body.txt`], {windowsHide:true}), directoryBody);
            device("shell", "test", "-d", `/sdcard/Download/${fixture}/${tree}/empty`);
            assert.deepEqual(peer.files.get("/" + tree + "/body.txt"), directoryBody);
            assert.ok(peer.directories.has("/" + tree + "/empty"), "Restored empty folder is missing");
          }
          assert.ok(![...peer.directories].some(path => /^\/Terma-original-/.test(path)),
            "Restoration must create missing targets without renaming existing folders");
        }
        if (scheduleDirectories) {
          localDirectoryBackup = device("shell", "ls", "-a", `/sdcard/Download/${fixture}`).split(/\r?\n/)
            .find(name => /^Terma-original-[a-f0-9-]+$/.test(name) && !localBackups.includes(name));
          remoteDirectoryBackup = [...peer.directories].find(name => /^\/Terma-original-[a-f0-9-]+$/.test(name));
          assert.ok(localDirectoryBackup && remoteDirectoryBackup, "Both whole-folder backups must survive");
          assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
            `/sdcard/Download/${fixture}/${localDirectoryBackup}/body.txt`], {windowsHide:true}), directoryBody);
          device("shell", "test", "-d", `/sdcard/Download/${fixture}/${localDirectoryBackup}/empty`);
          device("shell", "test", "!", "-e", `/sdcard/Download/${fixture}/device-missing`);
          device("shell", "test", "!", "-e", `/sdcard/Download/${fixture}/remote-missing`);
          assert.deepEqual(peer.files.get(remoteDirectoryBackup + "/body.txt"), directoryBody);
          assert.ok(peer.directories.has(remoteDirectoryBackup + "/empty"));
          assert.ok(!peer.directories.has("/device-missing") && !peer.directories.has("/remote-missing"));
        }
        if (scheduleUpdates) {
          assert.equal(localBackups.length, 1);
          assert.equal(remoteBackups.length, 1);
          assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
            `/sdcard/Download/${fixture}/${localBackups[0]}`], {windowsHide:true}), remoteVersion);
          assert.deepEqual(peer.files.get(remoteBackups[0]), Buffer.alloc(0));
        }
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
        capture(context.stage + "-schedule-complete");
        if (!once) {
          tap(await revealAction(/^(Pause|暂停)$/));
          await revealAction(/^(Last copy completed · paused|上次复制完成 · 已暂停)$/);
        } else {
          const completed = scheduleTasks();
          await delay(16000);
          assert.deepEqual(scheduleTasks(), completed, "A one-off run became periodic");
        }
        assert.equal(scheduleTasks()[0].enabled, false);
        tap(await revealAction(/^(Compare and resolve|比较并处理)$/));
        await find(/^(Review “|检查“)/);
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        await revealAction(/^(Device items: \d+ · remote items: \d+ · pending actions: \d+|本机项目：\d+ · 远端项目：\d+ · 待处理：\d+)$/);
        capture(context.stage + "-schedule-review");
        if (scheduleUpdates) {
          const reviewLocal = Buffer.from("Manual local choice 中文\n"), reviewRemote = Buffer.from("Manual remote choice 中文\n");
          execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
            {input:reviewLocal, windowsHide:true});
          peer.files.set("/hello.txt", reviewRemote);
          tap(await revealAction(/^(Compare folders|比较目录)$/));
          tap(await revealAction(/^(Save device versions on SFTP \(1\)|将本机版本另存到 SFTP（1）)$/));
          await revealAction(/^(Save selected copies|另存所选副本)$/);
          capture(context.stage + "-schedule-review-choice");
          tap(await revealAction(/^(Save selected copies|另存所选副本)$/));
          await waitForUpdate(true, context.stage + " scheduled conflict review");
          const conflict = [...peer.directories].find(path => /^\/Terma-conflicts-[a-f0-9-]+$/.test(path));
          assert.ok(conflict, "Review did not preserve its selected conflict version");
          assert.deepEqual(peer.files.get(conflict + "/hello.txt"), reviewLocal);
          assert.deepEqual(peer.files.get("/hello.txt"), reviewRemote);
          assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
            `/sdcard/Download/${fixture}/hello.txt`], {windowsHide:true}), reviewLocal);
          capture(context.stage + "-schedule-review-copy");
          peer.files.delete(conflict + "/hello.txt"); peer.directories.delete(conflict);
          peer.files.set("/hello.txt", scheduledRemote);
          execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
            {input:scheduledRemote, windowsHide:true});
        }
        tap(await find(/^(Up|上一级)$/));
        await revealAction(/^(Last copy completed · paused|上次复制完成 · 已暂停|Paused|已暂停)$/);
        assert.equal(scheduleTasks().length, 1);
        assert.equal(scheduleTasks()[0].enabled, false, "Review must keep its schedule paused");
        assert.equal(scheduleTasks()[0].result, "COMPLETE");
        if (background) {
          // An invalid remote listing exercises the real worker failure path,
          // without removing access to the tree used by later checks.
          peer.files.set("/invalid\\name.txt", Buffer.from("Do not copy"));
          try {
            await start();
            let failed;
            for (let attempt = 0; attempt < 30; attempt++) {
              [failed] = scheduleTasks();
              if (failed.result === "ATTENTION") break;
              await delay(1000);
            }
            assert.equal(failed.result, "ATTENTION");
            assert.equal(failed.enabled, false);
            await revealAction(/^(Paused · check files|已暂停 · 请检查文件)/);
            capture(context.stage + "-schedule-failure");
            await delay(16000);
            assert.deepEqual(scheduleTasks(), [failed], "A failed schedule automatically retried");
          } finally { peer.files.delete("/invalid\\name.txt"); }
        }
        tap(await revealAction(/^(Remove schedule|移除任务)$/));
        await find(/^(Remove “|移除“)/);
        capture(context.stage + "-schedule-remove");
        tap(await revealAction(/^(Close|关闭)$/));
        await revealAction(/^(Last copy completed · paused|上次复制完成 · 已暂停|Paused · check files, account and permissions|已暂停 · 请检查文件、账号及权限)$/);
        tap(await revealAction(/^(Remove schedule|移除任务)$/));
        tap(await revealAction(/^(Remove schedule|移除任务)$/));
        await find(/^(No scheduled tasks|没有定时任务)/);
        assert.deepEqual(scheduleTasks(), []);
        capture(context.stage + "-schedule-empty");
        tap(await find(/^(Up|上一级)$/));
        await find(/^(SFTP comparison|SFTP 同步比较)$/);
        tap(await find(/^(Up|上一级)$/));
        await find(/^(Compare with SFTP|与 SFTP 比较)$/);
        tap(await find(/^(App settings|应用设置)$/));
        tap(await find(/^(Workspace|工作区)$/));
        if (scheduleUpdates) {
          for (const name of localBackups) device("shell", "rm", "-f", `/sdcard/Download/${fixture}/${name}`);
          for (const name of remoteBackups) peer.files.delete(name);
          if (scheduleDirectories) {
            device("shell", "rm", "-r", `/sdcard/Download/${fixture}/${localDirectoryBackup}`);
            peer.files.delete(remoteDirectoryBackup + "/body.txt");
            peer.directories.delete(remoteDirectoryBackup + "/empty"); peer.directories.delete(remoteDirectoryBackup);
            resetScheduleTrees();
          }
          if (scheduleRestores) resetScheduleTrees();
          execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/local-only.txt`],
            {input:Buffer.alloc(0), windowsHide:true});
          execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
            {input:remoteVersion, windowsHide:true});
          peer.files.set("/hello.txt", remoteVersion);
          // Each matrix case must start from a fresh, explicitly saved checkpoint.
          for (const path of baselineFiles().filter(path => !initialBaselineFiles.has(path)))
            device("shell", "run-as", "com.zmide.terma", "rm", "-f", path);
        } else device("shell", "rm", "-f", `/sdcard/Download/${fixture}/hello.txt`);
        if (scheduleBoth) peer.files.delete("/local-only.txt");
        if (scheduleUpdates) peer.files.set("/local-only.txt", Buffer.alloc(0));
        console.log("PASS Native schedule creation, paused save, foreground-service execution, exact bytes, pause, remove confirmation/cancel/empty and Back " + context.stage);
        return;
      }
      const expected = updates ? /^(Device items: 3 · remote items: 2 · pending actions: 2|本机项目：3 · 远端项目：2 · 待处理：2)$/
          : remoteUpdates ? /^(Device items: 3 · remote items: 2 · pending actions: 3|本机项目：3 · 远端项目：2 · 待处理：3)$/
          : conflicts ? /^(Device items: 3 · remote items: 2 · pending actions: 3|本机项目：3 · 远端项目：2 · 待处理：3)$/
          : contents ? /^(Device items: 2 · remote items: 1 · pending actions: 2|本机项目：2 · 远端项目：1 · 待处理：2)$/
          : uploads ? /^(Device items: 6 · remote items: 1 · pending actions: 7|本机项目：6 · 远端项目：1 · 待处理：7)$/
          : copies ? /^(Device items: 1 · remote items: 6 · pending actions: 7|本机项目：1 · 远端项目：6 · 待处理：7)$/
          : /^(Device items: 1 · remote items: 1 · pending actions: 2|本机项目：1 · 远端项目：1 · 待处理：2)$/;
      assert.ok(!nodes().some(node => /^(Could not compare|目录比较失败)/.test(node.text)), "Comparison failed");
      await revealAction(expected);
      assert.ok(!nodes().some(node => /^(Could not compare|目录比较失败)/.test(node.text)), "Comparison failed");
      scrollResults();
      await delay(300);
      if (!updates) await revealAction(/^(Upload · local-only.txt|上传 · local-only.txt)$/);
      await revealAction(conflicts || contents || updates || remoteUpdates
        ? /^(Upload|Download|Needs your choice|上传|下载|需要选择方向) · hello.txt$/
        : /^(Download · hello.txt|下载 · hello.txt)$/);
      const results = nodes();
      if (context.language === "en-US") assert.ok(!results.some(node => /[\u4e00-\u9fff]/.test(node.text)), "Chinese text in English UI");
      capture(context.stage + "-result");
      if (remoteUpdates) {
        tap(await revealAction(/^(Update verified SFTP files \(2\)|更新已校验的 SFTP 文件（2）)$/));
        await revealAction(/^(Replace these SFTP files|将这些 SFTP 文件更新为预览中的本机版本)/);
        capture(context.stage + "-remote-update-confirmation");
        tap(await revealAction(/^(Close|关闭)$/));
        assert.ok(!nodes().some(node => /^(Keep backups and update|保留备份并更新)$/.test(node.text)));
        tap(await revealAction(/^(Update verified SFTP files \(2\)|更新已校验的 SFTP 文件（2）)$/));
        await leaveOtherFileUnselected();
        capture(context.stage + "-remote-update-selected");
        tap(await revealAction(/^(Keep backups and update|保留备份并更新)$/));
        await waitForUpdate(true, "Remote SFTP update", async () => ({
          jobs:(await api("/api/sftp/jobs")).data.filter(job => job.connection_id === connectionId)
            .map(({id,type,status,remote_path,size,transferred}) => ({id,type,status,remote_path,size,transferred})),
          files:[...peer.files].map(([path,content]) => ({path,size:content.length}))
        }));
        const backups = [...peer.files.keys()].filter(name => /^\/Terma-original-[a-f0-9-]+$/.test(name));
        assert.equal(backups.length, 1);
        assert.deepEqual(peer.files.get("/hello.txt"), localVersion);
        assert.deepEqual(peer.files.get(backups[0]), remoteVersion);
        assertUnselectedUnchanged();
        assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
          `/sdcard/Download/${fixture}/hello.txt`], {windowsHide:true}), localVersion);
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
        capture(context.stage + "-remote-update-complete");
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        await revealAction(/^(Device items: 3 · remote items: 2 · pending actions: 2|本机项目：3 · 远端项目：2 · 待处理：2)$/);
        capture(context.stage + "-remote-update-recompare");
        peer.files.delete(backups[0]);
        peer.files.set("/hello.txt", remoteVersion);
      }
      if (updates) {
        tap(await revealAction(/^(Update verified device files \(2\)|更新已校验的本机文件（2）)$/));
        await revealAction(/^(Replace these device files|将这些本机文件更新为预览中的 SFTP 版本)/);
        capture(context.stage + "-update-confirmation");
        tap(await revealAction(/^(Close|关闭)$/));
        assert.ok(!nodes().some(node => /^(Keep backups and update|保留备份并更新)$/.test(node.text)));
        tap(await revealAction(/^(Update verified device files \(2\)|更新已校验的本机文件（2）)$/));
        await leaveOtherFileUnselected();
        capture(context.stage + "-update-selected");
        tap(await revealAction(/^(Keep backups and update|保留备份并更新)$/));
        await waitForUpdate(false, "Device file update");
        const backups = device("shell", "ls", "-a", `/sdcard/Download/${fixture}`).split(/\r?\n/)
          .filter(name => /^Terma-original-[a-f0-9-]+$/.test(name));
        assert.equal(backups.length, 1);
        const bytes = name => execFileSync(adb, ["-s", serial, "exec-out", "cat",
          `/sdcard/Download/${fixture}/${name}`], {windowsHide:true});
        assert.deepEqual(bytes("hello.txt"), remoteVersion);
        assert.deepEqual(bytes(backups[0]), localVersion);
        assert.deepEqual(peer.files.get("/hello.txt"), remoteVersion);
        assertUnselectedUnchanged();
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
        capture(context.stage + "-update-complete");
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        await revealAction(/^(Device items: 3 · remote items: 2 · pending actions: 1|本机项目：3 · 远端项目：2 · 待处理：1)$/);
        capture(context.stage + "-update-recompare");
        device("shell", "rm", "-f", `/sdcard/Download/${fixture}/${backups[0]}`);
        execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
          {input:localVersion, windowsHide:true});
      }
      if (contents) {
        const verified = await revealAction(/^(Content checked: 1 · unchecked: 0|已校验内容：1 · 未校验：0)$/);
        assert.ok(verified);
        await revealAction(/^(File contents differ\.|文件内容不同。)$/);
        capture(context.stage + "-content-difference");
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
        const unchanged = execFileSync(adb, ["-s", serial, "exec-out", "cat",
          `/sdcard/Download/${fixture}/hello.txt`], {windowsHide:true});
        assert.deepEqual(unchanged, remoteVersion);
        peer.files.set("/hello.txt", remoteVersion);
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        await revealAction(/^(Content checked: 1 · unchecked: 0|已校验内容：1 · 未校验：0)$/);
        await revealAction(/^(Device items: 2 · remote items: 1 · pending actions: 1|本机项目：2 · 远端项目：1 · 待处理：1)$/);
        capture(context.stage + "-content-equal");
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
        if (baselines) {
          peer.files.set("/local-only.txt", Buffer.alloc(0));
          const treeRoot = "/restore-tree";
          const treeBytes = Buffer.from("Restore complete folder 中文\n");
          const deviceTree = `/sdcard/Download/${fixture}${treeRoot}`;
          peer.directories.add(treeRoot);
          peer.directories.add(treeRoot + "/empty");
          peer.files.set(treeRoot + "/child.txt", treeBytes);
          device("shell", "mkdir", "-p", deviceTree + "/empty");
          execFileSync(adb, ["-s", serial, "shell", "tee", deviceTree + "/child.txt"],
            {input:treeBytes, windowsHide:true});
          tap(await revealAction(/^(Compare folders|比较目录)$/));
          tap(await revealAction(/^(Save verified baseline|保存校验基线)$/));
          await revealAction(/^(Verified baseline loaded\.|已加载校验基线。)/);
          capture(context.stage + "-baseline-saved");
          if (!directoryDeletions) {
            tap(await find(/^(Up|上一级)$/));
            tap(await find(/^(Compare with SFTP|与 SFTP 比较)$/));
            await chooseConnection(new RegExp("^" + row.replace(/[.*+?^${}()|[\]\\]/g,"\\$&") + "$"));
            tap(await revealAction(/^(Verify file contents \(SHA-256\)|校验文件内容（SHA-256）)$/));
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            await revealAction(/^(Verified baseline loaded\.|已加载校验基线。)/);
            peer.files.set("/hello.txt", Buffer.concat([remoteVersion, Buffer.from("remote")]));
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            await revealAction(/^(Only SFTP changed since the verified baseline\.|与校验基线相比，仅 SFTP 发生变化。)$/);
            capture(context.stage + "-baseline-remote");
            execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
              {input:Buffer.concat([remoteVersion, Buffer.from("device")]), windowsHide:true});
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            await revealAction(/^(Both sides changed since the verified baseline\.|与校验基线相比，两侧均有变化。)/);
            capture(context.stage + "-baseline-conflict");
            execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
              {input:remoteVersion, windowsHide:true});
            peer.files.delete("/hello.txt");
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(/^(Restore missing SFTP items \(1\)|恢复 SFTP 缺失项目（1）)$/));
            await revealAction(/^(Copy the current device versions to these missing SFTP paths\?|将当前本机版本复制到以下 SFTP 缺失路径？)$/);
            await assertRestoreDialogActionsVisible();
            capture(context.stage + "-restore-upload-confirmation");
            tap(await find(/^(Close|关闭)$/));
            assert.equal(peer.files.has("/hello.txt"), false, "Cancel must not restore a missing remote file");
            tap(await revealAction(/^(Restore missing SFTP items \(1\)|恢复 SFTP 缺失项目（1）)$/));
            await assertRestoreDialogActionsVisible();
            tap(await restoreConfirmation());
            await waitForUpdate(true, context.stage + " restore upload", async () => ({
              complete:peer.files.get("/hello.txt")?.equals(remoteVersion) === true
            }));
            assert.deepEqual(peer.files.get("/hello.txt"), remoteVersion);
            device("shell", "rm", `/sdcard/Download/${fixture}/hello.txt`);
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(/^(Restore missing device items \(1\)|恢复本机缺失项目（1）)$/));
            await revealAction(/^(Copy the current SFTP versions to these missing device paths\?|将当前 SFTP 版本复制到以下本机缺失路径？)$/);
            await assertRestoreDialogActionsVisible();
            capture(context.stage + "-restore-download-confirmation");
            tap(await find(/^(Close|关闭)$/));
            assert.equal(device("shell", "test", "!", "-e", `/sdcard/Download/${fixture}/hello.txt`).trim(), "");
            tap(await revealAction(/^(Restore missing device items \(1\)|恢复本机缺失项目（1）)$/));
            await assertRestoreDialogActionsVisible();
            tap(await restoreConfirmation());
            await waitForUpdate(false, context.stage + " restore download", async () => {
              const present = device("shell", "ls", `/sdcard/Download/${fixture}`).split(/\r?\n/).includes("hello.txt");
              return {complete:present && execFileSync(adb, ["-s", serial, "exec-out", "cat",
                `/sdcard/Download/${fixture}/hello.txt`], {windowsHide:true}).equals(remoteVersion)};
            });
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
              `/sdcard/Download/${fixture}/hello.txt`], {windowsHide:true}), remoteVersion);
            capture(context.stage + "-restore-complete");
            peer.files.delete(treeRoot + "/child.txt");
            peer.directories.delete(treeRoot + "/empty");
            peer.directories.delete(treeRoot);
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(/^(Restore missing SFTP items \(1\)|恢复 SFTP 缺失项目（1）)$/));
            await find(/^(Files or folders selected: 1 \/ 1|已选择 1 \/ 1 个文件或目录)$/);
            await assertRestoreDialogActionsVisible();
            capture(context.stage + "-restore-tree-upload-confirmation");
            tap(await find(/^(Close|关闭)$/));
            assert.equal(peer.directories.has(treeRoot), false, "Cancel must not restore a directory");
            const ownedBaselines = baselineFiles().filter(path => !initialBaselineFiles.has(path));
            assert.equal(ownedBaselines.length, 1, "Expected one fixture-owned baseline");
            const savedBaseline = execFileSync(adb, ["-s", serial, "exec-out", "run-as", "com.zmide.terma",
              "cat", ownedBaselines[0]], {windowsHide:true});
            try {
              device("shell", "run-as", "com.zmide.terma", "rm", ownedBaselines[0]);
              tap(await revealAction(/^(Restore missing SFTP items \(1\)|恢复 SFTP 缺失项目（1）)$/));
              tap(await restoreConfirmation());
              await revealAction(/^(Could not compare these folders\.|目录比较失败)/);
              assertNoCompletedProgress();
              assert.equal(peer.directories.has(treeRoot), false, "An invalidated baseline must not create a directory");
              assert.equal(peer.files.has(treeRoot + "/child.txt"), false);
              capture(context.stage + "-restore-baseline-rejected");
            } finally {
              execFileSync(adb, ["-s", serial, "shell", "run-as", "com.zmide.terma", "tee", ownedBaselines[0]],
                {input:savedBaseline, windowsHide:true});
              device("shell", "run-as", "com.zmide.terma", "chmod", "600", ownedBaselines[0]);
            }
            tap(await revealAction(/^(Restore missing SFTP items \(1\)|恢复 SFTP 缺失项目（1）)$/));
            tap(await restoreConfirmation());
            await waitForUpdate(true, context.stage + " restore tree upload", async () => ({
              complete:peer.files.get(treeRoot + "/child.txt")?.equals(treeBytes) === true &&
                peer.directories.has(treeRoot + "/empty")
            }), 3);
            await revealAction(/^(Uploaded|上传完成) · 3\/3(?:\s|$)/);
            assert.deepEqual(peer.files.get(treeRoot + "/child.txt"), treeBytes);
            assert.ok(peer.directories.has(treeRoot + "/empty"));
            device("shell", "rm", "-r", deviceTree);
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            const restoreDeviceAction = await revealAction(/^(Restore missing device items \(1\)|恢复本机缺失项目（1）)$/);
            assertNoCompletedProgress();
            tap(restoreDeviceAction);
            await find(/^(Files or folders selected: 1 \/ 1|已选择 1 \/ 1 个文件或目录)$/);
            await assertRestoreDialogActionsVisible();
            capture(context.stage + "-restore-tree-download-confirmation");
            tap(await restoreConfirmation());
            await waitForUpdate(false, context.stage + " restore tree download", async () => ({
              complete:device("shell", "ls", `/sdcard/Download/${fixture}`).split(/\r?\n/).includes("restore-tree") &&
                device("shell", "ls", deviceTree).split(/\r?\n/).includes("child.txt")
            }), 3);
            await revealAction(/^(Copied|复制完成) · 3\/3(?:\s|$)/);
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat", deviceTree + "/child.txt"],
              {windowsHide:true}), treeBytes);
            assert.equal(device("shell", "test", "-d", deviceTree + "/empty"), "");
            assert.equal(device("shell", "ls", "-A", deviceTree + "/empty"), "");
            capture(context.stage + "-restore-tree-complete");
            device("shell", "rm", "-r", deviceTree);
            peer.files.delete(treeRoot + "/child.txt");
            peer.directories.delete(treeRoot + "/empty");
            peer.directories.delete(treeRoot);
          } else {
            // The focused directory scope shares baseline setup and the same operations below.
            // Restoration and changed-side comparisons remain in the full baseline/deletion scope.
            device("shell", "rm", "-r", deviceTree);
            peer.files.delete(treeRoot + "/child.txt");
            peer.directories.delete(treeRoot + "/empty");
            peer.directories.delete(treeRoot);
          }
          if (deletions) {
            const confirm = /^(Keep backup and mark missing|保留备份并确认缺失)$/;
            const remoteAction = /^(Keep SFTP backups for missing device items \(1\)|保留 SFTP 备份并确认本机缺失（1）)$/;
            const deviceAction = /^(Keep device backups for missing SFTP items \(1\)|保留本机备份并确认 SFTP 缺失（1）)$/;
            peer.directories.add(treeRoot);
            peer.directories.add(treeRoot + "/empty");
            peer.files.set(treeRoot + "/child.txt", treeBytes);
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(remoteAction));
            await find(/^(Files or folders selected: 1 \/ 1|已选择 1 \/ 1 个文件或目录)$/);
            capture(context.stage + "-delete-tree-remote-confirmation");
            tap(await find(/^(Close|关闭)$/));
            assert.ok(peer.directories.has(treeRoot));
            tap(await revealAction(remoteAction));
            tap(await revealAction(confirm));
            const remoteTreeBackups = () => [...peer.directories].filter(name => /^\/Terma-original-[a-f0-9-]+$/.test(name));
            await waitForUpdate(true, context.stage + " whole remote tree preservation", async () => ({
              complete:!peer.directories.has(treeRoot) && remoteTreeBackups().length === 1
            }), 1, true);
            const remoteBackup = remoteTreeBackups()[0];
            assert.deepEqual(peer.files.get(remoteBackup + "/child.txt"), treeBytes);
            assert.ok(peer.directories.has(remoteBackup + "/empty"));
            assert.equal(peer.files.has(treeRoot + "/child.txt"), false);
            capture(context.stage + "-delete-tree-remote-complete");
            peer.files.delete(remoteBackup + "/child.txt");
            peer.directories.delete(remoteBackup + "/empty");
            peer.directories.delete(remoteBackup);
            device("shell", "mkdir", "-p", deviceTree + "/empty");
            execFileSync(adb, ["-s", serial, "shell", "tee", deviceTree + "/child.txt"],
              {input:treeBytes, windowsHide:true});
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(deviceAction));
            await find(/^(Files or folders selected: 1 \/ 1|已选择 1 \/ 1 个文件或目录)$/);
            capture(context.stage + "-delete-tree-device-confirmation");
            tap(await find(/^(Close|关闭)$/));
            assert.equal(device("shell", "test", "-d", deviceTree), "");
            tap(await revealAction(deviceAction));
            tap(await revealAction(confirm));
            const localTreeBackups = () => device("shell", "ls", "-A", `/sdcard/Download/${fixture}`).split(/\r?\n/)
              .filter(name => /^Terma-original-[a-f0-9-]+$/.test(name));
            await waitForUpdate(false, context.stage + " whole device tree preservation", async () => ({
              complete:localTreeBackups().length === 1 &&
                !device("shell", "ls", "-A", `/sdcard/Download/${fixture}`).split(/\r?\n/).includes("restore-tree")
            }), 1, true);
            const localBackup = `/sdcard/Download/${fixture}/${localTreeBackups()[0]}`;
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat", localBackup + "/child.txt"],
              {windowsHide:true}), treeBytes);
            assert.equal(device("shell", "test", "-d", localBackup + "/empty"), "");
            capture(context.stage + "-delete-tree-device-complete");
            device("shell", "rm", "-r", localBackup);
            const retained = () => [...peer.files.keys()].filter(path => /^\/Terma-original-[a-f0-9-]+$/.test(path));
            device("shell", "rm", `/sdcard/Download/${fixture}/hello.txt`);
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(remoteAction));
            await revealAction(/^(Confirm protected deletion|确认受保护的删除同步)$/);
            capture(context.stage + "-delete-remote-confirmation");
            tap(await find(/^(Close|关闭)$/));
            assert.deepEqual(peer.files.get("/hello.txt"), remoteVersion);
            assert.deepEqual(retained(), []);
            tap(await revealAction(remoteAction));
            tap(await revealAction(confirm));
            await waitForUpdate(true, context.stage + " protected remote deletion", async () => ({
              complete:!peer.files.has("/hello.txt") && retained().length === 1
            }), 1, true);
            assert.equal(peer.files.has("/hello.txt"), false);
            const backups = retained();
            assert.equal(backups.length, 1);
            assert.deepEqual(peer.files.get(backups[0]), remoteVersion);
            assert.equal(device("shell", "test", "!", "-e", `/sdcard/Download/${fixture}/hello.txt`), "");
            assert.equal(peer.files.get("/local-only.txt").length, 0);
            assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
            capture(context.stage + "-delete-remote-complete");
            peer.files.delete(backups[0]);
            execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
              {input:remoteVersion, windowsHide:true});
            tap(await revealAction(/^(Compare folders|比较目录)$/));
            tap(await revealAction(deviceAction));
            await revealAction(/^(Confirm protected deletion|确认受保护的删除同步)$/);
            capture(context.stage + "-delete-device-confirmation");
            tap(await find(/^(Close|关闭)$/));
            const localNames = () => device("shell", "ls", "-A", `/sdcard/Download/${fixture}`).split(/\r?\n/);
            assert.deepEqual(localNames().sort(), ["hello.txt", "local-only.txt"]);
            tap(await revealAction(deviceAction));
            tap(await revealAction(confirm));
            await waitForUpdate(false, context.stage + " protected device deletion", async () => ({
              complete:!localNames().includes("hello.txt") &&
                localNames().some(name => /^Terma-original-[a-f0-9-]+$/.test(name))
            }), 1, true);
            const localBackups = localNames().filter(name => /^Terma-original-[a-f0-9-]+$/.test(name));
            assert.equal(localBackups.length, 1);
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
              `/sdcard/Download/${fixture}/${localBackups[0]}`], {windowsHide:true}), remoteVersion);
            assert.equal(device("shell", "test", "!", "-e", `/sdcard/Download/${fixture}/hello.txt`), "");
            assert.equal(peer.files.has("/hello.txt"), false);
            assert.equal(peer.files.get("/local-only.txt").length, 0);
            assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
            capture(context.stage + "-delete-device-complete");
            device("shell", "rm", `/sdcard/Download/${fixture}/${localBackups[0]}`);
            peer.files.set("/hello.txt", remoteVersion);
          }
          tap(await revealAction(/^(Clear saved baseline|清除已保存基线)$/));
          tap(await revealAction(/^(Compare folders|比较目录)$/));
          await revealAction(/^(No verified baseline for|此目录、连接和方向尚无校验基线。)/);
          capture(context.stage + "-baseline-cleared");
          execFileSync(adb, ["-s", serial, "shell", "tee", `/sdcard/Download/${fixture}/hello.txt`],
            {input:remoteVersion, windowsHide:true});
          peer.files.delete("/local-only.txt");
        }
        peer.files.set("/hello.txt", Buffer.from(remoteVersion).fill(88, 0, 1));
      }
      if (conflicts) {
        const upload = /^(Save device versions on SFTP \(2\)|将本机版本另存到 SFTP（2）)$/;
        const download = /^(Save SFTP versions here \(2\)|将 SFTP 版本另存到此处（2）)$/;
        const confirm = /^(Save selected copies|另存所选副本)$/;
        tap(await revealAction(upload));
        await find(confirm);
        capture(context.stage + "-conflict-cancel");
        tap(await find(/^(Close|关闭)$/));
        assert.ok(![...peer.directories].some(path => path.startsWith("/Terma-conflicts-")));
        tap(await revealAction(upload));
        await leaveOtherFileUnselected();
        capture(context.stage + "-conflict-upload-selected");
        tap(await find(confirm));
        await find(/^(Uploaded · 1\/1|上传完成 · 1\/1)$/);
        const remoteFolder = [...peer.directories].find(path => /^\/Terma-conflicts-[a-f0-9-]+$/.test(path));
        assert.ok(remoteFolder, "Missing remote conflict folder");
        assert.deepEqual(peer.files.get(remoteFolder + "/hello.txt"), localVersion);
        assert.deepEqual(peer.files.get("/hello.txt"), remoteVersion);
        assertUnselectedUnchanged();
        assert.deepEqual([...peer.files.keys()].filter(path => path.startsWith(remoteFolder + "/")),
          [remoteFolder + "/hello.txt"]);
        capture(context.stage + "-conflict-upload");
        peer.files.delete(remoteFolder + "/hello.txt"); peer.directories.delete(remoteFolder);
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        tap(await revealAction(download));
        await leaveOtherFileUnselected();
        capture(context.stage + "-conflict-download-selected");
        tap(await find(confirm));
        await find(/^(Copied · 1\/1|复制完成 · 1\/1)$/);
        const localFolder = device("shell", "ls", "-1", `/sdcard/Download/${fixture}`).split(/\r?\n/)
          .find(name => /^Terma-conflicts-[a-f0-9-]+$/.test(name));
        assert.ok(localFolder, "Missing device conflict folder");
        const content = path => execFileSync(adb, ["-s", serial, "exec-out", "cat", path], {windowsHide:true});
        assert.deepEqual(content(`/sdcard/Download/${fixture}/${localFolder}/hello.txt`), remoteVersion);
        assert.deepEqual(content(`/sdcard/Download/${fixture}/hello.txt`), localVersion);
        assertUnselectedUnchanged();
        assert.equal(device("shell", "ls", "-A", `/sdcard/Download/${fixture}/${localFolder}`), "hello.txt");
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
        capture(context.stage + "-conflict-download");
        device("shell", "rm", "-rf", `/sdcard/Download/${fixture}/${localFolder}`);
      }
      if (copies) {
        tap(await revealAction(/^(Copy new items here \(6\)|将新增项目复制到此处（6）)$/));
        await find(/^(Choose new items to copy|选择要复制的新增项目)$/);
        tap(await find(/^(Close|关闭)$/));
        assert.equal(device("shell", "ls", "-A", `/sdcard/Download/${fixture}`), "local-only.txt",
          "Cancelling a new copy must not create any item");
        tap(await revealAction(/^(Copy new items here \(6\)|将新增项目复制到此处（6）)$/));
        tap(await waitNode(node => node.package === "com.zmide.terma" &&
          /^(Select|选择) hello.txt$/.test(node["content-desc"]) && node.checked === "true"));
        await find(/^(Files or folders selected: 1 \/ 2|已选择 1 \/ 2 个文件或目录)$/);
        capture(context.stage + "-new-download-selection");
        tap(await find(/^(Copy selected new items|复制所选新增项目)$/));
        await waitForUpdate(false, context.stage + " new download", null, 5);
        assert.equal(device("shell", "test", "!", "-e", `/sdcard/Download/${fixture}/hello.txt`), "");
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        tap(await revealAction(/^(Copy new items here \(1\)|将新增项目复制到此处（1）)$/));
        tap(await find(/^(Copy selected new items|复制所选新增项目)$/));
        await waitForUpdate(false, context.stage + " remaining new download");
        assert.equal(device("shell", "cat", `/sdcard/Download/${fixture}/hello.txt`),
          peer.files.get("/hello.txt").toString().trim());
        assert.equal(device("shell", "cat", `/sdcard/Download/${fixture}/tree/deep/nested.txt`), "Recursive copy");
        assert.equal(device("shell", "stat", "-c", "%s", `/sdcard/Download/${fixture}/tree/zero.txt`), "0");
        assert.equal(device("shell", "ls", "-A", `/sdcard/Download/${fixture}/tree/empty`), "");
        const jobs = (await api("/api/sftp/jobs")).data;
        assert.ok(!jobs.some(job => job.connection_id === connectionId), "Copy staging job retained");
        capture(context.stage + "-complete");
        peer.directories.add("/tree/deep/new-branch");
        peer.files.set("/tree/deep/later.txt", Buffer.from("Nested addition"));
        peer.files.set("/tree/deep/new-branch/added.txt", Buffer.from("Nested branch"));
        try {
          tap(await revealAction(/^(Compare folders|比较目录)$/));
          const nestedCopyAction = await revealAction(/^(Copy new items here \(3\)|将新增项目复制到此处（3）)$/);
          assertNoCompletedProgress();
          capture(context.stage + "-previous-progress-cleared");
          tap(nestedCopyAction);
          tap(await find(/^(Copy selected new items|复制所选新增项目)$/));
          await waitForUpdate(false, context.stage + " nested new download", null, 3);
          assert.equal(device("shell", "cat", `/sdcard/Download/${fixture}/tree/deep/later.txt`), "Nested addition");
          assert.equal(device("shell", "cat", `/sdcard/Download/${fixture}/tree/deep/new-branch/added.txt`), "Nested branch");
          assert.equal(device("shell", "cat", `/sdcard/Download/${fixture}/tree/deep/nested.txt`), "Recursive copy");
          assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
          capture(context.stage + "-nested-complete");
        } finally {
          peer.files.delete("/tree/deep/later.txt"); peer.files.delete("/tree/deep/new-branch/added.txt");
          peer.directories.delete("/tree/deep/new-branch");
        }
        device("shell", "rm", "-f", `/sdcard/Download/${fixture}/hello.txt`);
        device("shell", "rm", "-rf", `/sdcard/Download/${fixture}/tree`);
      }
      if (uploads) {
        const action = await revealAction(/^(Upload new items \(6\)|上传新增项目（6）)$/);
        capture(context.stage + "-actions");
        tap(action);
        await find(/^(Choose new items to copy|选择要复制的新增项目)$/);
        tap(await waitNode(node => node.package === "com.zmide.terma" &&
          /^(Select|选择) local-only.txt$/.test(node["content-desc"]) && node.checked === "true"));
        await find(/^(Files or folders selected: 1 \/ 2|已选择 1 \/ 2 个文件或目录)$/);
        capture(context.stage + "-new-upload-selection");
        tap(await find(/^(Copy selected new items|复制所选新增项目)$/));
        await waitForUpdate(true, context.stage + " new upload", null, 5);
        assert.ok(!peer.files.has("/local-only.txt"), "Unchecked upload must stay absent");
        tap(await revealAction(/^(Compare folders|比较目录)$/));
        tap(await revealAction(/^(Upload new items \(1\)|上传新增项目（1）)$/));
        tap(await find(/^(Copy selected new items|复制所选新增项目)$/));
        await waitForUpdate(true, context.stage + " remaining new upload");
        assert.deepEqual(peer.files.get("/upload-tree/deep/source.txt"), Buffer.from("Native upload 中文\n"));
        assert.equal(peer.files.get("/local-only.txt").length, 0);
        assert.equal(peer.files.get("/upload-tree/zero.txt").length, 0);
        assert.ok(peer.directories.has("/upload-tree/empty"));
        assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId), "Upload staging job retained");
        capture(context.stage + "-uploaded");
        device("shell", "mkdir", "-p", `/sdcard/Download/${fixture}/upload-tree/deep/new-branch`);
        device("shell", "touch", `/sdcard/Download/${fixture}/upload-tree/deep/later.txt`,
          `/sdcard/Download/${fixture}/upload-tree/deep/new-branch/added.txt`);
        try {
          tap(await revealAction(/^(Compare folders|比较目录)$/));
          tap(await revealAction(/^(Upload new items \(3\)|上传新增项目（3）)$/));
          tap(await find(/^(Copy selected new items|复制所选新增项目)$/));
          await waitForUpdate(true, context.stage + " nested new upload", null, 3);
          assert.equal(peer.files.get("/upload-tree/deep/later.txt").length, 0);
          assert.equal(peer.files.get("/upload-tree/deep/new-branch/added.txt").length, 0);
          assert.deepEqual(peer.files.get("/upload-tree/deep/source.txt"), Buffer.from("Native upload 中文\n"));
          assert.ok(!(await api("/api/sftp/jobs")).data.some(job => job.connection_id === connectionId));
          capture(context.stage + "-nested-uploaded");
        } finally {
          device("shell", "rm", "-f", `/sdcard/Download/${fixture}/upload-tree/deep/later.txt`);
          device("shell", "rm", "-rf", `/sdcard/Download/${fixture}/upload-tree/deep/new-branch`);
          peer.files.delete("/upload-tree/deep/later.txt"); peer.files.delete("/upload-tree/deep/new-branch/added.txt");
          peer.directories.delete("/upload-tree/deep/new-branch");
        }
        for (const path of ["/local-only.txt", "/upload-tree/deep/source.txt", "/upload-tree/zero.txt"]) peer.files.delete(path);
        for (const path of ["/upload-tree", "/upload-tree/deep", "/upload-tree/empty"]) peer.directories.delete(path);
      }
      tap(await find(/^(Up|上一级)$/));
      await find(/^(Compare with SFTP|与 SFTP 比较)$/);
      tap(await find(/^(App settings|应用设置)$/));
      tap(await find(/^(Workspace|工作区)$/));
      console.log("PASS Native comparison" + (deletions ? " with both protected deletion directions, cancel, verified backup bytes and task cleanup" :
        baselines ? " with saved/reloaded/cleared baseline, remote-only/both changes and no original replacement" :
        contents ? " with SHA-256 differences/equality, originals preserved and staging cleaned" :
        updates ? " with verified original updates, preserved backups, confirmation/cancel, recompare and exact bytes" :
        remoteUpdates ? " with verified remote updates, original backups, confirmation/cancel, recompare and exact bytes" :
        conflicts ? " and both conflict directions, originals and copy bytes preserved" :
        uploads ? " and SAF upload, verified file bytes and job cleanup" : copies ? " and SAF copy, verified file bytes and job cleanup" : "") +
        ", production SSH/SFTP, localized actions and reachable Back " + context.stage);
    });
  } catch (error) {
    verificationError = error;
    capture("verification-failure");
    fs.writeFileSync(directory + "/verification-failure.json", JSON.stringify(nodes(), null, 2));
    throw error;
  } finally {
    try {
      let restarted = false;
      if (schedules) {
        const ownedTasks = scheduleTasks();
        assert.ok(ownedTasks.every(task => task.connection.id === connectionId), "Unexpected schedule in fixture");
        // This test owns the emulator and every schedule. Stop its runtime before
        // removing an unfinished fixture task on failure.
        if (ownedTasks.length) device("shell", "am", "force-stop", "com.zmide.terma");
        for (const path of scheduleFiles()) device("shell", "run-as", "com.zmide.terma", "rm", "-f", path);
        if (ownedTasks.length) {
          device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
          restarted = true;
        }
      }
      // A failed background assertion can leave the launcher in front. Resume
      // the app before using native controls, or recreate it after cancelling
      // the owned worker above. Cleanup must not depend on its previous page.
      if (!restarted) {
        device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
        if (nodes().some(node => /^(Close|关闭)$/.test(node.text)))
          tap(await find(/^(Close|关闭)$/));
        tap(await find(/^(App settings|应用设置)$/));
        tap(await find(/^(Workspace|工作区)$/));
      }
      cdp.close();
      cdp = await openDevTools();
      runtimeApi.close();
      runtimeApi = await openRuntimeApi(cdp);
      if (initialBaselineFiles) for (const path of baselineFiles().filter(path => !initialBaselineFiles.has(path)))
        device("shell", "run-as", "com.zmide.terma", "rm", "-f", path);
      if (connectionId) {
        assert.equal((await api(`/api/connections/${connectionId}/sftp/session`, "DELETE")).status, 200);
        const logPrefix = `terminals/${name.replace(/\s+/g, "_")}_·_`;
        const paths = (await api("/api/logs")).data.connections.flatMap(item => item.logs.filter(log =>
          item.id === connectionId || log.path.startsWith(logPrefix)).map(log => log.path));
        if (paths.length) {
          const removed = await api("/api/logs/delete", "POST", {paths});
          assert.equal(removed.status, 200); assert.deepEqual(removed.data.errors, []);
        }
        assert.equal((await api(`/api/connections/${connectionId}`, "DELETE")).status, 200);
      }
      if (trustId) assert.equal((await api("/api/ssh/trusted-hosts", "DELETE", {id:trustId})).status, 200);
      assert.equal((await api("/api/runtime-settings", "PUT", {language:preferences.language})).status, 200);
      await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(storage)}).forEach(([k,v])=>localStorage.setItem(k,v));true`);
    } catch (cleanupError) {
      if (verificationError)
        throw new AggregateError([verificationError, cleanupError], "SFTP verification and cleanup both failed");
      throw cleanupError;
    } finally {
      cdp.close();
      runtimeApi.close();
      peer.close();
      device("shell", "wm", "size", "reset");
      device("shell", "cmd", "uimode", "night", "no");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
      if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    }
  }
}

module.exports = {checkSyncUi};
