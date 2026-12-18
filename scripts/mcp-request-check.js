"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {setTimeout:delay} = require("node:timers/promises");
const {EventEmitter} = require("node:events");
const {createHttpFixtures} = require("./mcp-http-test-helper");
const {createMcpManager} = require("../dist/services/mcp-service");
const {handleAiRoutes} = require("../dist/routes/ai-routes");
const {createAiRequestOwners} = require("../dist/services/ai-request-owners");
const {randomUUID} = require("node:crypto");
const {loadFrontendService} = require("./frontend-service-test-helper");

async function checkExplicitCancellation(fixture) {
  let now = 0;
  const owners = createAiRequestOwners("MCP", () => now);
  const id = randomUUID(), controller = new AbortController();
  const release = owners.own("session-a", id, controller);
  owners.cancel("session-b", id);
  assert.equal(controller.signal.aborted, false);
  assert.throws(() => owners.own("session-a", id, new AbortController()), code("mcp_request_conflict"));
  owners.cancel("session-a", id); owners.cancel("session-a", id);
  assert.equal(controller.signal.aborted, true);
  release();
  owners.cancel("session-a", id);
  const early = new AbortController();
  owners.own("session-a", id, early);
  assert.equal(early.signal.aborted, true);
  now = 15001;
  const later = new AbortController(), laterRelease = owners.own("session-a", id, later);
  assert.equal(later.signal.aborted, false); laterRelease();
  for (const bad of ["", "a".repeat(10000), [], ["bad"], null])
    assert.throws(() => owners.cancel("session-a", bad), code("mcp_request_invalid"));
  assert.throws(() => owners.cancel("", randomUUID()), code("mcp_request_invalid"));
  for (let count = 0; count < 128; count++) owners.cancel("capacity", randomUUID());
  assert.throws(() => owners.cancel("capacity", randomUUID()), code("mcp_request_limit"));
  now += 15001;
  owners.cancel("capacity", randomUUID());

  const configured = {...server(fixture, "streamable-http"),
    tools:[{name:"echo", enabled:true, inputSchema:{type:"object"}}]};
  const dependencies = {
    isDesktopRequest:() => true, isDirectLoopbackRequest:() => false,
    requestAuthenticationBinding:request => request.binding,
    readRuntimeSettings:() => ({ai:{mcp_servers:[configured]}}),
    readJson:async request => JSON.parse(request.body || "{}"),
    runtimeSettingsFile:"explicit-cancel",
    sendJson:(response, value, status = 200) => {response.value = value; response.status = status;}
  };
  const {createMcpService} = loadFrontendService("frontend/src/features/assistant/mcp-service.ts");
  const response = new EventEmitter(), calls = [];
  let activeId;
  const client = createMcpService({now:() => 0, request:async(path, options = {}, signal) => {
    calls.push(path);
    const request = Object.assign(new EventEmitter(), {method:options.method, body:options.body,
      headers:Object.fromEntries(Object.entries(options.headers || {}).map(([key,value]) => [key.toLowerCase(),value])),
      binding:"explicit-session"});
    if (path.endsWith("/cancel")) {
      const result = new EventEmitter();
      await handleAiRoutes(request, result, path, dependencies);
      assert.equal(result.status, 200);
      return result.value;
    }
    activeId = request.headers["x-terma-mcp-request"];
    // Deliberately do not emit HTTP close/aborted: models a retained WebView connection.
    await handleAiRoutes(request, response, path, dependencies);
    assert.equal(signal.aborted, true);
    assert.equal(response.status, 499);
    return response.value;
  }});
  fixture.state.stallMethod = "tools/call";
  const stop = new AbortController(), before = fixture.calls.length;
  const operation = client.call({server:"lifetime", tool:"echo", arguments:{}}, stop.signal);
  await until(() => fixture.calls.length === before + 1);
  const foreign = Object.assign(new EventEmitter(), {method:"POST", binding:"other-session",
    body:JSON.stringify({request_id:activeId})});
  await handleAiRoutes(foreign, new EventEmitter(), "/api/ai/mcp/cancel", dependencies);
  assert.ok(fixture.active.size > 0, "A different authenticated session canceled the request");
  const denied = {...dependencies, isDesktopRequest:() => false};
  await assert.rejects(handleAiRoutes(foreign, new EventEmitter(), "/api/ai/mcp/cancel", denied),
    code("mcp_local_required"));
  stop.abort(); await operation;
  assert.equal(calls.filter(path => path.endsWith("/cancel")).length, 1);
  await until(() => fixture.active.size === 0);
  fixture.state.stallMethod = "";
  assert.equal(response.listenerCount("close"), 0);
  console.log("PASS MCP explicit cancellation: real retained request, frontend signal, session isolation, early cancel, expiry and capacity");
}

async function until(check) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("MCP fixture did not reach its expected bounded state");
}

