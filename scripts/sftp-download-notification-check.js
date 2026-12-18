"use strict";

// These tests use only a temporary data directory. Never point this check at
// a running Terma instance: it creates real job/ledger fixtures.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { receiveRemotePosixCommand } = require("./remote-posix-test-helper");
const root = path.resolve(__dirname, "..");
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-sftp-notifications-"));
process.env.TERMA_DATA_DIR = path.join(temporaryRoot, "data");
process.env.TERMA_SSH_DIR = path.join(temporaryRoot, "ssh");
fs.mkdirSync(process.env.TERMA_DATA_DIR, { recursive:true });
fs.mkdirSync(process.env.TERMA_SSH_DIR, { recursive:true });
const dataFile = name => path.join(process.env.TERMA_DATA_DIR, name);
const ID_A = "sftp-0000000000000000000000000000000a";
const ID_B = "sftp-0000000000000000000000000000000b";
const payloads = new Map();
let currentRun = "";
let connections = new Map();

function remoteChild(command) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.killed = false;
  child.kill = signal => {
    if (child.killed) return true;
    child.killed = true;
    child.stdout.end(); child.stderr.end(); child.emit("close", null, signal || "SIGTERM");
    return true;
  };
  receiveRemotePosixCommand(command, child.stdin, script => {
    const payload = payloads.get(currentRun)?.find(item => script.includes(item.path))?.content;
    if (script.includes("wc -c")) setImmediate(() => {
      if (child.killed) return;
      child.stdout.end(String(payload?.length || 0)); child.stderr.end(); child.emit("close", 0, null);
    });
    else if (payload && (script.includes("cat --") || script.includes("tail -c"))) setImmediate(() => {
      if (child.killed) return;
      child.stdout.end(payload); child.stderr.end(); child.emit("close", 0, null);
    });
  });
  return child;
}

async function waitFor(predicate, label) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function unitChecks(notifications) {
  // Run the actual backend generators against a fresh data directory.
  fs.writeFileSync(dataFile("notifications.json"), JSON.stringify({ events:[] }));
  const now = Date.now();
  const first = notifications.notifyEvent({ type:"sftp", title:"fixture first", message:"first" }, { cooldown_ms:0 });
  const second = notifications.notifyEvent({ type:"sftp", title:"fixture second", message:"second" }, { cooldown_ms:0 });
  assert.equal(typeof first.id, "string"); assert.match(first.id, /^\d+$/);
  assert.ok(BigInt(first.id) > BigInt(Number.MAX_SAFE_INTEGER));
  assert.ok(BigInt(second.id) > BigInt(first.id));
  assert.deepEqual(notifications.listNotifications(first.id).map(item => item.id), [second.id]);
  assert.deepEqual(notifications.listNotifications("0").map(item => item.id), [first.id, second.id]);
  assert.deepEqual(notifications.listNotifications(0).map(item => item.id), [first.id, second.id]);
  assert.deepEqual(notifications.listNotifications("invalid").map(item => item.id), []);
  assert.deepEqual(notifications.listNotifications(-1).map(item => item.id), []);
  assert.deepEqual(notifications.listNotifications("1.5").map(item => item.id), []);
  assert.deepEqual(notifications.listNotifications("000" + first.id).map(item => item.id), [second.id]);
  assert.deepEqual(notifications.listNotifications(second.id).map(item => item.id), []);
  assert.ok(BigInt(first.id) > BigInt(Math.round(now * 100000)), "new IDs must be above the legacy rounded cursor");
  // An event persisted with a huge number can only be read to the precision
  // JSON retained; the next ID still clears that persisted value.
  const legacy = JSON.parse('{"events":[{"id":179999999999999999999,"title":"legacy"}]}');
  fs.writeFileSync(dataFile("notifications.json"), JSON.stringify(legacy));
  const next = notifications.notifyEvent({ title:"fixture after legacy" }, { cooldown_ms:0 });
  assert.ok(BigInt(next.id) > BigInt(String(legacy.events[0].id)));
  // A small stored cursor retains the old exact-number behaviour.
  fs.writeFileSync(dataFile("notifications.json"), JSON.stringify({ events:[{id:1,title:"old"},{id:3,title:"new"}] }));
  assert.deepEqual(notifications.listNotifications(1).map(item => item.id), [3]);
  assert.deepEqual(notifications.listNotifications(2).map(item => item.id), [3]);
  assert.deepEqual(notifications.listNotifications(3).map(item => item.id), []);
  console.log("PASS exact notification IDs and legacy/restart cursors");
}

