"use strict";

// Uses the installed APK and authenticated production WebSocket/API endpoints.
// SSH fixtures accept only synthetic credentials and exact loopback targets.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const vm = require("node:vm");
const {randomUUID} = require("node:crypto");
const {Agent, WebSocket:TestWebSocket} = require("undici");
const {openDevTools, device, delay, createRuntimeFixture} = require("./check-runtime.cjs");
const {checkSshUi} = require("./check-ssh-ui.cjs");

// Load the production script builder without initializing the host database.
const commandModule = {exports:{}};
vm.runInNewContext(fs.readFileSync(require.resolve("../../dist/commands"), "utf8"), {
  module:commandModule,
  exports:commandModule.exports,
  require:name => name.startsWith("node:") ? require(name) : name === "./config" ? {DATA_DIR:"."} : {}
});
const {buildRemoteScript} = commandModule.exports;
const password = "Android-synthetic-" + randomUUID();
const marker = "ANDROID_SSH_" + randomUUID().replaceAll("-", "");
const command = `printf '%s\\n' '${marker} 中文'`;
const pendingCommand = `printf '%s\\n' '${marker}_CANCEL'; sleep 30`;
const commandChannels = new Set();
const fixtures = [];
const transports = new Set();
const ids = [], trustIds = new Set(), logs = new Set();
const originalBatchLogs = new Set();
let cdp, originalStorage, originalLanguage, agent, origin, cookie;
const originalSize = device("shell", "wm", "size");
const originalNight = device("shell", "cmd", "uimode", "night");
const originalLocales = device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0");
const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
  method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${
    body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))
  }}).then(async r=>({status:r.status,data:await r.json()}))`);
const wait = async (check, message) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(message);
};

function execute(exitCode) {
  return (source, channel) => {
    if (![buildRemoteScript(command).trimEnd(), buildRemoteScript(pendingCommand).trimEnd()].includes(source)) return false;
    commandChannels.add(channel);
    channel.on("close", () => commandChannels.delete(channel));
    channel.write(marker + " 中文\n");
    if (source === buildRemoteScript(pendingCommand).trimEnd()) return true;
    channel.stderr.write(marker + "_STDERR\n");
    channel.exit(exitCode); channel.end();
    return true;
  };
}

function authenticate(interactive) {
  return auth => {
    if (auth.username !== "tester") return auth.reject();
    if (!interactive && auth.method === "password" && auth.password === password) return auth.accept();
    if (interactive && auth.method === "keyboard-interactive") {
      auth.prompt([{prompt:"Password:", echo:false}], values =>
        values.length === 1 && values[0] === password ? auth.accept() : auth.reject());
      return;
    }
    auth.reject(interactive ? ["keyboard-interactive"] : ["password"]);
  };
}

async function create(name, fixture, extra = {}) {
  const config = {name:marker + "_" + name, group_name:"Android checks", ssh_host:"10.0.2.2",
    ssh_port:fixture.sshPort, ssh_user:"tester", auth_type:"password", ssh_password:password,
    x11_mode:"off", ssh_agent_mode:"off", connect_timeout_seconds:5, ...extra};
  const saved = await api("/api/connections", "POST", config);
  assert.equal(saved.status, 201, name + " connection creation failed");
  ids.push(saved.data.id);
  return {...config, id:saved.data.id};
}

async function trust(connection) {
  for (let i = 0; i < 3; i++) {
    const result = await api("/api/ssh/preflight", "POST", {connection_id:connection.id});
    if (result.status === 200) return;
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.ok(fixtures.some(fixture => fixture.fingerprint === result.data.challenge.fingerprint),
      "Unexpected SSH fixture fingerprint");
    const accepted = await api("/api/ssh/host-trust", "POST", {token:result.data.challenge.token, mode:"persist"});
    assert.equal(accepted.status, 200);
    for (const row of (await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts) {
      if (fixtures.some(fixture => fixture.sshPort === row.port)
        && ["10.0.2.2", "127.0.0.1"].includes(row.host)) trustIds.add(row.id);
    }
  }
  throw new Error("SSH trust did not settle");
}

async function terminal(connection, token, name) {
  const route = "/ws/terminal?id=" + connection.id + "&cols=80&rows=24&language=en-US&reconnect_token=" + token;
  const before = new Set(transports);
  const state = {name, text:"", controls:[], closed:false};
  const socket = new TestWebSocket(origin.replace("http:", "ws:") + route, {
    dispatcher:agent, headers:{Cookie:cookie, Origin:origin}
  });
  state.socket = socket;
  socket.addEventListener("message", async event => {
    const text = typeof event.data === "string" ? event.data : await event.data.text();
    if (text.startsWith("\0TERMA:")) state.controls.push(JSON.parse(text.slice(7)));
    else state.text += text;
  });
  socket.addEventListener("close", () => { state.closed = true; });
  socket.addEventListener("error", () => { state.closed = true; });
  await wait(() => [...transports].some(item => !before.has(item)) || state.closed, "APK terminal transport did not connect");
  state.transport = [...transports].find(item => !before.has(item));
  return state;
}

async function batch(targets, value, cancel = false) {
  return cdp.evaluate(`new Promise(resolve=>{
    const messages=[],socket=new WebSocket(location.origin.replace('http:','ws:')+'/ws/batch-command');
    window.__androidSshCheck.batch=socket;
    const timer=setTimeout(()=>{socket.close();resolve({error:'timeout',messages})},20000);
    socket.onmessage=e=>{
      const message=JSON.parse(e.data);messages.push(message);
      if(message.log_path)window.__androidSshCheck.logPaths.add(message.log_path);
      if(message.type==='ready')socket.send(JSON.stringify(${JSON.stringify({ids:targets, command:value, timeout_ms:10000})}));
      if(${cancel}&&message.type==='data'){
        clearTimeout(timer);socket.close();resolve({messages,cancelled:true});
      }
      if(['done','error'].includes(message.type)){
        clearTimeout(timer);socket.close();resolve({messages});
      }
    };
    socket.onerror=()=>{clearTimeout(timer);resolve({error:'websocket error',messages})};
  })`);
}

async function checkSessions(connection, other, fixture) {
  const token = randomUUID();
  const first = await terminal(connection, token, "first");
  await wait(() => first.text.includes("TERMA_ANDROID_SSH_READY"), "SSH shell did not open");
  assert.equal(first.controls[0]?.state, "created");
  const shells = fixture.stats.shells;
  first.socket.send(marker + "_INPUT中文\r");
  first.socket.send(JSON.stringify({type:"resize", cols:101, rows:37}));
  await wait(() => first.text.includes(marker + "_INPUT中文"), "Terminal input did not round trip");
  await wait(() => fixture.stats.windows.some(item => item.cols === 101 && item.rows === 37), "PTY resize did not reach SSH");
  // Abrupt TCP loss is distinct from a WebSocket close frame, which intentionally
  // closes the remote shell. WebView's offline emulation leaves live sockets up.
  first.transport.destroy();
  await wait(() => first.closed, "APK terminal transport did not close");
  await delay(300);
  assert.equal(fixture.stats.channels.size, 1, "Transport loss killed the original SSH process");
  for (const channel of fixture.stats.channels) channel.write(marker + "_BUFFERED\n");
  await delay(200);
  const mismatch = await terminal(other, token, "mismatch");
  try {
    await wait(() => mismatch.closed, "Cross-connection reconnect was not rejected");
  } catch (error) {
    console.log("Reconnect diagnostic", {text:mismatch.text, controls:mismatch.controls,
      shells:fixtures.map(item => item.stats.shells)});
    throw error;
  }
  assert.equal(fixture.stats.shells, shells, "Mismatched token started a new process");
  const restored = await terminal(connection, token, "restored");
  await wait(() => restored.controls.some(control => control.state === "reconnected"), "Original SSH session did not reconnect");
  await wait(() => restored.text.includes(marker + "_BUFFERED"), "Disconnected output was not replayed");
  assert.equal(fixture.stats.shells, shells, "Reconnect spawned a second shell");
  restored.socket.send(JSON.stringify({type:"terminal-detach"}));
  await wait(() => fixture.stats.channels.size === 0, "Explicit close left an SSH shell running");
  console.log("PASS APK PTY Unicode, resize, abrupt transport loss, buffered reconnect, connection binding and explicit close");
}

async function checkBatch(targets) {
  const result = await batch(targets, command);
  assert.equal(result.error, undefined);
  const done = result.messages.find(message => message.type === "done");
  assert.ok(done, JSON.stringify(result.messages));
  logs.add(done.log_path);
  assert.deepEqual([done.total, done.ok, done.failed], [3, 2, 1]);
  for (const id of targets) {
    assert.ok(result.messages.some(message => message.type === "data" && message.id === id && message.data.includes(marker)));
    assert.ok(result.messages.some(message => message.type === "data" && message.id === id && message.stream === "stderr"));
  }
  const read = await api("/api/logs/read?path=" + encodeURIComponent(done.log_path));
  assert.equal(read.status, 200);
  assert.ok(JSON.stringify(read.data).includes(marker));
  assert.ok(!JSON.stringify(read.data).includes(password), "SSH password leaked into a command log");
  const search = await api("/api/logs/search?query=" + marker);
  assert.equal(search.status, 200);
  assert.ok(search.data.some(item => item.path === done.log_path));
  const forbidden = await api("/api/logs/read?path=" + encodeURIComponent("../tunnels.db"));
  assert.ok(forbidden.status >= 400, "Log reader accepted a private database path");
  assert.equal((await api("/api/logs/open-external", "POST", {path:done.log_path})).status, 403);
  const cancelled = await batch(targets.slice(0, 1), pendingCommand, true);
  assert.equal(cancelled.cancelled, true);
  const meta = cancelled.messages.find(message => message.type === "meta");
  assert.ok(meta); logs.add(meta.log_path);
  await wait(() => commandChannels.size === 0, "Cancelled batch left an SSH command running");
  console.log("PASS APK batch stdout/stderr, partial failures, log read/search, path protection and cancellation");
}

async function main() {
  const direct = await createRuntimeFixture({authenticate:authenticate(false), execute:execute(0)});
  const interactive = await createRuntimeFixture({authenticate:authenticate(true), execute:execute(1)});
  const jump = await createRuntimeFixture({authenticate:authenticate(false), forwardTargets:[direct.sshPort]});
  fixtures.push(direct, interactive, jump);
  try {
    cdp = await openDevTools();
    origin = await cdp.evaluate("location.origin");
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    cookie = (await cdp.command("Network.getCookies", {urls:[origin]})).cookies
      .map(item => item.name + "=" + item.value).join("; ");
    assert.ok(cookie, "Authenticated APK cookie unavailable");
    device("forward", "tcp:18126", "tcp:" + new URL(origin).port);
    agent = new Agent({connect(_options, callback) {
      const onError = error => callback(error, null);
      const socket = net.connect(18126, "127.0.0.1", () => {
        socket.off("error", onError);
        callback(null, socket);
      });
      transports.add(socket);
      socket.on("close", () => transports.delete(socket));
      socket.once("error", onError);
    }});
    originalStorage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    originalLanguage = (await api("/api/runtime-settings")).data.language;
    for (const entry of (await api("/api/logs")).data.batch) originalBatchLogs.add(entry.path);
    await cdp.evaluate("window.__androidSshCheck={logPaths:new Set()};true");
    const first = await create("password", direct);
    const second = await create("interactive", interactive);
    const gateway = await create("jump", jump);
    const target = await create("target", direct, {ssh_host:"127.0.0.1", jump_connection_id:gateway.id});
    for (const connection of [first, second, gateway, target]) {
      await trust(connection);
      const good = await api("/api/test-ssh", "POST", connection);
      assert.equal(good.status, 200); assert.equal(good.data.ok, true);
      const bad = await api("/api/test-ssh", "POST", {...connection, ssh_password:"wrong-synthetic-password"});
      assert.equal(bad.status, 200); assert.equal(bad.data.ok, false);
    }
    assert.ok(jump.stats.forwards.some(item => item.port === direct.sshPort));
    const nested = await api("/api/connections/" + first.id, "PUT", {...first, jump_connection_id:target.id});
    assert.ok(nested.status >= 400, "Nested jump configuration was accepted");
    assert.ok((await api("/api/ssh/host-trust", "POST", {token:randomUUID(), mode:"persist"})).status >= 400);
    console.log("PASS APK password/keyboard-interactive login, wrong credential rejection, verified jump trust and single-hop boundary");
    await checkSessions(first, second, direct);
    await checkBatch([first.id, second.id, target.id]);
    if (process.env.TERMA_ANDROID_SSH_UI === "1") {
      cdp = await checkSshUi(cdp, {connectionId:first.id, targets:[first.id, second.id, target.id],
        command, marker, inputs:() => direct.stats.inputs.join("")});
    }
  } finally {
    try {
      cdp?.close(); cdp = await openDevTools();
      await cdp.command("Network.emulateNetworkConditions", {offline:false, latency:0, downloadThroughput:-1, uploadThroughput:-1});
      for (const file of await cdp.evaluate("[...(window.__androidSshCheck?.logPaths||[])]")) logs.add(file);
      await cdp.evaluate(`(()=>{
        for(const value of Object.values(window.__androidSshCheck||{})){
          const socket=value.socket||value;if(socket?.readyState===1){socket.send(JSON.stringify({type:'terminal-detach'}));socket.close();}
        }
        delete window.__androidSshCheck;return true;
      })()`);
      for (const fixture of fixtures) fixture.disconnect();
      for (const socket of transports) socket.destroy();
      await agent?.destroy();
      await wait(() => commandChannels.size === 0 && fixtures.every(fixture => fixture.stats.channels.size === 0),
        "Fixture SSH processes did not stop before log cleanup");
      await delay(300);
      const listing = (await api("/api/logs")).data;
      for (const row of listing.connections) {
        if (ids.includes(row.id)) for (const log of row.logs) logs.add(log.path);
      }
      // UI jobs use production closures rather than test globals. Only remove
      // newly created batch logs containing this run's unique synthetic marker.
      for (const item of listing.batch.filter(item => !originalBatchLogs.has(item.path) && !logs.has(item.path))) {
        const read = await api("/api/logs/read?path=" + encodeURIComponent(item.path));
        if (read.status === 200 && JSON.stringify(read.data).includes(marker)) logs.add(item.path);
      }
      if (logs.size) {
        const removed = await api("/api/logs/delete", "POST", {paths:[...logs]});
        assert.equal(removed.status, 200); assert.deepEqual(removed.data.errors, []);
      }
      for (const id of [...ids].reverse()) assert.equal((await api("/api/connections/" + id, "DELETE")).status, 200);
      for (const id of trustIds) assert.equal((await api("/api/ssh/trusted-hosts", "DELETE", {id})).status, 200);
      if (originalLanguage) await api("/api/runtime-settings", "PUT", {language:originalLanguage});
      // Language, night mode and size can each recreate the Activity. Release
      // the old DevTools page before changing native state, then reconnect to
      // the final WebView rather than evaluating in a disappearing renderer.
      cdp.close();
      device("shell", "wm", "size", originalSize.match(/Override size: (\d+x\d+)/)?.[1] || "reset");
      device("shell", "cmd", "uimode", "night", originalNight.match(/Night mode: (\w+)/)?.[1] || "auto");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
        "--locales", originalLocales.match(/\[([^\]]*)\]/)?.[1] || "");
      await delay(1200);
      cdp = await openDevTools();
      if (originalStorage) {
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(originalStorage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        await cdp.command("Page.reload");
      }
      console.log("PASS APK SSH fixture connections, trust, sessions, command jobs and owned logs cleaned");
    } finally {
      cdp?.close();
      for (const fixture of fixtures) fixture.close();
      if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
      if (device("forward", "--list").includes("tcp:18126")) device("forward", "--remove", "tcp:18126");
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
