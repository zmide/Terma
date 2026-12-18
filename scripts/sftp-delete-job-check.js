const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Server } = require("ssh2");
const { decodeRemotePosixCommand } = require("./remote-posix-test-helper");

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-sftp-delete-job-check-"));
process.env.TERMA_DATA_DIR = path.join(temporaryRoot, "data");
process.env.TERMA_SSH_DIR = path.join(temporaryRoot, ".ssh");
fs.mkdirSync(process.env.TERMA_DATA_DIR, { recursive:true });
fs.mkdirSync(process.env.TERMA_SSH_DIR, { recursive:true });
const { trustTestHost } = require("./ssh-host-trust-test-helper");

const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength:2048 });
const hostKey = privateKey.export({ type:"pkcs1", format:"pem" });
const commands = [];
const sshServer = new Server({ hostKeys:[hostKey] }, client => {
  client.on("authentication", context => context.accept());
  client.on("ready", () => client.on("session", accept => {
    const session = accept();
    session.on("exec", (acceptExec, _reject, info) => {
      const stream = acceptExec();
      const command = decodeRemotePosixCommand(info?.command);
      const markers = [...new Set(command.match(/__TERMA_DELETE_[0-9a-f]{24}__:\d+/g) || [])];
      commands.push(command);
      let index = 0;
      const sendNext = () => {
        if (index >= markers.length) {
          if (command.includes("cancel-me")) return;
          if (command.includes("fail-me")) {
            stream.stderr.write("simulated delete failure");
            stream.exit(1);
          } else {
            stream.exit(0);
          }
          stream.end();
          return;
        }
        if (command.includes("fail-me") && index >= 1) {
          stream.stderr.write("simulated delete failure");
          stream.exit(1);
          stream.end();
          return;
        }
        if (command.includes("cancel-me") && index >= 1) return;
        const marker = `${markers[index]}\n`;
        index += 1;
        try {
          stream.write(marker.slice(0, 11));
          setImmediate(() => {
            try { stream.write(marker.slice(11)); } catch {}
            setImmediate(sendNext);
          });
        } catch {}
      };
      sendNext();
    });
  }));
});

function listen() {
  return new Promise((resolve, reject) => sshServer.listen(0, "127.0.0.1", error => error ? reject(error) : resolve()));
}

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForJob(jobs, id, expectedStatus) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const job = jobs.listSftpJobs().find(item => item.id === id);
    if (job?.status === expectedStatus) return job;
    if (job && ["done", "failed", "cancelled"].includes(job.status) && job.status !== expectedStatus) {
      throw new Error(`delete job reached ${job.status}, expected ${expectedStatus}: ${job.error || job.stderr || ""}`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`delete job did not reach ${expectedStatus}`);
}

async function waitForProgress(jobs, id, completedItems) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const job = jobs.listSftpJobs().find(item => item.id === id);
    if (Number(job?.completed_items || 0) >= completedItems) return job;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`delete job did not reach ${completedItems} completed items`);
}

