"use strict";

// Uses only one named emulator, synthetic paused tasks and no live remote connection.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {createHash, randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const {runWebUiMatrix} = require("./web-ui-driver.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL;
assert.match(serial || "", /^emulator-\d+$/);
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "schedule-management");
const storage = "no_backup/sftp-schedules.json";
const taskId = randomUUID();
let fixtureOwned = false;
const digest = text => createHash("sha256").update(text).digest("hex");
const recordPath = storage;
const find = expression => waitNode(node => node.package === "com.zmide.terma" && expression.test(node.label));
const write = text => execFileSync(adb, ["-s", serial, "shell", "run-as", "com.zmide.terma",
  "tee", recordPath], {input:text, windowsHide:true});
const scheduleFiles = () => device("shell", "run-as", "com.zmide.terma", "find", "no_backup",
  "-maxdepth", "1", "-name", "sftp-schedules.json*");
const clean = () => {
  if (!fixtureOwned) return;
  if (scheduleFiles()) {
    const envelope = JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", storage));
    assert.equal(digest(envelope.payload), envelope.sha256);
    const tasks = JSON.parse(envelope.payload).tasks;
    assert.ok(Array.isArray(tasks) && tasks.every(task => task.id === taskId), "Unexpected schedule in fixture");
    device("shell", "run-as", "com.zmide.terma", "rm", "-f", storage, storage + ".bak", storage + ".new");
  }
  fixtureOwned = false;
};
const capture = name => fs.writeFileSync(path.join(directory, name + ".png"), execFileSync(adb,
  ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
function seed() {
  assert.equal(scheduleFiles(), "", "Use a clean emulator");
  const payload = JSON.stringify({version:2,tasks:[{
    id:taskId,name:"Synthetic test folder",root:"content://com.android.externalstorage.documents/tree/primary%3ATerma",
    trail:["primary:Terma","synthetic"],identity:"a".repeat(64),remoteRoot:"/remote/test",mode:"DOWNLOAD",
    intervalMinutes:60,verifyContents:true,updateExisting:false,enabled:false,runOnce:false,
    nextAt:Date.now()+3600000,revision:1,result:"READY",
    connection:{id:2147483647,name:"Fixture",host:"example.test",port:22,user:"synthetic"}
  }]});
  fixtureOwned = true;
  write(JSON.stringify({payload,sha256:digest(payload)}));
}

async function setName(value) {
  const field = await waitNode(node => node.package === "com.zmide.terma" && node.class === "android.widget.EditText");
  tap(field);
  device("shell", "input", "keyevent", "KEYCODE_MOVE_END");
  device("shell", "input", "keyevent", ...Array(Math.max(1, field.text.length)).fill("KEYCODE_DEL"));
  if (value) device("shell", "input", "text", value.replace(/ /g, "%s"));
  await delay(600);
  if (/mInputShown=true/.test(device("shell", "dumpsys", "input_method")))
    device("shell", "input", "keyevent", "KEYCODE_BACK");
}
const stored = () => JSON.parse(JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", storage)).payload);
const replace = value => {
  const payload = JSON.stringify(value);
  write(JSON.stringify({payload,sha256:digest(payload)}));
};

async function main() {
  fs.mkdirSync(directory, {recursive:true});
  let cdp, preferences, storageState;
  const size = device("shell", "wm", "size");
  const night = device("shell", "cmd", "uimode", "night");
  const locales = Number(device("shell", "getprop", "ro.build.version.sdk")) >= 33
    ? device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0") : null;
  try {
    assert.equal(scheduleFiles(), "", "Use a clean emulator");
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    preferences = await cdp.evaluate("fetch('/api/runtime-settings').then(r=>r.json())");
    storageState = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client;
      clean();
      seed();
      tap(await find(/^(App settings|应用设置)$/));
      tap(await find(/^(SFTP schedules|SFTP 定时传输)$/));
      await find(/^(1 \/ 16 schedule(?:s)?|1 \/ 16 条任务)$/);
      await find(/^Synthetic test folder$/);
      await find(/^(Paused|已暂停)$/);
      capture(context.stage + "-list");
      tap(await find(/^(Compare and resolve|比较并处理)$/));
      await find(/^(Review “Synthetic test folder”|检查“Synthetic test folder”)/);
      await find(/^(The saved connection is unavailable|已保存的连接不可用)/);
      capture(context.stage + "-review");
      tap(await find(/^(Up|上一级)$/));
      await find(/^(Paused|已暂停)$/);
      const initial = stored().tasks[0];
      tap(await find(/^(Edit schedule|编辑任务)$/));
      await setName("");
      await find(/^(Enter a name without|请输入 1–256)/);
      tap(await find(/^(Save changes|保存修改)$/));
      await find(/^(Enter a name without|请输入 1–256)/);
      assert.deepEqual(stored().tasks, [initial], "Invalid name reached schedule storage");
      await setName("Edited schedule");
      tap(await find(/^(360 min|360 分钟)$/));
      capture(context.stage + "-edit");
      tap(await find(/^(Workspace|工作区)$/));
      await find(/^(Discard unsaved changes|放弃尚未保存)/);
      capture(context.stage + "-discard");
      tap(await find(/^(Close|关闭)$/));
      assert.equal((await waitNode(node => node.class === "android.widget.EditText")).text, "Edited schedule");
      tap(await find(/^(Save changes|保存修改)$/));
      await find(/^Edited schedule$/);
      const edited = stored();
      assert.equal(edited.version, 2);
      assert.deepEqual(edited.tasks[0], {...initial, name:"Edited schedule", intervalMinutes:360,
        nextAt:edited.tasks[0].nextAt, revision:initial.revision+1, runOnce:false});
      tap(await find(/^(Run once|仅执行一次)$/));
      await find(/^(Run “Edited schedule” once|.*仅执行“Edited schedule”一次)/);
      capture(context.stage + "-once");
      tap(await find(/^(Close|关闭)$/));
      assert.deepEqual(stored(), edited, "Cancelling confirmation queued a transfer");
      tap(await find(/^(Edit schedule|编辑任务)$/));
      await setName("Stale edit");
      const external = {...edited,tasks:[{...edited.tasks[0],name:"Changed elsewhere",revision:edited.tasks[0].revision+1}]};
      replace(external);
      tap(await find(/^(Save changes|保存修改)$/));
      await find(/^(Could not confirm the schedule|未能确认任务)/);
      assert.deepEqual(stored(), external, "Stale edit overwrote the newer task");
      capture(context.stage + "-stale");
      tap(await find(/^(Up|上一级)$/));
      tap(await find(/^(Discard changes|放弃修改)$/));
      tap(await find(/^(Refresh|刷新)$/));
      await find(/^Changed elsewhere$/);
      tap(await find(/^(Remove schedule|移除任务)$/));
      await find(/^(Remove “Changed elsewhere” and stop its current run|移除“Changed elsewhere”并停止当前执行)/);
      capture(context.stage + "-confirmation");
      tap(await find(/^(Close|关闭)$/));
      await find(/^(1 \/ 16 schedule(?:s)?|1 \/ 16 条任务|1 task)/);
      tap(await find(/^(Remove schedule|移除任务)$/));
      tap(await find(/^(Remove schedule|移除任务)$/));
      await find(/^(No scheduled tasks|没有定时任务)/);
      const envelope = JSON.parse(device("shell", "run-as", "com.zmide.terma", "cat", storage));
      assert.deepEqual(JSON.parse(envelope.payload).tasks, []);
      capture(context.stage + "-empty");
      tap(await find(/^(Up|上一级)$/));
      await find(/^(SFTP schedules|SFTP 定时传输)$/);
      tap(await find(/^(Workspace|工作区)$/));
      console.log("PASS SFTP schedule manager UI: paused edit, validation, draft/discard, scope retention, one-off confirmation/cancel, stale revision rejection, removal and empty state " + context.stage);
    });
  } catch (error) {
    capture("failure");
    fs.writeFileSync(path.join(directory, "failure-nodes.json"), JSON.stringify(nodes(), null, 2));
    throw error;
  } finally {
    clean();
    if (cdp && preferences) {
      await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({language:${JSON.stringify(preferences.language)}})}).then(r=>r.status)`);
      if (storageState) await cdp.evaluate(`(()=>{localStorage.clear();for(const [key,value] of Object.entries(${JSON.stringify(storageState)}))
        localStorage.setItem(key,value);return true})()`);
    }
    cdp?.close();
    device("shell", "wm", "size", size.match(/Override size: (\d+x\d+)/)?.[1] || "reset");
    device("shell", "cmd", "uimode", "night", /Night mode: yes/.test(night) ? "yes" : /Night mode: auto/.test(night) ? "auto" : "no");
    if (locales !== null) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
      "--locales", locales.match(/\[([^\]]*)\]/)?.[1] || "");
    const forward = "tcp:" + (process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
    if (cdp && device("forward", "--list").includes(forward)) device("forward", "--remove", forward);
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