async function routeChecks() {
  const { handleSftpTransferRoutes } = require(path.join(root, "dist/routes/sftp-transfer-routes.js"));
  const calls = { downloads:[], archives:[], separate:[], seals:[], cancels:[], errors:[] };
  let next = 0;
  const deps = {
    authorizeConnectionId: (_request, value) => Number(value),
    getDesktopIntegration: () => ({ getDownloadDirectory:() => path.join(temporaryRoot, "incoming") }),
    isDesktopRequest: request => Boolean(request.desktop),
    readRuntimeSettings: () => ({}),
    readJson: async request => request.body,
    sendJson: (_response, data, status = 200) => calls.errors.push({ data, status }),
    startDownloadJob: (id, remotePath, options) => {
      const job = { id:`download-${++next}`, remotePath, options };
      calls.downloads.push(job); return job;
    },
    startArchiveDownloadJob: (id, paths, options) => {
      const job = { id:`archive-${++next}`, paths, options };
      calls.archives.push(job); return job;
    },
    startLocalDeliveryJob: (id, paths, target, conflict, options) => {
      const job = { id:`local-${++next}`, paths, target, conflict, options };
      calls.separate.push(job); return job;
    },
    sealDownloadNotificationBatch: (id, batch, total) => {
      calls.seals.push({ id, batch, total }); return { ok:true };
    },
    cancelSftpJob: id => calls.cancels.push(id)
  };
  const post = async (url, body, desktop = false) => {
    calls.errors = [];
    const handled = await handleSftpTransferRoutes({ method:"POST", body, desktop, url }, {}, url, deps);
    assert.equal(handled, true, url);
    assert.equal(calls.errors.length, 1, url);
    return calls.errors[0];
  };
  let response = await post("/api/connections/42/sftp/download", { path:"/tmp/one.txt" });
  assert.equal(response.status, 202); assert.equal(calls.downloads.at(-1).options.notificationBatch, undefined);
  response = await post("/api/connections/42/sftp/download", { path:"/tmp/one.txt", notification_batch:ID_A, notification_total:2 });
  assert.deepEqual(calls.downloads.at(-1).options.notificationBatch, { id:ID_A, total:2 });
  for (const body of [
    { notification_batch:ID_A }, { notification_total:2 }, { notification_batch:"x", notification_total:2 },
    { notification_batch:ID_A, notification_total:0 }, { notification_batch:ID_A, notification_total:1.5 },
    { notification_batch:ID_A, notification_total:10001 }, { notification_batch:ID_A, notification_total:"2" }
  ]) {
    const bad = await post("/api/connections/42/sftp/download", { path:"/tmp/one.txt", ...body });
    assert.equal(bad.status, 400); assert.equal(bad.data.code, "SFTP_DOWNLOAD_BATCH_INVALID");
  }
  // A directory in browser "download separately" is submitted as an archive
  // member of the same group. The group must stay open until the loop seals it.
  response = await post("/api/connections/42/sftp/download-batch", { paths:["/tmp/a", "/tmp/b"], mode:"archive", notification_batch:ID_A, notification_total:2 });
  assert.equal(response.status, 202); assert.deepEqual(calls.archives.at(-1).options.notificationBatch, { id:ID_A, total:2 });
  assert.equal(calls.seals.length, 0, "an archive member must not seal the rest of a multi-item group");
  // A genuinely single-item archive request still seals itself.
  response = await post("/api/connections/42/sftp/download-batch", { paths:["/tmp/only"], mode:"archive", notification_batch:ID_A, notification_total:1 });
  assert.equal(response.status, 202); assert.deepEqual(calls.archives.at(-1).options.notificationBatch, { id:ID_A, total:1 });
  assert.deepEqual(calls.seals.at(-1), { id:42, batch:ID_A, total:1 });
  const sealCount = calls.seals.length;
  response = await post("/api/connections/42/sftp/download-batch", { paths:["/tmp/a", "/tmp/b"], mode:"archive" });
  assert.equal(calls.seals.length, sealCount, "unbatched archive requests keep their original shape");
  // Desktop separate delivery is native, uses one local-delivery job per item,
  // and seals only after all jobs have been accepted by the factory.
  response = await post("/api/connections/42/sftp/download-batch", { paths:["/tmp/a", "/tmp/b"], mode:"separate", notification_batch:ID_A, notification_total:2 }, true);
  assert.equal(response.status, 202); assert.equal(response.data.count, 2); assert.equal(calls.separate.at(-1).options.notificationBatch.total, 2);
  assert.deepEqual(calls.seals.at(-1), { id:42, batch:ID_A, total:2 });
  response = await post("/api/connections/42/sftp/download-batch", { paths:["/tmp/a", "/tmp/b"], mode:"separate" }, true);
  assert.equal(response.status, 202); assert.equal(calls.seals.length, sealCount + 1);
  response = await post("/api/connections/42/sftp/download-batch/seal", { notification_batch:ID_A, notification_total:0 });
  assert.equal(response.status, 200); assert.deepEqual(calls.seals.at(-1), { id:42, batch:ID_A, total:0 });
  for (const total of [-1, 1.5, "0", 10001]) {
    response = await post("/api/connections/42/sftp/download-batch/seal", { notification_batch:ID_A, notification_total:total });
    assert.equal(response.status, 400);
  }
  console.log("PASS download routes: optional metadata, validation, archive/desktop batches and explicit seal");
}

