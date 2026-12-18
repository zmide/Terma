"use strict";

// Uses the installed APK's production SFTP API against an authorized server.
// The host connection verifies the existing known_hosts entry and independently
// checks results. Only this run's unique remote directory and objects are removed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createHash, randomUUID} = require("node:crypto");
const {Client} = require("ssh2");
const {openDevTools, device, delay} = require("./check-runtime.cjs");

const host = process.env.TERMA_TEST_SSH_HOST || "192.168.31.76";
assert.ok(["192.168.31.76", "192.168.31.77", "192.168.31.109"].includes(host));
const sessionBackend = process.argv.find(value => value.startsWith("--session-backend="))?.split("=")[1] || "tmux";
assert.ok(["tmux", "screen"].includes(sessionBackend));
const username = host.endsWith(".109") ? "junruo" : "root";
const privateKeyFile = path.join(os.homedir(), ".ssh", "id_rsa_junruo");
const knownKeys = fs.readFileSync(path.join(os.homedir(), ".ssh", "known_hosts"), "utf8")
  .split(/\r?\n/).map(line => line.split(/\s+/))
  .filter(fields => fields[0]?.split(",").includes(host)).map(fields => fields[2]);
assert.ok(knownKeys.length, "A previously verified SSH host key is required");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const fingerprint = key => "SHA256:" + createHash("sha256")
  .update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "");
const trustedFingerprints = knownKeys.map(fingerprint);
const prefix = "android_sftp_" + randomUUID().replaceAll("-", "");
const remoteRoot = "/tmp/.terma-test-" + randomUUID();
const client = new Client();
const jobs = new Set();
let cdp, sftp, connectionId, keyPath, trustId, originalSettings, originalStorage;