const code = expected => error => error.publicCode === expected;
const server = (fixture, transport) => ({
  id:"lifetime", name:"MCP lifetime", enabled:true, transport, timeout_ms:2000,
  url:fixture.origin + (transport === "sse" ? "/sse" : "/streamable"),
  headers:{"X-Test-Auth":"fixture-secret"}
});

async function checkHttpLifetime(manager, fixture, transport) {
  const remote = server(fixture, transport);
  const aborted = new AbortController(); aborted.abort();
  const before = fixture.requests.length;
  await assert.rejects(manager.discover(remote, aborted.signal), code("mcp_cancelled"));
  await assert.rejects(manager.call(remote, "echo", {}, aborted.signal), code("mcp_cancelled"));
  assert.equal(fixture.requests.length, before);
  for (const action of ["discover", "call"]) {
    const controller = new AbortController();
    fixture.state.stallMethod = action === "discover" ? "tools/list" : "tools/call";
    const started = fixture.requests.length, calls = fixture.calls.length;
    const result = action === "discover" ? manager.discover(remote, controller.signal)
      : manager.call(remote, "echo", {text:"synthetic"}, controller.signal);
    const rejected = assert.rejects(result, code("mcp_cancelled"));
    await until(() => fixture.requests.slice(started).includes(fixture.state.stallMethod));
    const at = Date.now(); controller.abort(); await rejected;
    await until(() => fixture.active.size === 0);
    assert.ok(Date.now() - at < 1500, "Cancellation waited for the MCP timeout");
    assert.equal(fixture.calls.length, calls + (action === "call" ? 1 : 0));
  }
  fixture.state.stallMethod = "tools/call";
  const at = Date.now(), calls = fixture.calls.length;
  await assert.rejects(manager.call({...remote, timeout_ms:1000}, "echo", {}), code("mcp_timeout"));
  assert.ok(Date.now() - at < 2000);
  assert.equal(fixture.calls.length, calls + 1, "Timeout must not replay a tool");
  await until(() => fixture.active.size === 0);
  fixture.state.stallMethod = "";
  fixture.state.oversizedMethod = "tools/call";
  await assert.rejects(manager.call(remote, "echo", {}), code("mcp_response_limit"));
  fixture.state.oversizedMethod = "";
  console.log(`PASS MCP ${transport}: pre-cancel, discovery/call cancellation, timeout, no replay and bounded responses`);
}

async function checkEventStream(manager, fixture) {
  const remote = server(fixture, "streamable-http");
  Object.assign(fixture.state, {eventStream:true, keepStreamOpen:true, fragmentResponse:true});
  const at = Date.now();
  const result = await manager.call(remote, "echo", {text:"中文🙂 bounded response"});
  assert.equal(result.content[0].text, "中文🙂 bounded response");
  assert.equal(result.foreign, undefined);
  assert.ok(Date.now() - at < 1500, "A completed SSE result must not wait for server EOF");
  await until(() => fixture.active.size === 0);
  Object.assign(fixture.state, {eventStream:false, keepStreamOpen:false, fragmentResponse:false,
    mismatchMethod:"tools/call"});
  await assert.rejects(manager.call(remote, "echo", {}), code("mcp_response_invalid"));
  fixture.state.mismatchMethod = "";
  console.log("PASS MCP Streamable HTTP: persistent SSE, fragmented UTF-8, matching request id and reader cleanup");
}

async function checkStdio(manager) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "terma-mcp-lifetime-"));
  const remote = {id:"stdio-lifetime", name:"Stdio lifetime", enabled:true, transport:"stdio",
    timeout_ms:2000, command:process.execPath, args:[path.join(__dirname, "mcp-fixture-server.js")]};
  try {
    const already = new AbortController(); already.abort();
    await assert.rejects(manager.call(remote, "echo", {}, already.signal), code("mcp_cancelled"));
    for (const mode of ["cancel", "timeout"]) {
      const pidFile = path.join(directory, mode + ".pid"), controller = new AbortController();
      const operation = manager.call({...remote, timeout_ms:mode === "timeout" ? 1000 : 5000,
        args:[...remote.args, "--stall-call", "--pid-file", pidFile]}, "echo", {}, controller.signal);
      const rejected = assert.rejects(operation, code(mode === "cancel" ? "mcp_cancelled" : "mcp_timeout"));
      await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").length > 0);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (mode === "cancel") { await delay(100); controller.abort(); }
      await rejected;
      assert.throws(() => process.kill(pid, 0), {code:"ESRCH"}, "Canceled MCP process survived cleanup");
    }
    await assert.rejects(manager.call({...remote, args:[...remote.args, "--oversized"]}, "echo", {}), code("mcp_response_limit"));
    const result = await manager.call({...remote, args:[...remote.args, "--noisy"]}, "echo", {text:"stdio remains usable"});
    assert.equal(result.content[0].text, "stdio remains usable");
    console.log("PASS MCP stdio: no pre-cancel execution, actual child exit, bounded output and drained diagnostics");
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.match(path.basename(directory), /^terma-mcp-lifetime-[a-zA-Z0-9]+$/);
    assert.equal(fs.lstatSync(directory).isSymbolicLink(), false);
    for (const file of fs.readdirSync(directory)) {
      assert.ok(["cancel.pid", "timeout.pid"].includes(file));
      assert.equal(fs.lstatSync(path.join(directory, file)).isSymbolicLink(), false);
    }
    fs.rmSync(directory, {recursive:true, force:true});
  }
}