async function main() {
  await listen();
  const db = require("../dist/db");
  const dbModule = require.cache[require.resolve("../dist/db")];
  const connection = {
    id:99103,
    name:"delete-job-check",
    ssh_host:"127.0.0.1",
    ssh_port:sshServer.address().port,
    ssh_user:"smoke",
    auth_type:"password",
    ssh_password:"smoke",
    sftp_filename_encoding:"utf8"
  };
  const originalGetConnection = dbModule.exports.getConnection;
  dbModule.exports.getConnection = id => Number(id) === connection.id ? connection : originalGetConnection(id);
  await trustTestHost(connection);
  const sessions = require("../dist/sftp-session");
  const originalReadDirectory = sessions.readSftpDirectory;
  let readDirectory = null;
  let finishDirectory = null;
  sessions.readSftpDirectory = (...args) => readDirectory ? readDirectory(...args) : originalReadDirectory(...args);
  const jobs = require("../dist/sftp-jobs");
  const jobIds = [];
  let appServer = null;
  try {
    assert.throws(
      () => jobs.__buildDeleteJobRequest(connection, ["/"], false),
      /根目录或当前目录/,
      "background deletion must reject the remote root"
    );
    const deduplicated = jobs.__buildDeleteJobRequest(connection, ["/tmp/a.txt", "/tmp/a.txt"], false);
    assert.equal(deduplicated.item_count, 1, "duplicate paths must only produce one delete step");
    const windowsLookingName = jobs.__buildDeleteJobRequest(connection, ["/tmp/D:\\workplace\\autoGraphOriginfile"], false);
    assert.equal(windowsLookingName.paths[0], "/tmp/D:\\workplace\\autoGraphOriginfile", "backslashes in a remote filename must be preserved");
    assert.match(windowsLookingName.command, /D:\\workplace\\autoGraphOriginfile/);
    assert.match(windowsLookingName.command, /远程项目删除后仍存在/);

    const recycledStart = jobs.deletePathsJob(connection.id, ["/tmp/回收 one.txt", "/tmp/recycle-two"], true);
    jobIds.push(recycledStart.id);
    assert.deepEqual(
      {status:recycledStart.status, type:recycledStart.type, recycled:recycledStart.recycled, item_count:recycledStart.item_count, progress_unit:recycledStart.progress_unit},
      {status:"running", type:"delete", recycled:true, item_count:2, progress_unit:"items"}
    );
    const recycled = await waitForJob(jobs, recycledStart.id, "done");
    assert.equal(recycled.completed_items, 2);
    assert.equal(recycled.transferred, 2);
    assert.equal(recycled.size, 2);
    assert.equal(recycled.progress, 100);
    const recycleCommand = commands.find(command => command.includes(".terma-recycle-bin"));
    assert.ok(recycleCommand, "recycle-enabled jobs must write to the Terma recycle directory");
    assert.equal(recycleCommand.includes(".tunneldesk-recycle-bin"), false);
    assert.match(recycleCommand, new RegExp(Buffer.from("/tmp/回收 one.txt", "utf8").toString("base64")));
    const recycleIds = [...recycleCommand.matchAll(/items\/([a-z0-9-]{8,80})/g)].map(match => match[1]);
    assert.equal(new Set(recycleIds).size, 2, "each recycled path must keep an independent recycle item");

    const permanentStart = jobs.deletePathsJob(connection.id, "/tmp/one's file.txt", false);
    jobIds.push(permanentStart.id);
    const permanent = await waitForJob(jobs, permanentStart.id, "done");
    assert.equal(permanent.item_count, 1, "the legacy single-path contract must remain supported");
    const permanentCommand = commands.find(command => command.includes("one") && command.includes("rm -rf --"));
    assert.ok(permanentCommand);
    assert.equal(permanentCommand.includes(".terma-recycle-bin"), false);
    assert.equal(permanentCommand.includes(".tunneldesk-recycle-bin"), false);

    const largePaths = Array.from({length:200}, (_, index) =>
      `/tmp/batch-${String(index).padStart(3, "0")}-${"x".repeat(105)}.txt`
    );
    const largeRequest = jobs.__buildDeleteJobRequest(connection, largePaths, false);
    assert.ok(largeRequest.commands.length > 1, "large delete selections must be split into multiple commands");
    for (const command of largeRequest.commands) {
      assert.ok(Buffer.byteLength(command, "utf8") <= 24 * 1024, "each delete command must stay below the remote argument limit");
    }
    const largeCommandStart = commands.length;
    const largeStart = jobs.deletePathsJob(connection.id, largePaths, false);
    jobIds.push(largeStart.id);
    const large = await waitForJob(jobs, largeStart.id, "done");
    assert.equal(large.item_count, largePaths.length);
    assert.equal(large.completed_items, largePaths.length);
    assert.equal(large.progress, 100);
    assert.equal(commands.length - largeCommandStart, largeRequest.commands.length, "each split delete batch must execute exactly once");

    const failedStart = jobs.deletePathsJob(connection.id, ["/tmp/first.txt", "/tmp/fail-me.txt"], false);
    jobIds.push(failedStart.id);
    const failed = await waitForJob(jobs, failedStart.id, "failed");
    assert.equal(failed.completed_items, 1, "a failed batch must retain understandable item progress");
    assert.equal(failed.progress, 50);
    assert.match(failed.error, /simulated delete failure/);

    const cancelledStart = jobs.deletePathsJob(connection.id, ["/tmp/before-cancel.txt", "/tmp/cancel-me.txt"], false);
    jobIds.push(cancelledStart.id);
    await waitForProgress(jobs, cancelledStart.id, 1);
    jobs.cancelSftpJob(cancelledStart.id);
    const cancelled = await waitForJob(jobs, cancelledStart.id, "cancelled");
    assert.equal(cancelled.completed_items, 1);
    assert.equal(cancelled.progress, 50);

    const serverModule = require("../dist/server");
    const port = await availablePort();
    appServer = serverModule.startServer(
      serverModule.parseArgs(["--host", "127.0.0.1", "--port", String(port)]),
      {exitOnShutdown:false}
    );
    await appServer.ready;
    const baseUrl = `http://127.0.0.1:${port}`;
    const legacyResponse = await fetch(`${baseUrl}/api/connections/${connection.id}/sftp/delete`, {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({path:"/tmp/api-legacy-path.txt"})
    });
    const legacyBody = await legacyResponse.json();
    assert.equal(legacyResponse.status, 202, JSON.stringify(legacyBody));
    assert.equal(legacyBody.item_count, 1);
    assert.equal(legacyBody.recycled, false);
    jobIds.push(legacyBody.id);
    await waitForJob(jobs, legacyBody.id, "done");

    let directorySignal;
    const directoryStarted = new Promise(started => {
      readDirectory = (_id, remotePath, options) => new Promise((resolve, reject) => {
        directorySignal = options.signal;
        const abort = () => reject(Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"}));
        finishDirectory = () => {
          directorySignal.removeEventListener("abort", abort);
          resolve({path:remotePath, entries:[{filename:"delete-me.txt", attrs:{mode:0o100644}}]});
        };
        directorySignal.addEventListener("abort", abort, {once:true});
        started();
      });
    });
    const listingUrl = `${baseUrl}/api/connections/${connection.id}/sftp?path=/tmp/delete-refresh-check`;
    const pendingListing = fetch(listingUrl, {signal:AbortSignal.timeout(10000)});
    await Promise.race([
      directoryStarted,
      pendingListing.then(response => assert.fail(`directory request completed before reading: ${response.status}`))
    ]);
    const concurrentDelete = await fetch(`${baseUrl}/api/connections/${connection.id}/sftp/delete`, {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({path:"/tmp/delete-refresh-check/delete-me.txt"})
    });
    const concurrentBody = await concurrentDelete.json();
    assert.equal(concurrentDelete.status, 202, JSON.stringify(concurrentBody));
    jobIds.push(concurrentBody.id);
    await waitForJob(jobs, concurrentBody.id, "done");
    assert.equal(directorySignal.aborted, false, "starting and finishing deletion must not abort an active directory response");
    finishDirectory();
    readDirectory = async (_id, remotePath) => ({path:remotePath, entries:[]});
    const listingResponse = await pendingListing;
    assert.equal(listingResponse.status, 200, JSON.stringify(await listingResponse.json()));
    const freshListing = await fetch(listingUrl);
    const freshBody = await freshListing.json();
    assert.equal(freshListing.status, 200, JSON.stringify(freshBody));
    assert.equal(freshBody.entries.length, 0, "the invalidated read must not cache the deleted file");
    readDirectory = null;

    fs.writeFileSync(
      path.join(process.env.TERMA_DATA_DIR, "runtime-settings.json"),
      JSON.stringify({listen_hosts:["127.0.0.1"], listen_port:port, sftp_recycle_bin_enabled:true}),
      "utf8"
    );
    const batchResponse = await fetch(`${baseUrl}/api/connections/${connection.id}/sftp/delete`, {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({paths:["/tmp/api-batch-one.txt", "/tmp/api-batch-two.txt"]})
    });
    const batchBody = await batchResponse.json();
    assert.equal(batchResponse.status, 202, JSON.stringify(batchBody));
    assert.equal(batchBody.item_count, 2);
    assert.equal(batchBody.recycled, true);
    jobIds.push(batchBody.id);
    await waitForJob(jobs, batchBody.id, "done");

    console.log("SFTP delete background job check passed.");
  } finally {
    finishDirectory?.();
    sessions.readSftpDirectory = originalReadDirectory;
    try { await appServer?.shutdown(); } catch {}
    for (const id of jobIds) {
      try {
        const current = jobs.listSftpJobs().find(item => item.id === id);
        if (current && ["running", "pending", "paused"].includes(current.status)) jobs.cancelSftpJob(id);
      } catch {}
      try { jobs.deleteSftpJob(id); } catch {}
    }
    sessions.closeAllSftpSessions();
    try { db.closeDatabase(); } catch {}
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await new Promise(resolve => sshServer.close(() => resolve()));
  try { fs.rmSync(temporaryRoot, {recursive:true, force:true}); } catch {}
});
