"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const ssh = read("src/ssh.ts");
const ssh2 = read("src/ssh2-client.ts");

function checkForwardIncidentNotifications() {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "terma-forward-notifications-"));
  const source = read("dist/notifications.js");
  let now = Date.parse("2026-11-28T00:00:00Z");
  let failingFile = "";
  const load = () => {
    const module = {exports:{}};
    const context = vm.createContext({
      Date: class extends Date { static now() { return now; } },
      __dirname: path.join(root, "dist"),
      module,
      exports:module.exports,
      require(id) {
        if (id === "node:fs") return {...fs, writeFileSync(file, ...args) {
          if (path.basename(file) === failingFile) throw new Error("Fixture disk write failed");
          return fs.writeFileSync(file, ...args);
        }};
        if (id === "./config") return {DATA_DIR:dataDirectory};
        if (id === "./logs") return {appendSystemLog() {}};
        if (id === "./shared/notification-id") return require(path.join(root, "dist", "shared", "notification-id.js"));
        return require(id);
      }
    });
    vm.runInContext(source, context);
    return context.module.exports;
  };
  try {
    let notifications = load();
    const key = "forward:1:down";
    const event = {type:"forward", title:"转发启动失败", message:"Test / local"};
    assert.ok(notifications.notifyIssue(key, event));
    now += 30 * 1000;
    assert.equal(notifications.notifyIssue(key, event), null);
    now += 6 * 60 * 1000;
    assert.equal(notifications.notifyIssue(key, event, {cooldown_ms:0}), null,
      "an unresolved forwarding failure must stay silent after the event cooldown expires");
    assert.ok(notifications.notifyIssue("forward:2:down", event), "separate forwards keep independent alerts");
    notifications = load();
    assert.equal(notifications.notifyIssue(key, event), null, "restarting must preserve unresolved-incident deduplication");
    assert.ok(notifications.notifyRecovery(key, {title:"转发已恢复"}));
    assert.equal(notifications.notifyRecovery(key, {title:"转发已恢复"}), null);
    assert.ok(notifications.notifyIssue(key, event), "a new outage must be reported after recovery");
    now += 1000;
    assert.ok(notifications.notifyRecovery(key, {title:"转发已恢复"}));
    assert.ok(notifications.notifyIssue(key, event), "even a new outage within five minutes must be reported");
    assert.equal(notifications.listNotifications().length, 6);
    notifications.clearIssue(key);
    notifications = load();
    assert.equal(notifications.notifyRecovery(key, {title:"转发已恢复"}), null, "manual stop clears an incident without sending recovery");
    assert.ok(notifications.notifyIssue(key, event), "a manual restart can report a fresh failure");
    const general = {key:"system:test", title:"Test"};
    assert.ok(notifications.notifyEvent(general));
    now += 30 * 1000;
    assert.equal(notifications.notifyEvent(general), null, "ordinary events retain their cooldown");
    now += 5 * 60 * 1000;
    assert.ok(notifications.notifyEvent(general));
    const failedEventKey = "forward:99:down";
    failingFile = "notifications.json";
    assert.throws(() => notifications.notifyIssue(failedEventKey, event), /Fixture disk write failed/);
    failingFile = "";
    assert.ok(notifications.notifyIssue(failedEventKey, event), "a failed event write must not consume the cooldown or incident");
    notifications = load();
    assert.equal(notifications.notifyIssue(failedEventKey, event), null, "only the successfully written incident survives restart");
    const failedStateKey = "forward:100:down";
    failingFile = "notification-state.json";
    assert.throws(() => notifications.notifyIssue(failedStateKey, event), /Fixture disk write failed/);
    failingFile = "";
    assert.ok(notifications.notifyIssue(failedStateKey, event), "failed incident persistence must allow an immediate retry");
    notifications = load();
    assert.equal(notifications.notifyIssue(failedStateKey, event), null);
  } finally {
    fs.rmSync(dataDirectory, {recursive:true, force:true});
  }
}