async function checkRouteOwnership(fixture) {
  for (const kind of ["discovery-cancel", "call-cancel", "edit", "unrelated-edit", "definition-change", "delete"]) {
    fixture.state.stallMethod = ""; fixture.state.holdMethod = "";
    const configured = {...server(fixture, "streamable-http"),
      tools:[{name:"echo", description:"Echo fixture input", risk:"read", enabled:true,
        requires_approval:false, inputSchema:{type:"object", properties:{text:{type:"string"}}}}]};
    if (kind === "definition-change") configured.tools[0].inputSchema = {type:"object"};
    let runtime = {ai:{enabled:false, mcp_servers:[configured]}}, writes = 0, replies = 0;
    const request = Object.assign(new EventEmitter(), {method:"POST"});
    const response = new EventEmitter();
    const route = kind === "call-cancel" ? "/api/ai/mcp/call" : "/api/ai/mcp/servers/lifetime/discover";
    const dependencies = {
      isDesktopRequest:() => true, isDirectLoopbackRequest:() => false,
      readJson:async () => ({server_id:"lifetime", tool:"echo", arguments:{}}),
      readRuntimeSettings:() => structuredClone(runtime),
      writeRuntimeSettings:(_file, value) => { runtime = value; writes++; },
      normalizeRuntimeSettings:value => value, runtimeSettingsFile:"synthetic",
      sendJson:() => { replies++; }
    };
    if (kind.endsWith("cancel")) fixture.state.stallMethod = kind === "call-cancel" ? "tools/call" : "tools/list";
    else fixture.state.holdMethod = "tools/list";
    const before = fixture.requests.length;
    const operation = handleAiRoutes(request, response, route, dependencies);
    // Attach a handler before an assertion can fail while a rejection is pending.
    void operation.catch(() => {});
    await until(() => kind.endsWith("cancel")
      ? fixture.requests.slice(before).includes(fixture.state.stallMethod)
      : fixture.held.size === 1);
    if (kind.endsWith("cancel")) { request.aborted = true; response.destroyed = true; request.emit("aborted"); }
    else if (kind === "edit") runtime.ai.mcp_servers[0].url += "?changed";
    else if (kind === "delete") runtime.ai.mcp_servers = [];
    else if (kind === "unrelated-edit") {
      runtime.ai.enabled = true;
      runtime.ai.mcp_servers[0].tools[0].enabled = false;
      runtime.ai.mcp_servers[0].tools[0].requires_approval = false;
    }
    fixture.release();
    if (kind === "edit" || kind === "delete") await assert.rejects(operation, code("mcp_config_changed"));
    else await operation;
    if (kind === "definition-change") {
      assert.equal(writes, 1);
      assert.equal(runtime.ai.mcp_servers[0].tools[0].enabled, true);
      assert.equal(runtime.ai.mcp_servers[0].tools[0].requires_approval, true);
    } else if (kind === "unrelated-edit") {
      assert.equal(runtime.ai.enabled, true); assert.equal(writes, 1);
      assert.equal(runtime.ai.mcp_servers[0].tools[0].enabled, false);
      assert.equal(runtime.ai.mcp_servers[0].tools[0].requires_approval, false);
    }
    else { assert.equal(writes, 0); assert.equal(replies, 0); }
    assert.equal(request.listenerCount("aborted"), 0);
    assert.equal(response.listenerCount("close"), 0);
    await until(() => fixture.active.size === 0);
  }
  fixture.state.stallMethod = ""; fixture.state.holdMethod = "";
  console.log("PASS MCP route ownership: canceled requests release upstream; late discovery preserves edits and deletion");
}

async function checkMcpRequests() {
  const fixture = await createHttpFixtures(), manager = createMcpManager();
  try {
    for (const transport of ["streamable-http", "sse"]) await checkHttpLifetime(manager, fixture, transport);
    await checkEventStream(manager, fixture);
    await checkStdio(manager);
    await checkRouteOwnership(fixture);
    await checkExplicitCancellation(fixture);
  } finally {
    fixture.server.closeAllConnections();
    await new Promise(resolve => fixture.server.close(resolve));
  }
}

module.exports = {checkMcpRequests};