async function storeChecks() {
  const { createDownloadNotificationBatchStore } = require(path.join(root, "dist/sftp-download-notification-batches.js"));
  const { normalizeNotificationId, compareNotificationIds } = require(path.join(root, "dist/shared/notification-id.js"));
  const file = path.join(temporaryRoot, "ledger.json");
  const notices = [];
  let store = createDownloadNotificationBatchStore({ filePath:file, notifyEvent:event => notices.push(event) });
  const member = (id, extra = {}) => ({ id, connection_id:7, connection_name:"服务器", label:`下载 ${id}.txt`, remote_path:`/tmp/${id}.txt`, delivery_mode:"browser", ...extra });
  const add = (id, batchId, total, extra) => {
    const job = member(id, extra);
    assert.equal(store.register(job, { id:batchId, total }), true); return job;
  };
  const done = (job, pathValue = "") => {
    job.status = "done"; job.saved_path = pathValue; assert.equal(store.settle(job, "done"), true);
  };
  const failed = (job, error) => { job.status = "failed"; job.error = error; assert.equal(store.settle(job, "failed"), true); };
  let a = add("a", ID_A, 3); let b = add("b", ID_A, 3); let c = add("c", ID_A, 3);
  assert.equal(notices.length, 0); done(a); done(b); done(c);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "SFTP 批量下载已完成"); assert.equal(notices[0].level, "success");
  assert.match(notices[0].message, /成功 3 项，失败 0 项，取消 0 项/);
  assert.equal(notices[0].action.batch_summary, true); assert.equal(notices[0].action.sftp_job_id, "a");
  assert.equal(notices[0].action.can_open_file, false); assert.equal(notices[0].action.can_delete_file, false);
  done(a); failed(a, "late status must not rewrite a settled member");
  assert.equal(notices.length, 1);
  // Mixed terminal states and restart from disk: a late result is ignored by
  // the settled member, and the remaining members settle exactly once.
  b = add("b2", ID_B, 3); c = add("c2", ID_B, 3); let d = add("d2", ID_B, 3);
  done(b, path.join(temporaryRoot, "files")); failed(c, "permission denied\nsecond line"); store.settle(d, "cancelled");
  assert.equal(notices.length, 2); assert.equal(notices[1].title, "SFTP 批量下载部分完成"); assert.equal(notices[1].level, "error");
  assert.match(notices[1].message, /成功 1 项，失败 1 项，取消 1 项/);
  assert.match(notices[1].message, /未完成：c2\.txt/); assert.match(notices[1].message, /原因：permission denied second line/);
  assert.equal(notices[1].action.sftp_job_id, "b2");
  // No completion notification before every member has been registered and
  // terminal; a durable snapshot reload keeps the unfinished batch pending.
  let e = add("e", ID_A + "E", 2); done(e);
  const restarted = createDownloadNotificationBatchStore({ filePath:file, notifyEvent:event => notices.push(event) });
  assert.equal(restarted.snapshot(ID_A + "E").notified, false);
  restarted.seal(7, ID_A + "E", 2); assert.equal(notices.length, 3); assert.equal(notices[2].level, "error");
  assert.match(notices[2].message, /成功 1 项，失败 1 项，取消 0 项/);
  assert.equal(restarted.settle(e, "done"), true); assert.equal(notices.length, 3);
  // Only one store instance may write the file at a time. Continue with the
  // reloaded writer rather than letting the old in-memory snapshot overwrite it.
  store = restarted;
  // Reconcile an unsealed batch after a crash. The pending terminal state is
  // taken from the persisted job and an unavailable job counts as failed.
  const C = ID_A + "C"; add("f", C, 2); add("g", C, 2);
  const reconciled = createDownloadNotificationBatchStore({ filePath:file, notifyEvent:event => notices.push(event) });
  store = reconciled;
  reconciled.reconcile(id => id === "f" ? { status:"done", saved_path:"/saved/f" } : null);
  assert.equal(notices.length, 4); assert.equal(notices[3].title, "SFTP 批量下载部分完成");
  assert.match(notices[3].message, /成功 1 项，失败 1 项/);
  // A retry before the summary reopens the member; after the summary it is a
  // new standalone download and must never be swallowed by the old batch.
  const D = ID_A + "D"; let retry = add("retry", D, 2); let other = add("other", D, 2);
  failed(retry, "network down"); assert.equal(store.reopen(retry), true);
  assert.equal(store.snapshot(D).notified, false);
  done(retry, "/saved/retry"); done(other, "/saved/other"); assert.equal(notices.length, 5);
  assert.equal(store.reopen(retry), true); assert.equal(retry.notification_batch, undefined);
  assert.equal(store.settle(retry, "done"), false); assert.equal(notices.length, 5);
  // Silent automations do not notify, even if another member is noisy.
  const S = ID_A + "S"; add("silent-a", S, 2, { silent_notifications:true }); add("silent-b", S, 2, { silent_notifications:true });
  for (const id of ["silent-a", "silent-b"]) done({ id, connection_id:7, notification_batch:S, silent_notifications:true, delivery_mode:"browser" });
  assert.equal(notices.length, 5);
  // A desktop autosave failure is reported as failed, not as a successful file.
  const T = ID_A + "T"; const desktopBad = add("desk-bad", T, 1, { delivery_mode:"desktop" }); const deskOk = add("desk-ok", T + "O", 1, { delivery_mode:"desktop" });
  desktopBad.delivery_status = "failed"; desktopBad.delivery_error = "disk full"; done(desktopBad);
  assert.equal(notices.length, 6); assert.equal(notices[5].level, "error");
  assert.match(notices[5].message, /成功 0 项，失败 1 项/);
  assert.equal(store.snapshot(T).members["desk-bad"].status, "failed");
  fs.writeFileSync(path.join(temporaryRoot, "desk-ok.txt"), "saved");
  done(deskOk, path.join(temporaryRoot, "desk-ok.txt"));
  assert.equal(notices.length, 7); assert.equal(notices[6].level, "success");
  assert.equal(notices[6].action.can_open_directory, true);
  assert.equal(notices[6].action.can_open_file, false); assert.equal(notices[6].action.can_delete_file, false);
  // Validation and malformed inputs cannot pollute a batch.
  assert.equal(store.register(member("bad-conn"), { id:ID_A, total:2 }), false);
  assert.equal(store.register(member("bad-id"), { id:"bad", total:2 }), false);
  assert.equal(store.seal(7, ID_A, -1).ok, false); assert.equal(store.seal(99, ID_A, 1).ok, false);
  assert.equal(notices.length, 7);
  // A failed write of the summary must roll the notified flag back, and a
  // repeated terminal report (or recovery pass) retries without relabeling.
  const retryNotices = [];
  let failNotification = true;
  const retrying = createDownloadNotificationBatchStore({
    filePath:path.join(temporaryRoot, "retry-ledger.json"),
    notifyEvent:event => { if (failNotification) throw new Error("fixture notification store failure"); retryNotices.push(event); }
  });
  const retryJob = member("retry-notify", { connection_id:8 });
  assert.equal(retrying.register(retryJob, { id:ID_A + "N", total:1 }), true);
  retryJob.status = "done";
  assert.throws(() => retrying.settle(retryJob, "done"), /fixture notification store failure/);
  assert.equal(retrying.snapshot(ID_A + "N").notified, false);
  failNotification = false;
  assert.equal(retrying.settle(retryJob, "failed"), true);
  assert.equal(retryNotices.length, 1); assert.equal(retrying.snapshot(ID_A + "N").members[retryJob.id].status, "done");
  assert.equal(retrying.snapshot(ID_A + "N").notified, true);
  assert.equal(retrying.settle(retryJob, "failed"), true); assert.equal(retryNotices.length, 1);
  // Startup recovery classifies a desktop autosave failure as failed too.
  const recovery = createDownloadNotificationBatchStore({ filePath:path.join(temporaryRoot, "recovery-ledger.json"), notifyEvent:event => retryNotices.push(event) });
  const recoveryJob = member("recovery-desktop", { connection_id:8, delivery_mode:"desktop" });
  recovery.register(recoveryJob, { id:ID_B + "N", total:1 });
  recovery.reconcile(id => id === recoveryJob.id ? { status:"done", delivery_mode:"desktop", delivery_status:"failed", delivery_error:"disk full" } : null);
  assert.equal(retryNotices.at(-1).level, "error"); assert.match(retryNotices.at(-1).message, /成功 0 项，失败 1 项/);
  assert.equal(recovery.snapshot(ID_B + "N").members[recoveryJob.id].status, "failed");
  console.log("PASS batch ledger: complete/partial/failed/cancelled, autosave failure, silent, reopen and restart reconcile");
}

