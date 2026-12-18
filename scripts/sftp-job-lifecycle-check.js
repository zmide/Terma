const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const iconv = require("iconv-lite");
const { receiveRemotePosixCommand } = require("./remote-posix-test-helper");

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-sftp-job-lifecycle-check-"));
process.env.TERMA_DATA_DIR = path.join(temporaryRoot, "data");
process.env.TERMA_SSH_DIR = path.join(temporaryRoot, ".ssh");
fs.mkdirSync(process.env.TERMA_DATA_DIR, { recursive:true });
fs.mkdirSync(process.env.TERMA_SSH_DIR, { recursive:true });

const children = [];

function fakeRemoteChild(command) {
  const child = new EventEmitter();
  child.command = "";
  child.stdin = new PassThrough({ highWaterMark:1024 });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = (signal = "SIGTERM") => {
    if (child.killed) return true;
    child.killed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit("close", null, signal);
    setImmediate(() => child.emit("error", new Error(`late ${signal}`)));
    return true;
  };
  children.push(child);
  receiveRemotePosixCommand(command, child.stdin, script => {
    child.command = script;
    if (script.includes("wc -c")) {
      setTimeout(() => {
        if (child.killed) return;
        child.stdout.write(script.includes(".terma-upload-") || script.includes("zero.bin") ? "0" : "1048576");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      }, 40);
    }
  });
  return child;
}

function waitForJob(jobs, id, expectedStatus) {
  const deadline = Date.now() + 3000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      const job = jobs.listSftpJobs().find(item => item.id === id);
      if (job?.status === expectedStatus) return resolve(job);
      if (Date.now() >= deadline) return reject(new Error(`job ${id} did not reach ${expectedStatus}; current=${job?.status || "missing"}; commands=${children.slice(-4).map(item => item.command).join(" | ")}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

function waitForJobState(jobs, id, predicate) {
  const deadline = Date.now() + 3000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      const job = jobs.listSftpJobs().find(item => item.id === id);
      if (job && predicate(job)) return resolve(job);
      if (Date.now() >= deadline) return reject(new Error(`job ${id} did not reach the expected state; current=${job?.status || "missing"}/${job?.phase || ""}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 80));
}

