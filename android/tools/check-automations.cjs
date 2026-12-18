"use strict";

// Installed APK only. Reuses check-sftp's verified SSH connection, temporary
// credential and unique remote directory. SAF grants are never converted to paths.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {delay} = require("./check-runtime.cjs");
const base = "/api/sftp/automations";

async function checkAutomations({api, getClient, setClient, connectionId, remoteRoot, remote, ui}) {
  const owned = new Set();
  const name = "android_automation_" + randomUUID().replaceAll("-", "");
  let virtualRoot, localRoot;
  const call = async (route, method = "GET", body, status = 200) => {
    const result = await api(route, method, body);
    assert.equal(result.status, status, `${method} ${route}: ${JSON.stringify(result.data)}`);
    return result.data;
  };
  const localWrite = async (relative, content) => {
    const target = virtualRoot + "/" + relative;
    await call("/api/server-files/create", "POST", {
      directory:target.slice(0, target.lastIndexOf("/")), name:target.slice(target.lastIndexOf("/") + 1), type:"file"
    });
    if (content) await call("/api/server-files/text", "POST", {path:target, content});
  };
  const localRead = async relative =>
    (await call("/api/server-files/text?path=" + encodeURIComponent(virtualRoot + "/" + relative))).content;
  const mkdir = relative => call("/api/server-files/create", "POST", {
    directory:virtualRoot, name:relative, type:"dir"
  });
  const create = async (label, local, target, options = {}) => {
    const result = await call(base, "POST", {
      kind:"auto", name:label, connection_id:connectionId,
      local_path:localRoot + "/" + local, remote_path:remoteRoot + "/" + target,
      direction:"upload", enabled:false, schedule:{frequency:"daily", hour:23, minute:59},
      options:{conflict:"overwrite", notify:false}, ...options
    }, 201);
    owned.add(result.id);
    assert.equal(result.options.server_files, true, "Browser tasks must retain the workspace policy");
    return result;
  };
  const completed = async (id, previousIds = new Set()) => {
    for (let attempt = 0; attempt < 600; attempt++) {
      const page = await call(`${base}/${id}/runs`);
      const result = page.items.find(row => !previousIds.has(row.run_id));
      if (result && result.status !== "running") {
        assert.equal(result.status, "done", JSON.stringify(result));
        return result;
      }
      await delay(150);
    }
    throw new Error("Android automation did not complete");
  };
  const run = async id => {
    const previous = new Set((await call(`${base}/${id}/runs`)).items.map(row => row.run_id));
    await call(`${base}/${id}/run`, "POST", {}, 202);
    return completed(id, previous);
  };
  const removeLocal = relative => call("/api/server-files/delete", "POST", {paths:[virtualRoot + "/" + relative]});
  try {
    const workspace = (await call("/api/server-files")).entries.find(row => row.root_kind === "workspace")
      || (await call("/api/server-files")).entries[0];
    assert.ok(workspace?.path);
    const context = await call(base + "/context");
    assert.match(context.default_path, /^\/data\/(?:user\/0|data)\/com\.zmide\.terma\//);
    virtualRoot = workspace.path + "/" + name;
    localRoot = context.default_path + "/" + name;
    await call("/api/server-files/create", "POST", {directory:workspace.path, name, type:"dir"});
    for (const relative of ["upload", "sync", "download", "scheduled"]) await mkdir(relative);
    for (const relative of ["automation-upload", "automation-sync", "automation-download", "automation-scheduled"])
      await remote("mkdir", remoteRoot + "/" + relative);
    await localWrite("upload/中文 ' ;.txt", "Android workspace 中文 ' ;\n");
    const upload = await create("Android upload fixture", "upload/中文 ' ;.txt", "automation-upload/file.txt");
    assert.equal(upload.kind, "transfer");
    assert.equal((await run(upload.id)).summary.transferred, 1);
    assert.equal((await remote("readFile", remoteRoot + "/automation-upload/file.txt")).toString(), "Android workspace 中文 ' ;\n");
    assert.equal((await run(upload.id)).summary.transferred, 0);
    await remote("unlink", remoteRoot + "/automation-upload/file.txt");
    assert.equal((await run(upload.id)).summary.transferred, 1);
    console.log("PASS APK scheduled transfer engine: authenticated workspace upload, unchanged skip and missing-target repair");

    await localWrite("sync/local.txt", "local side\n");
    await remote("writeFile", remoteRoot + "/automation-sync/远端.txt", Buffer.from("remote side\n"));
    await remote("writeFile", remoteRoot + "/automation-sync/zero.txt", Buffer.alloc(0));
    const sync = await create("Android sync fixture", "sync", "automation-sync", {direction:"bidirectional"});
    assert.equal(sync.kind, "sync");
    assert.equal((await run(sync.id)).summary.transferred, 3);
    assert.equal(await localRead("sync/远端.txt"), "remote side\n");
    assert.equal(await localRead("sync/zero.txt"), "");
    assert.equal((await remote("readFile", remoteRoot + "/automation-sync/local.txt")).toString(), "local side\n");
    assert.equal((await run(sync.id)).summary.transferred, 0);
    await call("/api/server-files/text", "POST", {path:virtualRoot + "/sync/local.txt", content:"changed local version\n"});
    await remote("writeFile", remoteRoot + "/automation-sync/local.txt", Buffer.from("changed remote version\n"));
    assert.equal((await run(sync.id)).summary.conflicts, 1);
    assert.equal(await localRead("sync/local.txt"), "changed local version\n");
    assert.equal((await remote("readFile", remoteRoot + "/automation-sync/local.txt")).toString(), "changed remote version\n");
    const copies = (await call("/api/server-files?path=" + encodeURIComponent(virtualRoot + "/sync"))).entries;
    assert.ok(copies.some(row => row.name.includes(".remote-conflict-")));
    assert.ok((await remote("readdir", remoteRoot + "/automation-sync")).some(row => row.filename.includes(".terma-conflict-")));
    console.log("PASS APK bidirectional sync: independent upload/download bytes, empty file, baseline skip and conflict copies");

    await remote("writeFile", remoteRoot + "/automation-download/remove.txt", Buffer.from("remove baseline\n"));
    const download = await create("Android download fixture", "download", "automation-download", {
      direction:"download", options:{conflict:"overwrite", compare_content:true, propagate_deletes:true, notify:false}
    });
    assert.equal((await run(download.id)).summary.transferred, 1);
    await remote("unlink", remoteRoot + "/automation-download/remove.txt");
    assert.equal((await run(download.id)).summary.deleted, 1);
    assert.equal((await call("/api/server-files?path=" + encodeURIComponent(virtualRoot + "/download"))).entries.length, 0);
    await remote("writeFile", remoteRoot + "/automation-download/keep.txt", Buffer.from("keep baseline\n"));
    await run(download.id);
    await call("/api/server-files/text", "POST", {path:virtualRoot + "/download/keep.txt", content:"preserve local change\n"});
    await remote("unlink", remoteRoot + "/automation-download/keep.txt");
    assert.equal((await run(download.id)).summary.conflicts, 1);
    assert.equal(await localRead("download/keep.txt"), "preserve local change\n");
    console.log("PASS APK deletion propagation removes unchanged files and preserves modified targets");

    const now = await getClient().evaluate("Date.now()");
    await localWrite("scheduled/once.txt", "scheduled on device\n");
    const scheduled = await create("Android countdown fixture", "scheduled/once.txt", "automation-scheduled/once.txt", {
      enabled:true, schedule:{frequency:"countdown", start_at_ms:now, countdown_seconds:5}
    });
    const scheduledRun = await completed(scheduled.id);
    assert.equal(scheduledRun.reason, "schedule");
    assert.equal((await call(`${base}/${scheduled.id}`)).enabled, false);
    assert.equal((await remote("readFile", remoteRoot + "/automation-scheduled/once.txt")).toString(), "scheduled on device\n");
    await call(`${base}/${scheduled.id}`, "PUT", {schedule:{frequency:"daily", hour:23, minute:59}});
    assert.equal((await call(`${base}/${scheduled.id}/enable`, "POST", {})).enabled, true);
    assert.equal((await call(`${base}/${scheduled.id}/pause`, "POST", {})).enabled, false);
    assert.equal((await call(base + "/cron-preview", "POST", {cron:"*/5 * * * *"})).next_runs.length, 3);
    assert.equal((await call(base + "/cron-preview", "POST", {cron:"invalid"})).valid, false);
    assert.equal((await call(`${base}/${scheduled.id}/history-settings`, "POST", {history_limit:100})).history_limit, 100);
    console.log("PASS APK countdown scheduler, one-shot disable, enable/pause, cron preview and history settings");

    const denied = await getClient().evaluate(`fetch(${JSON.stringify(base)},{credentials:'omit'}).then(r=>r.status)`);
    assert.equal(denied, 401);
    for (const localPath of ["/data/data/com.zmide.terma/files", context.default_path + "/../runtime"]) {
      const rejected = await api(base, "POST", {...upload, id:undefined, local_path:localPath});
      assert.equal(rejected.status, 403, "Automation escaped the authorized workspace");
    }
    assert.ok((await api(base, "POST", {...upload, id:undefined, connection_id:2147483647})).status >= 400);
    console.log("PASS APK automation authentication, protected private paths and connection authorization");
    if (ui) setClient(await require("./check-automations-ui.cjs").checkAutomationsUi(getClient(), {
      api, setClient, fixture:sync
    }));
    assert.equal((await call(`${base}/${scheduled.id}/runs`, "DELETE")).ok, true);
    assert.equal((await call(`${base}/${scheduled.id}/runs`)).total, 0);
    await removeLocal("upload/中文 ' ;.txt");
  } finally {
    for (const id of owned) {
      await call(`${base}/${id}/pause`, "POST", {});
      const item = await call(`${base}/${id}`);
      assert.notEqual(item.last_status, "running", "Never remove a running test task");
      await call(`${base}/${id}`, "DELETE");
    }
    if (virtualRoot) await call("/api/server-files/delete", "POST", {paths:[virtualRoot]});
    console.log("PASS APK automation definitions, baselines/history and private workspace fixture cleaned");
  }
}

module.exports = {checkAutomations};