async function realJobsChecks(notifications) {
  const db = require(path.join(root, "dist/db.js"));
  const dbModule = require.cache[require.resolve(path.join(root, "dist/db.js"))];
  const originalConnection = dbModule.exports.getConnection;
  let connectionReads = 0, failConnectionAt = 0;
  connections = new Map([[99301, { id:99301, name:"fixture-server", ssh_host:"127.0.0.1", ssh_port:22, ssh_user:"fixture", auth_type:"password", ssh_password:"fixture", sftp_filename_encoding:"utf8" }]]);
  dbModule.exports.getConnection = id => {
    if (Number(id) === 99301) {
      connectionReads += 1;
      if (connectionReads === failConnectionAt) throw new Error("fixture connection lookup failed");
    }
    return connections.get(Number(id)) || originalConnection(id);
  };
  const sessions = require(path.join(root, "dist/sftp-session.js"));
  const sessionModule = require.cache[require.resolve(path.join(root, "dist/sftp-session.js"))];
  const originalSpawn = sessionModule.exports.spawnSftpSessionCommand;
  const originalDeliver = sessionModule.exports.deliverSftpPaths;
  const sftpModule = require(path.join(root, "dist/sftp.js"));
  const originalFileRead = sftpModule.spawnFileRead;
  const originalRename = fs.promises.rename; const originalLink = fs.promises.link; const originalCreateReadStream = fs.createReadStream;
  sessionModule.exports.spawnSftpSessionCommand = (_connection, command) => remoteChild(command);
  // Download jobs capture these helpers when the factory module is loaded.
  // Install all fakes before requiring the job facade.
  sftpModule.spawnFileRead = (connection, command) => remoteChild(command);
  sessionModule.exports.deliverSftpPaths = (_connectionId, _paths, _targetDirectory, _conflictMode, progress = {}) => new Promise((resolve, reject) => {
    const signal = progress.signal;
    const abort = () => reject(Object.assign(new Error("cancelled"), { name:"AbortError" }));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once:true });
  });
  const jobs = require(path.join(root, "dist/sftp-jobs.js"));
  const ids = [];
  const ledger = () => JSON.parse(fs.readFileSync(dataFile("sftp-download-notification-batches.json"), "utf8")).batches.find(item => item.id === currentRun);
  const remote = (name, content) => { const p = `/tmp/${name}`; payloads.get(currentRun).push({ path:p, content:Buffer.from(content) }); return p; };
  try {
    // A real browser download passes through the ledger exactly once, even if
    // its completion is delivered or polled more than once.
    currentRun = ID_A + "R"; payloads.set(currentRun, []);
    const before = notifications.listNotifications(0).length;
    const remoteA = remote("real-a.txt", "alpha"); const remoteB = remote("real-b.txt", "beta");
    const x = jobs.startDownloadJob(99301, remoteA, { deliveryMode:"browser", notificationBatch:{ id:currentRun, total:2 } });
    const y = jobs.startDownloadJob(99301, remoteB, { deliveryMode:"browser", notificationBatch:{ id:currentRun, total:2 } });
    ids.push(x.id, y.id);
    jobs.sealDownloadNotificationBatch(99301, currentRun, 2);
    await waitFor(() => [x.id, y.id].every(id => jobs.listSftpJobs().find(job => job.id === id)?.status === "done"), "real browser downloads");
    await new Promise(resolve => setTimeout(resolve, 80));
    const all = notifications.listNotifications(0);
    assert.equal(all.length, before + 1, "two real browser jobs produce one batch notification");
    const notice = all.at(-1);
    assert.equal(notice.action.batch_summary, true); assert.match(notice.message, /成功 2 项，失败 0 项，取消 0 项/);
    assert.ok([x.id, y.id].includes(notice.action.sftp_job_id));
    assert.equal(ledger().notified, true);
    // A single unbatched job retains the original one-job success notice.
    const single = jobs.startDownloadJob(99301, remote("single.txt", "one"), { deliveryMode:"browser" }); ids.push(single.id);
    await waitFor(() => jobs.listSftpJobs().find(job => job.id === single.id)?.status === "done", "single download");
    assert.equal(notifications.listNotifications(0).length, before + 2);
    assert.equal(notifications.listNotifications(0).at(-1).title, "SFTP 下载已完成");
    // Local-delivery jobs: real cancellation and failure are counted once.
    currentRun = ID_A + "L"; payloads.set(currentRun, []);
    const lx = jobs.startLocalDeliveryJob(99301, ["/tmp/lx.txt"], path.join(temporaryRoot, "local"), "rename", { deliveryMode:"download-directory", notificationBatch:{ id:currentRun, total:3 } });
    const ly = jobs.startLocalDeliveryJob(99301, ["/tmp/ly.txt"], path.join(temporaryRoot, "local"), "rename", { deliveryMode:"download-directory", notificationBatch:{ id:currentRun, total:3 } });
    const lz = jobs.startLocalDeliveryJob(99301, ["/tmp/lz.txt"], path.join(temporaryRoot, "local"), "rename", { deliveryMode:"download-directory", notificationBatch:{ id:currentRun, total:3 } });
    ids.push(lx.id, ly.id, lz.id);
    jobs.sealDownloadNotificationBatch(99301, currentRun, 3);
    for (const id of [lx.id, ly.id, lz.id]) jobs.cancelSftpJob(id);
    await waitFor(() => [lx.id, ly.id, lz.id].every(id => jobs.listSftpJobs().find(job => job.id === id)?.status === "cancelled"), "cancelled local-delivery batch");
    await new Promise(resolve => setTimeout(resolve, 80));
    const summary = notifications.listNotifications(0).at(-1);
    assert.equal(notifications.listNotifications(0).length, before + 3);
    assert.equal(summary.title, "SFTP 批量下载已取消"); assert.match(summary.message, /成功 0 项，失败 0 项，取消 3 项/);
    assert.equal(ledger().members[lx.id].status, "cancelled");
    assert.equal(ledger().notified, true);
    // The download runner resolves its connection again on start. If that
    // synchronous lookup throws, the scheduler must still settle the member.
    currentRun = ID_A + "F"; payloads.set(currentRun, []);
    const beforeFailedStart = notifications.listNotifications(0).length;
    failConnectionAt = connectionReads + 2;
    const failedStart = jobs.startDownloadJob(99301, remote("failed-start.txt", "never-read"), {
      deliveryMode:"browser", notificationBatch:{ id:currentRun, total:2 }
    });
    ids.push(failedStart.id);
    await waitFor(() => jobs.listSftpJobs().find(job => job.id === failedStart.id)?.status === "failed", "failed download start");
    assert.equal(notifications.listNotifications(0).length, beforeFailedStart, "a batch member failure is not reported on its own");
    assert.equal(ledger().members[failedStart.id].status, "failed"); assert.equal(ledger().notified, false);
    failConnectionAt = 0;
    const surviving = jobs.startDownloadJob(99301, remote("surviving.txt", "saved"), {
      deliveryMode:"browser", notificationBatch:{ id:currentRun, total:2 }
    });
    ids.push(surviving.id);
    await waitFor(() => jobs.listSftpJobs().find(job => job.id === surviving.id)?.status === "done", "second member of partially failed batch");
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(notifications.listNotifications(0).length, beforeFailedStart + 1);
    const partial = notifications.listNotifications(0).at(-1);
    assert.equal(partial.title, "SFTP 批量下载部分完成"); assert.match(partial.message, /成功 1 项，失败 1 项，取消 0 项/);
    assert.match(partial.message, /fixture connection lookup failed/); assert.equal(ledger().notified, true);
    console.log("PASS real SFTP jobs: browser aggregation, single job compatibility, cancellation and failed-start settlement");
  } finally {
    for (const id of ids) {
      try {
        if (["running", "pending"].includes(jobs.listSftpJobs().find(job => job.id === id)?.status)) jobs.cancelSftpJob(id);
      } catch {}
    }
    sessionModule.exports.spawnSftpSessionCommand = originalSpawn;
    sessionModule.exports.deliverSftpPaths = originalDeliver;
    sftpModule.spawnFileRead = originalFileRead;
    fs.promises.rename = originalRename; fs.promises.link = originalLink; fs.createReadStream = originalCreateReadStream;
    dbModule.exports.getConnection = originalConnection;
    try { db.closeDatabase(); } catch {}
  }
}