async function main() {
  const db = require("../dist/db");
  const dbModule = require.cache[require.resolve("../dist/db")];
  const connection = {
    id:99104,
    name:"job-lifecycle-check",
    ssh_host:"127.0.0.1",
    ssh_port:22,
    ssh_user:"smoke",
    auth_type:"password",
    ssh_password:"smoke",
    terminal_encoding:"gb18030",
    sftp_filename_encoding:"utf8"
  };
  const targetConnection = {...connection, id:connection.id + 1, name:"job-lifecycle-target"};
  const originalGetConnection = dbModule.exports.getConnection;
  dbModule.exports.getConnection = id => Number(id) === connection.id
    ? connection
    : Number(id) === targetConnection.id
      ? targetConnection
      : originalGetConnection(id);

  const sessions = require("../dist/sftp-session");
  const sessionModule = require.cache[require.resolve("../dist/sftp-session")];
  const originalSpawn = sessionModule.exports.spawnSftpSessionCommand;
  const originalOpenSftpChannel = sessionModule.exports.openSftpChannel;
  let exclusiveChannel = null;
  sessionModule.exports.spawnSftpSessionCommand = (_connection, command) => fakeRemoteChild(command);
  sessionModule.exports.openSftpChannel = (...args) => exclusiveChannel
    ? Promise.resolve(exclusiveChannel) : originalOpenSftpChannel(...args);

  const legacyUserLocal = path.join(temporaryRoot, "legacy-user-owned.bin");
  const legacyManagedDirectory = path.join(process.env.TERMA_DATA_DIR, "uploads");
  const legacyManagedLocal = path.join(legacyManagedDirectory, "legacy-managed.bin");
  const ownedManagedLocal = path.join(legacyManagedDirectory, "owned-managed.bin");
  fs.mkdirSync(legacyManagedDirectory, {recursive:true});
  fs.writeFileSync(legacyUserLocal, Buffer.alloc(1024, 0x48));
  fs.writeFileSync(legacyManagedLocal, Buffer.alloc(1024, 0x49));
  fs.writeFileSync(ownedManagedLocal, Buffer.alloc(1024, 0x4a));
  fs.writeFileSync(path.join(process.env.TERMA_DATA_DIR, "sftp-jobs.json"), JSON.stringify({jobs:[
    {
      id:"legacy-user-owned",
      connection_id:connection.id,
      connection_name:connection.name,
      type:"upload",
      status:"running",
      phase:"uploading",
      local_path:legacyUserLocal,
      remote_path:"/tmp/legacy-user-owned.bin",
      remote_temp_path:"/tmp/.terma-upload-legacy-user-owned.part",
      created_at:Date.now() - 2
    },
    {
      id:"legacy-managed",
      connection_id:connection.id,
      connection_name:connection.name,
      type:"upload",
      status:"running",
      phase:"uploading",
      local_path:legacyManagedLocal,
      remote_path:"/tmp/legacy-managed.bin",
      remote_temp_path:"/tmp/.terma-upload-legacy-managed.part",
      created_at:Date.now() - 1
    },
    {
      id:"owned-managed",
      connection_id:connection.id,
      connection_name:connection.name,
      type:"upload",
      status:"running",
      phase:"uploading",
      local_path:ownedManagedLocal,
      local_path_owned:true,
      remote_path:"/tmp/owned-managed.bin",
      remote_temp_path:"/tmp/.terma-upload-owned-managed.part",
      created_at:Date.now()
    }
  ]}, null, 2), "utf8");

  const jobs = require("../dist/sftp-jobs");
  const notifications = require("../dist/notifications");
  const sftp = require("../dist/sftp");
  const jobIds = [];
  let finishDirectory = null;

  const restoredLegacyJobs = jobs.listSftpJobs();
  assert.equal(restoredLegacyJobs.find(item => item.id === "legacy-user-owned")?.local_path_owned, false);
  assert.equal(restoredLegacyJobs.find(item => item.id === "legacy-managed")?.local_path_owned, false);
  assert.equal(restoredLegacyJobs.find(item => item.id === "owned-managed")?.local_path_owned, true);
  assert.equal(restoredLegacyJobs.find(item => item.id === "legacy-user-owned")?.error_code, "sftp_restart_interrupted");
  assert.equal(fs.existsSync(legacyUserLocal), true, "an interrupted legacy local-file upload must preserve its source");
  assert.equal(fs.existsSync(legacyManagedLocal), true, "an unmarked legacy upload artifact must be preserved until cache cleanup can classify it");
  assert.equal(fs.existsSync(ownedManagedLocal), false, "an explicitly owned interrupted upload artifact must be cleaned");

  const uploadLocal = path.join(temporaryRoot, "upload.bin");
  const cancelledLocal = path.join(temporaryRoot, "cancelled.bin");
  const atomicLocal = path.join(temporaryRoot, "atomic.bin");
  const preservedLocal = path.join(temporaryRoot, "preserved.bin");
  const preservedCancelledLocal = path.join(temporaryRoot, "preserved-cancelled.bin");
  const silentUploadLocal = path.join(temporaryRoot, "silent-upload.bin");
  fs.writeFileSync(uploadLocal, Buffer.alloc(1024 * 1024, 0x41));
  fs.writeFileSync(cancelledLocal, Buffer.alloc(1024 * 1024, 0x42));
  fs.writeFileSync(atomicLocal, Buffer.alloc(32 * 1024, 0x45));
  fs.writeFileSync(preservedLocal, Buffer.alloc(32 * 1024, 0x46));
  fs.writeFileSync(preservedCancelledLocal, Buffer.alloc(32 * 1024, 0x47));
  fs.writeFileSync(silentUploadLocal, Buffer.alloc(32 * 1024, 0x48));

  try {
    const upload = jobs.startUploadJob(connection.id, uploadLocal, "/tmp/upload.bin", fs.statSync(uploadLocal).size);
    jobIds.push(upload.id);
    const initialUploadState = jobs.listSftpJobs().find(item => item.id === upload.id);
    assert.match(initialUploadState.remote_temp_path, /^\/tmp\/\.terma-upload-[0-9a-f-]+\.part$/i);
    assert.ok(children.at(-1).command.includes(initialUploadState.remote_temp_path), "upload bytes must target the remote temporary path");
    assert.ok(!children.at(-1).command.includes("cat > '/tmp/upload.bin'"), "upload must not truncate the final path before commit");
    assert.throws(() => jobs.deleteSftpJob(upload.id), /请先暂停或取消运行中的任务/);

    jobs.pauseSftpJob(upload.id);
    await settle();
    let paused = jobs.listSftpJobs().find(item => item.id === upload.id);
    assert.equal(paused.status, "paused");
    assert.equal(paused.error, "");
    assert.equal(paused.finished_at, null);

    jobs.resumeSftpJob(upload.id);
    await waitForJobState(jobs, upload.id, job => job.status === "running" && job.can_pause !== false);
    jobs.pauseSftpJob(upload.id);
    await settle();
    paused = jobs.listSftpJobs().find(item => item.id === upload.id);
    assert.equal(paused.status, "paused", "late resume-upload events must not replace the paused state");
    assert.equal(paused.error, "");
    jobs.deleteSftpJob(upload.id);
    assert.equal(jobs.listSftpJobs().some(item => item.id === upload.id), false);
    assert.equal(fs.existsSync(uploadLocal), false, "deleting a paused upload must remove its staged local file");

    const cancelled = jobs.startUploadJob(connection.id, cancelledLocal, "/tmp/cancelled.bin", fs.statSync(cancelledLocal).size);
    jobIds.push(cancelled.id);
    jobs.cancelSftpJob(cancelled.id);
    await settle();
    const cancelledState = jobs.listSftpJobs().find(item => item.id === cancelled.id);
    assert.equal(cancelledState.status, "cancelled", "late upload events must not replace the cancelled state");
    assert.equal(cancelledState.error, "用户已取消");
    assert.equal(cancelledState.error_code, "sftp_user_cancelled");
    assert.ok(children.some(child => child.command.includes("rm -f") && child.command.includes(cancelledState.remote_temp_path)), "cancel must clean the remote temporary upload");
    jobs.deleteSftpJob(cancelled.id);

    const atomic = jobs.startUploadJob(connection.id, atomicLocal, "/tmp/atomic.bin", fs.statSync(atomicLocal).size);
    jobIds.push(atomic.id);
    const writeChild = children.at(-1);
    const uploadedChunks = [];
    writeChild.stdin.on("data", chunk => uploadedChunks.push(Buffer.from(chunk)));
    writeChild.stdin.resume();
    await new Promise(resolve => writeChild.stdin.once("finish", resolve));
    assert.deepEqual(Buffer.concat(uploadedChunks), fs.readFileSync(atomicLocal), "the upload must deliver every byte before committing");
    writeChild.stdout.end();
    writeChild.stderr.end();
    writeChild.emit("close", 0, null);
    await new Promise(resolve => setImmediate(resolve));
    const committing = jobs.listSftpJobs().find(item => item.id === atomic.id);
    assert.equal(committing.phase, "committing");
    const commitChild = children.at(-1);
    assert.ok(commitChild.command.includes("mv -f --"), "completed overwrite upload must atomically replace the final path");
    assert.ok(commitChild.command.includes(committing.remote_temp_path));
    assert.ok(commitChild.command.includes("/tmp/atomic.bin"));
    let directorySignal;
    let directoryReady;
    const directoryStarted = new Promise(resolve => { directoryReady = resolve; });
    const directoryRequest = sftp.__loadDirectorySnapshot(connection.id, "/tmp", false, true, (_id, remotePath, signal) => new Promise((resolve, reject) => {
      directorySignal = signal;
      const abort = () => reject(Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"}));
      finishDirectory = () => {
        signal.removeEventListener("abort", abort);
        resolve({path:remotePath, entries:[]});
      };
      signal.addEventListener("abort", abort, {once:true});
      directoryReady();
    }));
    directoryRequest.catch(() => {});
    await directoryStarted;
    commitChild.stdout.end();
    commitChild.stderr.end();
    commitChild.emit("close", 0, null);
    const atomicDone = await waitForJob(jobs, atomic.id, "done");
    assert.equal(atomicDone.progress, 100);
    assert.equal(atomicDone.transferred, atomicDone.size);
    assert.equal(atomicDone.error, "");
    assert.equal(directorySignal.aborted, false, "successful upload completion must not abort an active directory refresh");
    const freshDirectory = await sftp.__loadDirectorySnapshot(connection.id, "/tmp", false, false, async () => ({
      path:"/tmp", entries:[{name:"atomic.bin", type:"file", size:Buffer.concat(uploadedChunks).length}]
    }));
    assert.deepEqual(freshDirectory.entries.map(entry => entry.name), ["atomic.bin"], "upload completion must force a fresh directory read");
    finishDirectory();
    await assert.doesNotReject(directoryRequest, "an upload must not appear to fail because a simultaneous directory refresh was cancelled");
    assert.deepEqual(sftp.__cachedDirectorySnapshot(connection.id, "/tmp")?.entries.map(entry => entry.name), ["atomic.bin"],
      "a directory read started before upload completion must not replace the new file listing");
    finishDirectory = null;
    sftp.invalidateRemoteDirectoryCache(connection.id);
    jobs.deleteSftpJob(atomic.id);

    const preserved = jobs.startUploadJob(connection.id, preservedLocal, "/tmp/preserved.bin", fs.statSync(preservedLocal).size, {ownsLocalPath:false});
    jobIds.push(preserved.id);
    const preservedState = jobs.listSftpJobs().find(item => item.id === preserved.id);
    assert.equal(preservedState.local_path_owned, false);
    const preservedWriteChild = children.at(-1);
    preservedWriteChild.stdin.resume();
    await new Promise(resolve => preservedWriteChild.stdin.once("finish", resolve));
    preservedWriteChild.stdout.end();
    preservedWriteChild.stderr.end();
    preservedWriteChild.emit("close", 0, null);
    await new Promise(resolve => setImmediate(resolve));
    const preservedCommitChild = children.at(-1);
    preservedCommitChild.stdout.end();
    preservedCommitChild.stderr.end();
    preservedCommitChild.emit("close", 0, null);
    await waitForJob(jobs, preserved.id, "done");
    assert.equal(fs.existsSync(preservedLocal), true, "a user-owned upload source must remain after completion");
    jobs.deleteSftpJob(preserved.id);
    assert.equal(fs.existsSync(preservedLocal), true, "deleting a completed upload task must not remove a user-owned source");

    const preservedCancelled = jobs.startUploadJob(connection.id, preservedCancelledLocal, "/tmp/preserved-cancelled.bin", fs.statSync(preservedCancelledLocal).size, {ownsLocalPath:false});
    jobIds.push(preservedCancelled.id);
    jobs.cancelSftpJob(preservedCancelled.id);
    await settle();
    assert.equal(fs.existsSync(preservedCancelledLocal), true, "cancelling an upload must not remove a user-owned source");
    jobs.deleteSftpJob(preservedCancelled.id);
    assert.equal(fs.existsSync(preservedCancelledLocal), true, "deleting a cancelled upload task must not remove a user-owned source");

    const notificationsBeforeSilentJobs = notifications.listNotifications(0).length;
    const silentUpload = jobs.startUploadJob(connection.id, silentUploadLocal, "/tmp/silent-upload.bin", fs.statSync(silentUploadLocal).size, {ownsLocalPath:false,silentNotifications:true,internalAutomation:true});
    jobIds.push(silentUpload.id);
    assert.equal(jobs.listSftpJobs().some(item => item.id === silentUpload.id), false, "an internal automation upload must stay out of the generic task center");
    const silentUploadChild = children.at(-1);
    silentUploadChild.stdin.resume();
    await new Promise(resolve => silentUploadChild.stdin.once("finish", resolve));
    silentUploadChild.stdout.end();
    silentUploadChild.stderr.end();
    silentUploadChild.emit("close", 0, null);
    await new Promise(resolve => setImmediate(resolve));
    const silentUploadCommitChild = children.at(-1);
    silentUploadCommitChild.stdout.end();
    silentUploadCommitChild.stderr.end();
    silentUploadCommitChild.emit("close", 0, null);
    const silentUploadDone = await jobs.waitForSftpJob(silentUpload.id);
    assert.equal(silentUploadDone.status, "done");
    assert.ok(Number(silentUploadDone.finished_at) > 0, "silent uploads must still persist their completion time");
    assert.equal(silentUploadDone.can_pause, false);
    assert.equal(notifications.listNotifications(0).length, notificationsBeforeSilentJobs, "an automation upload must not emit a per-file notification");
    jobs.deleteSftpJob(silentUpload.id);

    const zeroDirectory = path.join(temporaryRoot, "zero-download");
    const silentZeroDownload = jobs.startDownloadJob(connection.id, "/tmp/zero.bin", {deliveryMode:"desktop",autoSaveDirectory:zeroDirectory,silentNotifications:true,internalAutomation:true});
    jobIds.push(silentZeroDownload.id);
    assert.equal(jobs.listSftpJobs().some(item => item.id === silentZeroDownload.id), false, "an internal automation download must stay out of the generic task center");
    const zeroDownloadDone = await jobs.waitForSftpJob(silentZeroDownload.id);
    assert.equal(zeroDownloadDone.status, "done");
    assert.ok(zeroDownloadDone.saved_path && fs.existsSync(zeroDownloadDone.saved_path), "a zero-byte automation download must create its local file");
    assert.equal(fs.statSync(zeroDownloadDone.saved_path).size, 0);
    assert.equal(notifications.listNotifications(0).length, notificationsBeforeSilentJobs, "an automation download must not emit a per-file notification");
    jobs.deleteSftpJob(silentZeroDownload.id);

    const receivedPayload = Buffer.alloc(384 * 1024, 0x43);
    const receiving = jobs.startUploadReceiveJob(connection.id, "/tmp/received.bin", "received.bin", receivedPayload.length);
    jobIds.push(receiving.id);
    const receiveRequest = new PassThrough();
    receiveRequest.headers = {"content-length":String(receivedPayload.length)};
    const receiveResultPromise = jobs.receiveUploadJobContent(receiving.id, receiveRequest);
    receiveRequest.end(receivedPayload);
    const receivedResult = await receiveResultPromise;
    assert.equal(receivedResult.id, receiving.id, "receiving and remote upload must retain one job id");
    assert.equal(receivedResult.phase, "uploading");
    const receivedState = jobs.listSftpJobs().find(item => item.id === receiving.id);
    assert.equal(receivedState.received_bytes, receivedPayload.length);
    assert.equal(receivedState.progress, 50, "two-stage uploads must continue at 50% instead of resetting to zero");
    assert.equal(receivedState.progress_known, true);
    assert.equal(receivedState.staged_complete, true);
    assert.equal(receivedState.can_pause, true);
    assert.equal(fs.statSync(receivedState.local_path).size, receivedPayload.length);
    jobs.pauseSftpJob(receiving.id);
    jobs.deleteSftpJob(receiving.id);

    const partialPayload = Buffer.alloc(128 * 1024, 0x44);
    const cancelledReceive = jobs.startUploadReceiveJob(connection.id, "/tmp/cancel-receive.bin", "cancel-receive.bin", receivedPayload.length);
    jobIds.push(cancelledReceive.id);
    const cancelledRequest = new PassThrough();
    cancelledRequest.headers = {"content-length":String(receivedPayload.length)};
    const cancelledReceivePromise = jobs.receiveUploadJobContent(cancelledReceive.id, cancelledRequest);
    const cancelledReceiveAssertion = assert.rejects(cancelledReceivePromise, error => error?.code === "SFTP_UPLOAD_CANCELLED");
    cancelledRequest.write(partialPayload);
    await new Promise(resolve => setTimeout(resolve, 20));
    const cancelledReceivePath = jobs.listSftpJobs().find(item => item.id === cancelledReceive.id).local_path;
    jobs.cancelSftpJob(cancelledReceive.id);
    await cancelledReceiveAssertion;
    assert.equal(cancelledRequest.destroyed, true, "cancelling a receiving upload must terminate its request stream");
    assert.equal(fs.existsSync(cancelledReceivePath), false, "cancelling a receiving upload must delete its staged file");
    assert.equal(jobs.listSftpJobs().find(item => item.id === cancelledReceive.id).status, "cancelled");
    jobs.deleteSftpJob(cancelledReceive.id);

    const incomplete = jobs.startUploadReceiveJob(connection.id, "/tmp/incomplete.bin", "incomplete.bin", receivedPayload.length);
    jobIds.push(incomplete.id);
    const incompleteRequest = new PassThrough();
    incompleteRequest.headers = {"content-length":String(receivedPayload.length)};
    const incompletePromise = jobs.receiveUploadJobContent(incomplete.id, incompleteRequest);
    incompleteRequest.end(partialPayload);
    await assert.rejects(incompletePromise, /文件接收不完整/);
    const incompleteState = jobs.listSftpJobs().find(item => item.id === incomplete.id);
    assert.equal(incompleteState.status, "failed");
    assert.equal(incompleteState.error_code, "sftp_upload_receive_incomplete");
    assert.deepEqual(incompleteState.error_params, {expected:receivedPayload.length, actual:partialPayload.length});
    assert.equal(incompleteState.can_resume, false, "an incomplete receiving-stage upload must not be resumable");
    assert.equal(fs.existsSync(incompleteState.local_path), false);
    jobs.deleteSftpJob(incomplete.id);

    const pending = jobs.startDownloadJob(connection.id, "/tmp/pending.bin", { deliveryMode:"browser" });
    jobIds.push(pending.id);
    assert.throws(() => jobs.deleteSftpJob(pending.id), /请先暂停或取消运行中的任务/);
    await waitForJobState(jobs, pending.id, job => job.status === "running" && job.can_pause === false);
    assert.throws(() => jobs.pauseSftpJob(pending.id), /当前阶段暂不能暂停/);
    await waitForJobState(jobs, pending.id, job => job.status === "running" && job.can_pause === true);
    jobs.pauseSftpJob(pending.id);
    await settle();
    const pendingPaused = jobs.listSftpJobs().find(item => item.id === pending.id);
    assert.equal(pendingPaused.status, "paused", "a pending download must not start after it has been paused");
    jobs.deleteSftpJob(pending.id);

    const download = jobs.startDownloadJob(connection.id, "/tmp/download.bin", { deliveryMode:"browser" });
    jobIds.push(download.id);
    await waitForJobState(jobs, download.id, job => job.status === "running" && job.can_pause === true);
    jobs.pauseSftpJob(download.id);
    await settle();
    const pausedDownload = jobs.listSftpJobs().find(item => item.id === download.id);
    assert.equal(pausedDownload.status, "paused", "late download events must not replace the paused state");
    assert.equal(pausedDownload.error, "");
    const downloadArtifact = pausedDownload.temp_path;
    jobs.deleteSftpJob(download.id);
    assert.equal(jobs.listSftpJobs().some(item => item.id === download.id), false);
    assert.equal(fs.existsSync(downloadArtifact), false, "deleting a paused download must remove its cached file");

    const copy = jobs.copyJob(connection.id, ["/tmp/copy-a", "/tmp/copy-b"], "/tmp/target");
    jobIds.push(copy.id);
    const copyChild = children.at(-1);
    const marker = copyChild.command.match(/(__TERMA_JOB_[a-f0-9]+__:)/i)?.[1];
    assert.ok(marker, "copy jobs must include a private progress marker");
    copyChild.stdout.write(`${marker}1\n`);
    await new Promise(resolve => setImmediate(resolve));
    const partialCopy = jobs.listSftpJobs().find(item => item.id === copy.id);
    assert.equal(partialCopy.progress_unit, "items");
    assert.equal(partialCopy.transferred, 1);
    assert.equal(partialCopy.size, 2);
    assert.equal(partialCopy.progress, 50);
    copyChild.stdout.end(`${marker}2\n`);
    copyChild.stderr.end();
    copyChild.emit("close", 0, null);
    await waitForJob(jobs, copy.id, "done");
    jobs.deleteSftpJob(copy.id);

    const extract = jobs.extractJob(connection.id, "/tmp/eclipse.tar.gz", "/tmp/eclipse", {overwrite:false});
    jobIds.push(extract.id);
    const extractChild = children.at(-1);
    extractChild.stderr.end(iconv.encode("tar: /tmp/eclipse/configuration.xml: 无法打开：文件已存在\n", "gb18030"));
    extractChild.stdout.end();
    await new Promise(resolve => setImmediate(resolve));
    extractChild.emit("close", 2, null);
    const failedExtract = await waitForJob(jobs, extract.id, "failed");
    assert.match(failedExtract.error, /无法打开：文件已存在/);
    assert.doesNotMatch(failedExtract.error, /�/);
    jobs.deleteSftpJob(extract.id);

    assert.throws(() => jobs.crossCopyJob(
      connection.id,
      connection.id,
      ["/tmp/source-dir"],
      "/tmp/source-dir/nested",
      "error",
      [{path:"/tmp/source-dir", type:"directory", size:0, metadataKnown:false}]
    ), /自身或其子目录/);
    assert.throws(() => jobs.crossCopyJob(
      connection.id,
      connection.id,
      ["/tmp/same-host.bin"],
      "/tmp",
      "overwrite"
    ), /覆盖自身/);

    const failures = notifications.listNotifications(0).filter(item => /SFTP (上传|下载)失败/.test(String(item.title || "")));
    assert.deepEqual(failures, [], "pause and cancel must not emit transfer-failure notifications");
    for (const fault of ["success", "empty", "existing", "race", "size", "cancel"]) {
      const payload = fault === "empty" ? Buffer.alloc(0) : Buffer.from("exclusive upload 中文");
      let renamed = false, ended = false, destinationExists = fault === "existing", resumeStat;
      exclusiveChannel = {
        lstat(remotePath, done) {
          if (remotePath.endsWith(".part")) {
            const respond = () => done(null, {size:payload.length - (fault === "size" ? 1 : 0), isFile:() => true});
            if (fault === "cancel") resumeStat = respond; else respond();
          } else done(destinationExists ? null : Object.assign(new Error("missing"), {code:2}));
        },
        rename(from, to, done) {
          assert.match(from, /\.terma-upload-[a-f0-9-]+\.part$/);
          assert.equal(to, "/tmp/exclusive.bin");
          if (fault === "race") {
            destinationExists = true;
            done(new Error("destination appeared"));
          } else { renamed = true; done(); }
        },
        end() { ended = true; }
      };
      const started = jobs.startUploadReceiveJob(connection.id, "/tmp/exclusive.bin", "exclusive.bin", payload.length,
        {exclusiveCreate:true, conflict:"overwrite"});
      jobIds.push(started.id);
      const request = new PassThrough(); request.headers = {"content-length":String(payload.length)};
      const receiving = jobs.receiveUploadJobContent(started.id, request); request.end(payload); await receiving;
      const child = children.at(-1); child.stdin.resume();
      if (!child.stdin.writableFinished) await new Promise(resolve => child.stdin.once("finish", resolve));
      child.stdout.end(); child.stderr.end(); child.emit("close", 0, null);
      if (fault === "cancel") {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof resumeStat, "function");
        const cancelled = jobs.cancelSftpJob(started.id);
        assert.equal(cancelled.status, "running", "an in-flight atomic commit cannot promise cancellation");
        assert.equal(cancelled.phase, "committing");
        resumeStat();
      }
      await waitForJob(jobs, started.id, ["success", "empty", "cancel"].includes(fault) ? "done" : "failed");
      assert.equal(renamed, ["success", "empty", "cancel"].includes(fault), "exclusive commits must preserve competing targets and reject stale data");
      assert.equal(ended, true, "exclusive commit channel must close on every outcome");
      jobs.deleteSftpJob(started.id);
    }
    exclusiveChannel = null;
    console.log("SFTP job lifecycle check passed.");
  } finally {
    finishDirectory?.();
    sessionModule.exports.spawnSftpSessionCommand = originalSpawn;
    sessionModule.exports.openSftpChannel = originalOpenSftpChannel;
    for (const id of jobIds) {
      try {
        const current = jobs.listSftpJobs().find(item => item.id === id);
        if (current && ["running", "pending", "paused"].includes(current.status)) jobs.cancelSftpJob(id);
      } catch {}
      try { jobs.deleteSftpJob(id); } catch {}
    }
    for (const child of children) {
      try { child.kill("SIGTERM"); } catch {}
    }
    try { db.closeDatabase(); } catch {}
    try { fs.rmSync(temporaryRoot, { recursive:true, force:true }); } catch {}
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