const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
  method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${
    body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))
  }}).then(async r=>({status:r.status,data:await r.json()}))`);
const endpoint = action => `/api/connections/${connectionId}/sftp${action ? "/" + action : ""}`;
const call = async (action, method = "GET", body, status = 200) => {
  const result = await api(endpoint(action), method, body);
  assert.equal(result.status, status, `${method} SFTP ${action}: ${result.data?.error_code || result.data?.code || result.status}`);
  return result.data;
};
const remote = (method, ...args) => new Promise((resolve, reject) =>
  sftp[method](...args, (error, value) => error ? reject(error) : resolve(value)));

async function waitJob(started) {
  assert.ok(started?.id); jobs.add(started.id);
  for (let attempt = 0; attempt < 800; attempt++) {
    const job = (await api("/api/sftp/jobs")).data.find(item => item.id === started.id);
    assert.ok(job, "APK lost a tracked SFTP task");
    if (job.status === "done") return job;
    assert.ok(!["failed", "cancelled"].includes(job.status),
      `SFTP ${job.type}: ${job.error || job.stderr || job.status}`);
    await delay(150);
  }
  throw new Error("APK SFTP task timed out");
}

async function receiveUpload(directory, filename, bytes, conflict = "error", exclusive = false) {
  const started = await call("upload-job", "POST", {
    path:directory, filename, size:bytes.length, conflict, exclusive
  }, 201);
  jobs.add(started.id);
  const received = await cdp.evaluate(`fetch('/api/sftp/jobs/'+${JSON.stringify(started.id)}+'/content',{
    method:'PUT',body:Uint8Array.from(atob(${JSON.stringify(bytes.toString("base64"))}),c=>c.charCodeAt(0))
  }).then(async r=>({status:r.status,data:await r.json()}))`);
  assert.equal(received.status, 202);
  await waitJob(started);
  return started;
}

async function fetchDigest(route, range) {
  return cdp.evaluate(`(async()=>{
    const r=await fetch(${JSON.stringify(route)},${range ? JSON.stringify({headers:{Range:range}}) : "{}"});
    const bytes=await r.arrayBuffer();
    const hash=await crypto.subtle.digest('SHA-256',bytes);
    return {status:r.status,size:bytes.byteLength,hash:Array.from(new Uint8Array(hash))
      .map(v=>v.toString(16).padStart(2,'0')).join(''),range:r.headers.get('Content-Range')};
  })()`);
}

async function removeRemoteFixture(directory = remoteRoot) {
  assert.match(remoteRoot, /^\/tmp\/\.terma-test-[a-f0-9-]{36}$/);
  assert.ok(directory === remoteRoot || directory.startsWith(remoteRoot + "/"));
  let entries;
  try { entries = await remote("readdir", directory); }
  catch (error) { if (error.code === 2) return; throw error; }
  for (const item of entries) {
    assert.ok(item.filename !== "." && item.filename !== ".." && !item.filename.includes("/"));
    const child = path.posix.join(directory, item.filename);
    if (item.attrs.isDirectory() && !item.attrs.isSymbolicLink()) await removeRemoteFixture(child);
    else await remote("unlink", child);
  }
  await remote("rmdir", directory);
}

async function main() {
  await new Promise((resolve, reject) => {
    client.once("ready", resolve).once("error", reject).connect({
      host, port:22, username, privateKey:fs.readFileSync(privateKeyFile),
      readyTimeout:10000, hostVerifier:key => knownKeys.includes(key.toString("base64"))
    });
  });
  sftp = await new Promise((resolve, reject) => client.sftp((error, channel) =>
    error ? reject(error) : resolve(channel)));
  try {
    cdp = await openDevTools();
    originalSettings = (await api("/api/runtime-settings")).data;
    originalStorage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    const imported = await cdp.evaluate(`(async()=>{
      const body=new FormData();body.append('key',new File([${
        JSON.stringify(fs.readFileSync(privateKeyFile, "utf8"))
      }],${JSON.stringify(prefix)}));
      const r=await fetch('/api/managed-keys/import?scope=project',{method:'POST',body});
      return {status:r.status,data:await r.json()};
    })()`);
    assert.equal(imported.status, 201, "Temporary managed-key import failed");
    keyPath = imported.data.item.path;
    const created = await api("/api/connections", "POST", {
      name:prefix, group_name:"Android checks", ssh_host:host, ssh_port:22,
      ssh_user:username, auth_type:"key", identity_file:keyPath, x11_mode:"off", ssh_agent_mode:"off",
      ...(process.argv.includes("--persistent") && sessionBackend === "screen" ? {
        terminal_startup_mode:"program", terminal_profile_kind:"session",
        terminal_program_path:"screen", terminal_program_platform:"posix"
      } : {})
    });
    assert.equal(created.status, 201); connectionId = created.data.id;
    const preflight = process.argv.includes("--xdmcp-only") ? {status:200}
      : await api("/api/ssh/preflight", "POST", {connection_id:connectionId});
    if (preflight.status === 409) {
      assert.equal(preflight.data.challenge.state, "unknown", "Do not replace a changed host key");
      assert.ok(trustedFingerprints.includes(preflight.data.challenge.fingerprint),
        "APK host key differs from previously verified known_hosts");
      assert.equal((await api("/api/ssh/host-trust", "POST", {
        token:preflight.data.challenge.token, mode:"persist"
      })).status, 200);
      trustId = (await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts
        .find(item => item.host === host && item.port === 22)?.id;
      assert.ok(trustId);
    } else assert.equal(preflight.status, 200);
    if (process.argv.includes("--xdmcp-only")) {
      await require("./check-real-xdmcp.cjs").checkRealXdmcp(cdp, {
        api, connectionId, client, trustedFingerprints, setClient:value => {cdp = value;}
      });
      return;
    }
    await call("session", "POST", {});
    for (const directory of ["", "/source", "/copied", "/moved", "/extracted"]) {
      await call("mkdir", "POST", {path:remoteRoot + directory});
    }
    console.log("PASS APK real SFTP authentication and verified host trust");
    const file = remoteRoot + "/source/中文 ' ; unusual.txt";
    const text = "Terma Android real SFTP\n中文及引号 ' ; $HOME\n";
    await call("create-file", "POST", {path:file});
    await call("write", "POST", {path:file, content:text, encoding:"utf8"});
    assert.equal((await call("read?path=" + encodeURIComponent(file))).content, text);
    assert.equal((await remote("readFile", file)).toString("utf8"), text);
    const changed = await call("write", "POST", {path:file, content:text + "edited\n", backup:true});
    assert.equal((await remote("readFile", changed.backup_path)).toString("utf8"), text);
    assert.ok((await call("versions?path=" + encodeURIComponent(file))).versions.length >= 1);
    await call("permissions", "POST", {paths:[file], mode:"600", recursive:false, owner:"", group:""});
    assert.equal((await remote("stat", file)).mode & 0o777, 0o600);
    console.log("PASS APK UTF-8 editing, quoted paths, saved backup versions and mode 600");

    const bytes = Buffer.alloc(512 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
    const uploaded = await receiveUpload(remoteRoot, "payload.bin", bytes);
    assert.equal(digest(await remote("readFile", uploaded.remote_path)), digest(bytes));
    assert.equal((await api(endpoint("upload-job"), "POST", {
      path:remoteRoot, filename:"payload.bin", size:1, conflict:"error"
    })).status, 409);
    const renamed = await receiveUpload(remoteRoot, "payload.bin", Buffer.from("preserved copy"), "rename");
    assert.notEqual(renamed.remote_path, uploaded.remote_path);
    assert.equal(digest(await remote("readFile", uploaded.remote_path)), digest(bytes));
    const rejected = await api(endpoint("upload-job"), "POST", {
      path:remoteRoot, filename:"../escaped.bin", size:1
    });
    // The shared API intentionally accepts browser filenames by reducing them
    // to a basename. Verify containment rather than changing that contract.
    assert.equal(rejected.status, 201);
    jobs.add(rejected.data.id);
    assert.equal(rejected.data.remote_path, remoteRoot + "/escaped.bin");
    assert.equal((await api("/api/sftp/jobs/" + rejected.data.id + "/cancel", "POST", {})).status, 200);
    console.log("PASS APK upload tasks, binary integrity and conflict/traversal protection");

    await call("mkdir", "POST", {path:remoteRoot + "/exclusive", exclusive:true});
    assert.notEqual((await api(endpoint("mkdir"), "POST", {path:remoteRoot + "/exclusive", exclusive:true})).status, 200);
    const exclusive = await receiveUpload(remoteRoot + "/exclusive", "中文.bin", bytes, "error", true);
    assert.equal(digest(await remote("readFile", exclusive.remote_path)), digest(bytes));
    const empty = await receiveUpload(remoteRoot + "/exclusive", "empty.bin", Buffer.alloc(0), "error", true);
    assert.equal((await remote("stat", empty.remote_path)).size, 0);
    const raced = await call("upload-job", "POST", {path:remoteRoot + "/exclusive", filename:"race.txt", size:4, exclusive:true}, 201);
    jobs.add(raced.id);
    await call("create-file", "POST", {path:raced.remote_path});
    await call("write", "POST", {path:raced.remote_path, content:"keep", encoding:"utf8"});
    assert.equal(await cdp.evaluate(`fetch('/api/sftp/jobs/'+${JSON.stringify(raced.id)}+'/content',
      {method:'PUT',body:'lost'}).then(r=>r.status)`), 202);
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = (await api("/api/sftp/jobs")).data.find(job => job.id === raced.id);
      if (state.status === "failed") break;
      assert.notEqual(state.status, "done", "A racing target must never be replaced");
      assert.ok(attempt < 99, "Exclusive upload did not fail on target conflict");
      await delay(150);
    }
    assert.equal((await remote("readFile", raced.remote_path)).toString(), "keep");
    console.log("PASS APK exclusive directory/file creation, UTF-8 bytes and commit-time race preservation");

    await waitJob(await call("copy", "POST", {paths:[file], target:remoteRoot + "/copied", background:true}));
    const copied = remoteRoot + "/copied/" + path.posix.basename(file);
    await waitJob(await call("move", "POST", {paths:[copied], target:remoteRoot + "/moved", background:true}));
    const moved = remoteRoot + "/moved/" + path.posix.basename(file);
    assert.equal((await remote("readFile", moved)).toString("utf8"), text + "edited\n");
    const compressed = await call("compress", "POST", {
      paths:[file], target:remoteRoot + "/source", filename:"safe archive.tar.gz"
    }, 202);
    await waitJob(compressed);
    await waitJob(await call("extract", "POST", {
      path:compressed.output, target:remoteRoot + "/extracted", background:true, overwrite:false
    }));
    assert.equal((await remote("readFile", remoteRoot + "/extracted/" + path.posix.basename(file))).toString("utf8"),
      text + "edited\n");
    const size = await call("directory-size", "POST", {path:remoteRoot});
    assert.ok(BigInt(size.size_bytes) >= BigInt(bytes.length));
    console.log("PASS APK copy/move, tar.gz compression/extraction and recursive size tasks");

    const download = await waitJob(await call("download", "POST", {path:uploaded.remote_path}, 202));
    const route = "/api/sftp/jobs/" + download.id + "/fetch";
    const partial = await fetchDigest(route, "bytes=17-1023");
    assert.equal(partial.status, 206); assert.equal(partial.size, 1007);
    assert.equal(partial.hash, digest(bytes.subarray(17, 1024)));
    const full = await fetchDigest(route);
    assert.equal(full.status, 200); assert.equal(full.size, bytes.length); assert.equal(full.hash, digest(bytes));
    const invalidRange = await fetchDigest(route, "bytes=9999999-");
    assert.equal(invalidRange.status, 416);
    console.log("PASS APK download tasks, byte ranges and SHA-256 integrity");

    assert.equal((await api("/api/runtime-settings", "PUT", {sftp_recycle_bin_enabled:true})).status, 200);
    await waitJob(await call("delete", "POST", {paths:[moved]}, 202));
    let recycled = (await call("trash?page_size=200")).items.find(item => item.original_path === moved);
    assert.ok(recycled, "Recycle task did not save the original path");
    await call("trash/restore", "POST", {id:recycled.id, storage:recycled.storage});
    assert.equal((await remote("readFile", moved)).toString("utf8"), text + "edited\n");
    await waitJob(await call("delete", "POST", {paths:[moved]}, 202));
    recycled = (await call("trash?page_size=200")).items.find(item => item.original_path === moved);
    assert.ok(recycled);
    await call("trash/delete", "POST", {id:recycled.id, storage:recycled.storage});
    assert.ok(!(await call("trash?page_size=200")).items.some(item => item.original_path === moved));
    await call("session", "DELETE");
    assert.equal((await call("read?path=" + encodeURIComponent(file))).content, text + "edited\n");
    console.log("PASS APK recycle/restore/permanent delete and SFTP operation reconnect");
    if (process.argv.includes("--x11")) {
      cdp = await require("./check-real-x11.cjs").checkRealX11(cdp, {
        api, connectionId, client, setClient:value => { cdp = value; }
      });
    }
    if (process.argv.includes("--persistent")) {
      cdp = await require("./check-persistent-sessions.cjs").checkPersistentSessions(cdp, {
        api, connectionId, client, backend:sessionBackend, setClient:value => { cdp = value; }
      });
    }
    const performance = process.argv.includes("--performance")
      ? require("./check-host-performance.cjs") : null;
    if (performance) await performance.checkHostPerformance(api, connectionId, async () => {
      const {HOST_PERFORMANCE_COMMAND, parseHostPerformance} = require("../../dist/services/host-performance-service");
      const output = await new Promise((resolve, reject) => client.exec(HOST_PERFORMANCE_COMMAND, (error, channel) => {
        if (error) return reject(error);
        let text = "";
        channel.on("data", chunk => {text += chunk;});
        channel.on("error", reject);
        channel.on("close", code => code === 0 ? resolve(text) : reject(new Error("Independent performance read failed")));
      }));
      return parseHostPerformance(output, Date.now()).snapshot;
    });
    if (process.argv.includes("--ui") || performance) cdp = await require("./check-sftp-ui.cjs").checkSftpUi(cdp, {
      connectionId, file, read:file => remote("readFile", file),
      afterStage:performance?.checkHostPerformanceUi
    });
    if (process.argv.includes("--automations")) await require("./check-automations.cjs").checkAutomations({
      api, getClient:() => cdp, setClient:value => {cdp = value;},
      connectionId, remoteRoot, remote, ui:process.argv.includes("--automation-ui")
    });
  } finally {
    try {
      cdp?.close(); cdp = await openDevTools();
      if (connectionId && cdp) {
        for (const job of (await api("/api/sftp/jobs")).data
          .filter(item => jobs.has(item.id) || item.connection_id === connectionId)) {
          if (!["done", "failed", "cancelled"].includes(job.status))
            await api("/api/sftp/jobs/" + job.id + "/cancel", "POST", {});
          assert.equal((await api("/api/sftp/jobs/" + job.id, "DELETE")).status, 200);
        }
        if (!process.argv.includes("--xdmcp-only")) {
          for (const item of (await call("trash?page_size=200")).items
            .filter(item => item.original_path.startsWith(remoteRoot + "/"))) {
            await call("trash/delete", "POST", {id:item.id, storage:item.storage});
          }
          await call("session", "DELETE");
        }
        const logs = (await api("/api/logs")).data.connections
          .flatMap(item => item.logs.filter(log =>
            item.id === connectionId || log.path.startsWith(`terminals/${prefix}_·_`)).map(log => log.path));
        if (logs.length) {
          const removed = await api("/api/logs/delete", "POST", {paths:logs});
          assert.equal(removed.status, 200); assert.deepEqual(removed.data.errors, []);
        }
        assert.equal((await api("/api/connections/" + connectionId, "DELETE")).status, 200);
      }
      if (keyPath) assert.equal((await api("/api/managed-keys", "DELETE", {path:keyPath, scope:"project"})).status, 200);
      if (trustId) assert.equal((await api("/api/ssh/trusted-hosts", "DELETE", {id:trustId})).status, 200);
      if (originalSettings) await api("/api/runtime-settings", "PUT", {
        sftp_recycle_bin_enabled:originalSettings.sftp_recycle_bin_enabled,
        language:originalSettings.language,
        remote_desktop_quick_open_enabled:originalSettings.saved?.remote_desktop_quick_open_enabled
          ?? originalSettings.remote_desktop_quick_open_enabled
      });
      if (originalStorage) {
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(originalStorage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        await cdp.command("Page.reload");
      }
    } finally {
      cdp?.close();
      await removeRemoteFixture();
      sftp.end(); client.end();
      if (process.argv.includes("--ui") || process.argv.includes("--x11-ui") || process.argv.includes("--performance") || process.argv.includes("--automation-ui")
        || process.argv.includes("--persistent") || process.argv.includes("--xdmcp-product")) {
        device("shell", "wm", "size", "reset");
        device("shell", "cmd", "uimode", "night", "no");
        device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
      }
      const debugPort = "tcp:" + (process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
      if (device("forward", "--list").includes(debugPort)) device("forward", "--remove", debugPort);
    }
    console.log("PASS APK real SFTP test directory, tasks, key, connection and trust cleaned");
  }
}

main().catch(error => {client.end(); console.error(error); process.exitCode = 1;});