async function checkStopAndRestorePolicy() {
  const source = read("dist/ssh.js");
  const selectFunction = name => {
    const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
    assert.ok(start >= 0, name);
    const rest = source.slice(start + 1), next = rest.search(/^(?:async )?function \w+\(/m);
    return source.slice(start, next < 0 ? source.length : start + 1 + next);
  };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "terma-forward-policy-"));
  const rows = [
    {id:1, connection_id:10, status:"failed", restore:1, pid:null},
    {id:2, connection_id:10, status:"reconnecting", restore:1, pid:null},
    {id:3, connection_id:10, status:"stopped", restore:0, pid:null}
  ];
  const attempts = [], cleared = [], errors = [];
  let tick, unblock, currentTime = 0;
  const context = vm.createContext({
    fs, path, DATA_DIR:directory, LOG_DIR:directory, RESTORE_STATE_FILE:path.join(directory,"forward-state.json"),
    forwardOperations:new Map(), ssh2Forwards:new Map(),
    cancelForwardStarts:()=>[],
    healthMonitorTimer:null, healthMonitorBusy:false, healthMonitorTask:null,
    now:()=>++currentTime, pidRunning:()=>false, stopPid:()=>assert.fail("no process should be killed"),
    setInterval:callback => {tick = callback; return {unref(){}};}, clearInterval(){},
    getForward:id => ({...rows.find(row=>row.id===Number(id))}),
    getConnection:id => ({id, name:"Fixture"}),
    connectionForwards:id => rows.filter(row=>row.connection_id===Number(id)).map(row=>({...row})),
    all:sql => {
      if (sql.includes("DISTINCT connection_id")) return [...new Set(rows.filter(row=>row.pid||row.restore||["running","reconnecting","failed"].includes(row.status)).map(row=>row.connection_id))].map(connection_id=>({connection_id}));
      assert.match(sql, /WHERE restore=1/);
      return rows.filter(row=>row.restore===1).map(row=>({id:row.id}));
    },
    run(sql, values) {
      const row = rows.find(row=>row.id===Number(values.at(-1)));
      assert.ok(row, sql);
      if (sql.includes("status='stopped'")) Object.assign(row,{status:"stopped",pid:null,restore:values[0]});
      else if (sql.includes("status='reconnecting'")) row.status="reconnecting";
      else if (sql.includes("status='failed'")) Object.assign(row,{status:"failed",pid:null});
      else assert.fail(sql);
    },
    clearIssue:key=>cleared.push(key), notifyIssue(){}, forwardNotifyLabel:()=>"Fixture",
    appendSystemLog:message=>errors.push(message),
    performStartForwardInternal:async id => {attempts.push(Number(id));throw Error("Fixture offline");}
  });
  const functions = ["readRestoreState","writeRestoreState","setRestoreConnection","enqueueForwardOperation",
    "stopForwardRuntime","stopForward","stopConnectionForwards","stopAllForwards","restorePreviousForwards",
    "startForwardHealthMonitor","stopForwardHealthMonitor"];
  try {
    vm.runInContext(functions.map(selectFunction).join("\n"), context);
    // Simulate a user stop already waiting behind a start while the monitor captures the same failed ID.
    let enter;
    const entered = new Promise(resolve=>{enter=resolve;});
    const pending = context.enqueueForwardOperation(1,()=>new Promise(resolve=>{unblock=resolve;enter();}));
    await entered;
    const stopping = context.stopForward(1);
    context.startForwardHealthMonitor();
    tick();
    unblock();
    await pending;
    await stopping;
    await context.healthMonitorTask;
    assert.deepEqual(attempts,[2], "a captured monitor ID must not restart after a queued manual stop");
    assert.equal(rows[0].restore,0);
    assert.ok(cleared.includes("forward:1:down"));
    attempts.length=0;
    await context.stopAllForwards();
    tick();
    await context.healthMonitorTask;
    assert.deepEqual(attempts,[], "stop-all must cancel reconnecting and failed rules");
    assert.ok(rows.every(row=>row.restore===0&&row.status==="stopped"));
    fs.writeFileSync(path.join(directory,"forward-state.json"),JSON.stringify({connection_ids:[10]}));
    await context.restorePreviousForwards();
    assert.deepEqual(attempts,[], "legacy connection-wide state must never restart stopped rules");
    rows[1].restore=1;
    await context.restorePreviousForwards();
    assert.deepEqual(attempts,[2], "restart restores only previously enabled individual rules");
    await context.stopForwardHealthMonitor();
    assert.deepEqual(errors,[]);
    assert.doesNotMatch(read("src/server-runtime.ts"), /await autostartConnections\(/,
      "legacy connection autostart must not override per-rule stopped state");
  } finally {
    fs.rmSync(directory,{recursive:true,force:true});
  }
}

async function main() {
  assert.match(ssh, /await stopForwardRuntime\(id, \{ preserveRestoreState: true \}\)/, "starting a forward must wait for its previous listener to close");
  assert.match(ssh, /const forwardOperations = new Map\(\)/, "forward start/stop operations must be serialized per forward");
  assert.match(ssh, /async function stopConnectionForwards[\s\S]*await Promise\.all\(forwards\.map\(\(forward\) => stopForward\(forward\.id, options\)\)\)/, "connection-wide stop must await every listener close");
  assert.match(ssh, /\[\.\.\.ssh2Forwards\.keys\(\), \.\.\.cancelled\][\s\S]*stopConnectionForwards\(connectionId, options\)/, "shutdown must close in-memory listeners and uncommitted attempts even after their database status changed");
  assert.match(ssh2, /function closeForwardListener\([\s\S]*listener\.close\(finish\)/, "local listeners must expose an awaitable close operation");
  assert.match(ssh2, /const closeTask = null|let closeTask = null|let closeTask:/, "managed forward close must be idempotent");
  assert.doesNotMatch(ssh, /stopPid\(Number\(owner\.pid\)\)[\s\S]{0,200}Terma/i, "recovery must not kill processes merely because they are Terma");

  const { startSocksForward } = require("../dist/ssh2-client");
  const fakeClient = {forwardOut(){ throw new Error("unexpected test connection"); }};
  const first = await startSocksForward(fakeClient, {bind_host:"127.0.0.1", bind_port:0}, () => {});
  const port = first.address().port;
  await first.close();
  const replacement = await startSocksForward(fakeClient, {bind_host:"127.0.0.1", bind_port:port}, () => {});
  assert.equal(replacement.address().port, port, "the same port must be reusable immediately after awaited close");
  await replacement.close();

  checkForwardIncidentNotifications();
  await checkStopAndRestorePolicy();
  console.log("PASS forward failures notify once per outage, survive restart and alert again after recovery");
  console.log("PASS stopping failed rules cancels queued recovery; restart restores only per-rule intent");
  console.log("PASS forward restart waits for listener release and serializes per-forward operations");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
