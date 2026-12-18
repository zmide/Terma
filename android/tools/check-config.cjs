"use strict";

// Dedicated emulator only. Existing snapshots and settings are restored; no
// production server, saved user credential or Android device key is replaced.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {openDevTools, device} = require("./check-runtime.cjs");
const prefix = "android_config_" + randomUUID().slice(0, 8);
const secret = randomUUID();
let cdp, baseline, settings, storage, security, snapshotIds;
const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
  method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${
    body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))
  }}).then(async r=>({status:r.status,data:await r.json()}))`);
async function call(route, method = "GET", body, status = 200) {
  const result = await api(route, method, body);
  assert.equal(result.status, status, `${method} ${route} returned ${result.status}`);
  return result.data;
}
async function pruneSnapshots() {
  for (const item of await call("/api/config-snapshots")) {
    if (item.id !== baseline?.id && !snapshotIds.has(item.id))
      await call("/api/config-snapshots/" + item.id, "DELETE");
  }
}

async function checkApi() {
  const selection = {connections:true, remote_profiles:true, forwards:true, command_snippets:true};
  const connection = {
    name:prefix, group_name:prefix, ssh_host:"127.0.0.1", ssh_port:9, ssh_user:"fixture",
    auth_type:"password", ssh_password:secret, ssh_agent_mode:"off", x11_mode:"off"
  };
  let id = (await call("/api/connections", "POST", connection, 201)).id;
  await call("/api/remote-profiles", "POST", {
    name:prefix + "_vnc", group_name:prefix, protocol:"vnc", host:"127.0.0.1",
    port:5900, username:"fixture", password:secret
  }, 201);
  await call(`/api/connections/${id}/forwards`, "POST", {
    mode:"local", bind_host:"127.0.0.1", bind_port:39009, target_host:"127.0.0.1", target_port:9,
    service_name:prefix, group_name:prefix
  }, 201);
  await call("/api/command-snippets", "POST", {name:prefix, group_name:prefix, command:"printf fixture"}, 201);
  const without = await call("/api/config-selection/export", "POST", {selection});
  assert.equal(without.type, "terma-config-selection");
  assert.equal(without.data.connections.find(item => item.name === prefix).ssh_password, null);
  assert.equal(without.data.remote_profiles.find(item => item.name === prefix + "_vnc").password, null);
  assert.ok(without.data.forwards.every(item => item.pid === null && item.status === "stopped" && item.restore === 0));
  const withSecrets = await call("/api/config-selection/export", "POST", {selection:{...selection, passwords:true}});
  assert.equal(withSecrets.data.connections.find(item => item.name === prefix).ssh_password, secret);
  assert.equal(withSecrets.data.remote_profiles.find(item => item.name === prefix + "_vnc").password, secret);
  console.log("PASS APK selective export categories, default password exclusion and explicit inclusion");

  const payload = structuredClone(withSecrets);
  payload.data.connections = payload.data.connections.filter(item => item.name === prefix);
  payload.data.remote_profiles = payload.data.remote_profiles.filter(item => item.name === prefix + "_vnc");
  payload.data.forwards = payload.data.forwards.filter(item => item.service_name === prefix);
  payload.data.command_snippets = payload.data.command_snippets.filter(item => item.name === prefix);
  payload.data.forward_templates = [];
  payload.data.connection_groups = payload.data.connection_groups.filter(item => item.name === prefix);
  await call("/api/connections/" + id, "DELETE");
  const restored = await call("/api/config-selection/import", "POST", payload);
  assert.equal(restored.connections, 1); assert.equal(restored.forwards, 1);
  const current = (await call("/api/connections")).find(item => item.name === prefix);
  id = current.id;
  assert.equal(current.forwards.length, 1);
  assert.equal(current.forwards[0].connection_id, id);
  assert.equal(current.forwards[0].status, "stopped");
  assert.equal((await call("/api/config-selection/export", "POST", {
    selection:{connections:true, passwords:true}
  })).data.connections.find(item => item.id === id).ssh_password, secret);
  console.log("PASS APK selective import rebinds forward references and preserves stopped state and credentials");

  const before = await call("/api/connections");
  const invalid = structuredClone(payload);
  invalid.selection = {connections:true};
  invalid.data = {connections:[
    {...payload.data.connections[0], id:0, name:prefix + "_rollback", ssh_port:10},
    {...payload.data.connections[0], id:0, name:prefix + "_invalid", ssh_host:"bad host; command"}
  ]};
  assert.ok((await api("/api/config-selection/import", "POST", invalid)).status >= 400);
  assert.deepEqual(await call("/api/connections"), before, "Failed import left partial connection data");
  const outside = structuredClone(payload);
  outside.selection = {connections:true};
  outside.data.connections[0].identity_file = "/sdcard/unowned-private-key";
  await call("/api/config-selection/import", "POST", outside);
  const sanitized = await call("/api/config-selection/export", "POST", {selection:{connections:true}});
  assert.equal(sanitized.data.connections.find(item => item.id === id).identity_file, null);
  for (const [route, method] of [
    ["/api/backup/database", "GET"], ["/api/backup/bundle", "GET"],
    ["/api/restore/database/check", "POST"], ["/api/restore/database", "POST"]
  ]) {
    const rejected = await api(route, method, method === "POST" ? {} : undefined);
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.error_code, "android_backup_managed");
  }
  assert.equal(await cdp.evaluate(`fetch('/api/config-selection/export',{method:'POST',credentials:'omit',
    headers:{'Content-Type':'application/json'},body:'{}'}).then(r=>r.status)`), 401);
  assert.deepEqual(await call("/api/security"), security);
  console.log("PASS APK failed-import transaction rollback, key-path containment, authentication and device-key restore rejection");

  const snapshot = await call("/api/config-snapshots", "POST", {reason:prefix}, 201);
  await call("/api/connections/" + id, "PUT", {...connection, name:prefix + "_changed"});
  await call(`/api/config-snapshots/${snapshot.id}/restore`, "POST", {});
  assert.ok((await call("/api/connections")).some(item => item.id === id && item.name === prefix));
  console.log("PASS APK configuration snapshot restores the original connection state");
  const workspace = await call("/api/named-workspaces", "POST", {
    name:prefix,
    layout:{version:1, tabs:[
      {key:"import", kind:"import", title:"Import"},
      {key:"settings", kind:"settings", title:"Settings"}
    ], activeTabKey:"import", running_forward_ids:[]}
  }, 201);
  const duplicate = await call(`/api/named-workspaces/${workspace.id}/duplicate`, "POST", {}, 201);
  await call("/api/named-workspaces/" + duplicate.id, "PUT", {...duplicate, name:prefix + "_copy"});
  assert.equal((await call(`/api/named-workspaces/${duplicate.id}/use`, "POST", {})).layout.tabs.length, 2);
  await call("/api/named-workspaces/" + duplicate.id, "DELETE");
  assert.ok((await api("/api/named-workspaces", "POST", {name:prefix + "_bad", layout:{}})).status >= 400);
  assert.deepEqual(await call("/api/security"), security);
  console.log("PASS APK named workspace create, duplicate, rename, use, delete and invalid-layout rejection");
  await pruneSnapshots();
  return {connectionId:id, workspaceId:workspace.id};
}

async function main() {
  try {
    cdp = await openDevTools();
    settings = await call("/api/runtime-settings");
    assert.equal(settings.distribution, "android");
    assert.ok(!(await call("/api/connections")).some(item => item.forwards.some(f => f.status === "running")),
      "Use a dedicated emulator without active forwards");
    security = await call("/api/security");
    storage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    snapshotIds = new Set((await call("/api/config-snapshots")).map(item => item.id));
    assert.ok(snapshotIds.size < 8, "Keep the baseline below automatic snapshot pruning");
    baseline = await call("/api/config-snapshots", "POST", {reason:prefix + "_baseline"}, 201);
    const fixture = await checkApi();
    if (!process.argv.includes("--api-only")) {
      cdp = await require("./check-config-ui.cjs").checkConfigUi(cdp, {
        ...fixture, prefix, secret, call, pruneSnapshots, setClient:client => {cdp = client;}
      });
    }
  } finally {
    cdp?.close();
    try {
      // A failed assertion may leave the system picker covering the WebView.
      if (/mCurrentFocus=.*com\.google\.android\.documentsui/.test(device("shell", "dumpsys", "window")))
        device("shell", "input", "keyevent", "KEYCODE_BACK");
      if (baseline) {
        cdp = await openDevTools();
        await call(`/api/config-snapshots/${baseline.id}/restore`, "POST", {});
        await call("/api/config-snapshots/" + baseline.id, "DELETE");
        await pruneSnapshots();
        assert.deepEqual(await call("/api/security"), security);
        await call("/api/runtime-settings", "PUT", {language:settings.language});
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(storage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        assert.ok(!(await call("/api/connections")).some(item => item.name.startsWith(prefix)));
        assert.ok(!(await call("/api/named-workspaces")).some(item => item.name.startsWith(prefix)));
        await cdp.command("Page.reload");
        console.log("PASS APK configuration, snapshots, workspaces, preferences and device security restored");
      }
    } finally {
      cdp?.close();
      device("shell", "wm", "size", "reset");
      device("shell", "cmd", "uimode", "night", "no");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
      if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