async function frontendChecks() {
  const { loadFrontendService } = require("./frontend-service-test-helper");
  const { normalizeNotificationId, newerNotificationId, compareNotificationIds } = require(path.join(root, "dist/shared/notification-id.js"));
  assert.equal(normalizeNotificationId("179999999999999991"), "179999999999999991");
  assert.notEqual("179999999999999991", String(Number("179999999999999991")));
  assert.ok(compareNotificationIds("179999999999999992", "179999999999999991") > 0);
  assert.ok(compareNotificationIds("999999999999999999999", "179999999999999999999") > 0);
  assert.equal(newerNotificationId("179999999999999991", "179999999999999990"), "179999999999999991");
  assert.equal(normalizeNotificationId("9007199254740991"), Number.MAX_SAFE_INTEGER);
  assert.equal(normalizeNotificationId("9007199254740992"), "9007199254740992");
  assert.equal(normalizeNotificationId("bad"), 0);
  // The real GET route preserves exact text beyond the safe integer boundary
  // while retaining number-shaped values for small IDs and legacy callers.
  const { handleSystemRoutes } = require(path.join(root, "dist/routes/system-routes.js"));
  const forwarded = [];
  assert.equal(await handleSystemRoutes({ method:"GET", url:"/api/notifications?since=179999999999999991&language=en-US" }, {}, "/api/notifications", {
    listNotifications: (since, language) => { forwarded.push({ since, language }); return []; },
    sendJson: () => {}
  }), true);
  assert.deepEqual(forwarded, [{ since:"179999999999999991", language:"en-US" }]);
  await handleSystemRoutes({ method:"GET", url:"/api/notifications?since=42&language=zh-CN" }, {}, "/api/notifications", {
    listNotifications: (since, language) => { forwarded.push({ since, language }); return []; },
    sendJson: () => {}
  });
  assert.deepEqual(forwarded.at(-1), { since:42, language:"zh-CN" });
  const values = new Map([["lastNotificationId", "179999999999999991"]]);
  const storage = { getItem:key => values.get(key) ?? null, setItem:(key, value) => values.set(key, value) };
  const stateModule = loadFrontendService(path.join(root, "frontend/src/features/efficiency/notification-state-service.ts"), { localStorage:storage });
  const state = stateModule.createNotificationStateService("179999999999999991");
  assert.equal(state.state.lastId, "179999999999999991");
  assert.equal(state.accept({ id:"179999999999999990" }), false);
  assert.equal(state.accept({ id:"179999999999999992" }), true);
  assert.equal(state.state.lastId, "179999999999999992");
  assert.equal(state.accept({ id:"179999999999999993" }), true);
  assert.equal(state.state.lastId, "179999999999999993");
  const received = []; const shown = [];
  const polling = loadFrontendService(path.join(root, "frontend/src/features/efficiency/notification-polling-service.ts"), {});
  const firstState = stateModule.createNotificationStateService(0);
  const pollingService = polling.createNotificationPollingService(firstState, {
    request: async () => [{ id:"179999999999999991", title:"one" }],
    language: () => "zh-CN", handle: async event => received.push(event), persist: id => storage.setItem("lastNotificationId", String(id))
  });
  await pollingService.poll(); // Initial baseline only: never replay old events.
  assert.equal(received.length, 0); assert.equal(storage.getItem("lastNotificationId"), "179999999999999991");
  assert.equal(firstState.state.cursorInitialized, true);
  const events = loadFrontendService(path.join(root, "frontend/src/features/efficiency/notification-event-service.ts"), {});
  const eventService = events.createNotificationEventService(firstState, {
    context: () => ({ notificationMode:"on" }), settleSftpJob: () => {}, refreshSftpJobs: () => {},
    refreshUpdateStatus: () => {}, notify: (text, level, options) => shown.push({ text, level, options }), showDesktopNotification: () => {}, persist: () => {}
  });
  assert.equal(await eventService.handle({ id:"179999999999999992", type:"sftp", title:"完成", message:"成功 2 项", level:"success" }), true);
  assert.equal(shown.length, 1); assert.equal(firstState.state.lastId, "179999999999999992");
  assert.equal(await eventService.handle({ id:"179999999999999992", type:"sftp", title:"重复", level:"success" }), false);
  assert.equal(shown.length, 1);
  const delivery = loadFrontendService(path.join(root, "frontend/src/features/files/sftp/browser-delivery.ts"), {});
  const toasts = [];
  const notices = delivery.createBrowserSaveNotices((message, level, options) => toasts.push({ message, level, options }), (key, params) => `${key}:${JSON.stringify(params || {})}`);
  notices.saved("x", null); assert.equal(toasts.length, 1);
  const batch = { id:ID_A, total:3 };
  notices.saved("x", batch); notices.saved("x", batch); assert.equal(toasts.length, 2);
  assert.match(toasts[1].message, /browser_saved_progress.*"completed":1,"total":3/);
  assert.equal(toasts[1].options.replaceKey, `sftp-browser-save:${ID_A}`);
  notices.saved("y", batch); notices.saved("z", batch); assert.equal(toasts.length, 4);
  assert.match(toasts[3].message, /browser_saved_batch.*"count":3/); assert.equal(toasts[3].options.replaceKey, toasts[1].options.replaceKey);
  notices.saved("again", { id:ID_A, total:1 }); assert.equal(toasts.length, 5, "invalid batch metadata falls back to one-file notice");
  const saves = [];
  const deliveryPort = { pending:new Set(["done-a", "done-b"]), save:id => saves.push(id), saved:job => notices.saved(job.id, { id:job.notification_batch, total:job.notification_batch_total }) };
  delivery.deliverCompletedDownloads([
    { id:"done-a", type:"download", status:"done", notification_batch:ID_B, notification_batch_total:2 },
    { id:"done-b", type:"download", status:"done", notification_batch:ID_B, notification_batch_total:2 }
  ], deliveryPort);
  assert.deepEqual(saves, ["done-a", "done-b"]); assert.equal(toasts.length, 7);
  assert.match(toasts[6].message, /browser_saved_batch.*"count":2/); assert.equal(deliveryPort.pending.size, 0);
  const retryPort = { pending:new Set(["retry"]), save:() => { throw new Error("blocked"); }, saved:() => { throw new Error("must not save"); } };
  delivery.deliverCompletedDownloads([{ id:"retry", type:"download", status:"done" }], retryPort);
  assert.equal(retryPort.pending.has("retry"), true, "a failed browser save remains queued for another attempt");
  const service = loadFrontendService(path.join(root, "frontend/src/features/files/sftp/sftp-download-service.ts"), {}).createSftpDownloadService();
  const requests = [], accepted = [], tracked = [], notifications = [], refreshes = { refresh:0, start:0, clear:0 };
  let queued = 0, failAt = 0, chooseMode = "separate", deliveryMode = "browser";
  const port = {
    key:"fixture", isCurrent:() => true, settings:async () => ({ delivery_mode:deliveryMode }), notice:async () => true,
    choose:async () => chooseMode, archive:async () => ({ filename:"fixture.tar.gz" }),
    notify:(mode, count, desktop) => notifications.push({ mode, count, desktop }),
    clear:() => { refreshes.clear += 1; },
    track:job => tracked.push(job),
    refresh:async () => { refreshes.refresh += 1; }, start:() => { refreshes.start += 1; },
    api:async (url, request) => {
      const body = JSON.parse(request.body || "{}"); requests.push({ url, body });
      if (url.endsWith("/seal")) return { ok:true };
      if (failAt && ++queued === failAt) throw new Error("fixture submit failure");
      if (url.endsWith("/download")) accepted.push(url);
      if (url.endsWith("/download-batch")) {
        return deliveryMode === "desktop" && chooseMode === "separate"
          ? { jobs:body.paths.map((_path, index) => ({ id:`local-${index}`, type:"local-delivery", notification_batch:body.notification_batch, notification_batch_total:body.notification_total })) }
          : { id:"archive-job", type:"download", notification_batch:body.notification_batch, notification_batch_total:body.notification_total };
      }
      return { id:`job-${requests.length}`, type:"download", notification_batch:body.notification_batch, notification_batch_total:body.notification_total };
    }
  };
  const selection = [{ path:"/tmp/a.txt", type:"file" }, { path:"/tmp/b.txt", type:"file" }, { path:"/tmp/c.txt", type:"file" }];
  assert.equal(await service.selection(port, 42, selection), true);
  const queuedDownloads = requests.filter(item => item.url.endsWith("/download"));
  assert.equal(queuedDownloads.length, 3);
  const browserBatch = queuedDownloads[0].body.notification_batch;
  assert.match(browserBatch, /^sftp-[a-f0-9]{32}$/);
  assert.ok(queuedDownloads.every(item => item.body.notification_batch === browserBatch && item.body.notification_total === 3));
  assert.deepEqual(requests.at(-1).body, { notification_batch:browserBatch, notification_total:3 });
  assert.equal(refreshes.clear, 1); assert.equal(refreshes.refresh, 1); assert.equal(refreshes.start, 1);
  // A rejected second request seals only the one job that was accepted.
  requests.length = 0; accepted.length = 0; tracked.length = 0; queued = 0; failAt = 2;
  await assert.rejects(service.selection(port, 42, selection), /fixture submit failure/);
  assert.equal(accepted.length, 1, "only the accepted job counts toward the batch total");
  assert.deepEqual(requests.at(-1).body, { notification_batch:requests[0].body.notification_batch, notification_total:1 });
  // A changed target after the first submit still closes the batch.
  requests.length = 0; queued = 0; failAt = 0; port.isCurrent = () => requests.length < 1;
  await service.selection(port, 42, selection);
  assert.equal(requests.filter(item => item.url.endsWith("/download")).length, 1);
  assert.equal(requests.at(-1).body.notification_total, 1);
  // If the first submit is rejected, seal zero accepted members; no jobs were
  // queued, so this must not create a phantom completion notice.
  requests.length = 0; queued = 0; failAt = 1; port.isCurrent = () => true;
  await assert.rejects(service.selection(port, 42, selection), /fixture submit failure/);
  assert.equal(requests.at(-1).url.endsWith("/seal"), true); assert.equal(requests.at(-1).body.notification_total, 0);
  requests.length = 0; failAt = 0; port.isCurrent = () => false;
  assert.equal(await service.selection(port, 42, selection), false); assert.equal(requests.length, 0);
  port.isCurrent = () => true; requests.length = 0; tracked.length = 0;
  deliveryMode = "desktop";
  assert.equal(await service.selection(port, 42, selection), true);
  assert.equal(requests.length, 1); assert.equal(requests[0].body.mode, "separate");
  assert.equal(requests[0].body.notification_total, 3); assert.equal(tracked.length, 3);
  assert.ok(tracked.every(job => job.notification_batch === requests[0].body.notification_batch));
  // Archive mode is one backend job and does not need a multi-download group.
  requests.length = 0; tracked.length = 0; chooseMode = "archive";
  assert.equal(await service.selection(port, 42, selection), true);
  assert.equal(requests.length, 1); assert.equal(requests[0].body.mode, "archive");
  assert.equal(requests[0].body.notification_batch, undefined); assert.equal(tracked.length, 1);
  console.log("PASS frontend cursor, large-ID dedup, browser save aggregation and selection metadata");
}

async function main() {
  const notifications = require(path.join(root, "dist/notifications.js"));
  await unitChecks(notifications);
  await routeChecks();
  await storeChecks();
  await frontendChecks();
  // Real jobs use the same temporary notification file after the unit tests.
  await realJobsChecks(notifications);
  console.log("SFTP download notification checks passed.");
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  try { fs.rmSync(temporaryRoot, { recursive:true, force:true, maxRetries:8, retryDelay:50 }); } catch {}
});
