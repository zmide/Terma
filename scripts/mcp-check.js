"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {createHttpFixtures} = require("./mcp-http-test-helper");
const {createMcpManager, normalizeServer} = require("../dist/services/mcp-service");
const {handleAiRoutes} = require("../dist/routes/ai-routes");
const {publicAiSettings} = require("../dist/services/ai-service");
const {loadFrontendService} = require("./frontend-service-test-helper");
const {EventEmitter} = require("node:events");
const routeRequest = method => Object.assign(new EventEmitter(), {method});
const routeResponse = () => new EventEmitter();

(async () => {
  await require("./mcp-request-check").checkMcpRequests();
  const server = {
    id:"fixture",
    name:"Fixture MCP",
    transport:"stdio",
    command:process.execPath,
    args:[path.join(__dirname, "mcp-fixture-server.js")],
    enabled:true,
    timeout_ms:5000
  };
  const manager = createMcpManager();
  const discovered = await manager.discover(server);
  assert.equal(discovered.tools.length, 1);
  assert.equal(discovered.tools[0].name, "echo");
  const called = await manager.call(server, "echo", {text:"hello"});
  assert.equal(called.content?.[0]?.text, "hello");
  assert.equal(manager.calls()[0]?.ok, true);
  const fixtures = await createHttpFixtures();
  try {
    for (const [transport, route] of [["streamable-http", "streamable"], ["sse", "sse"]]) {
      const remote = {id:`fixture-${transport}`, name:`Fixture ${transport}`, transport, url:`${fixtures.origin}/${route}`, headers:{"X-Test-Auth":"fixture-secret"}, enabled:true, timeout_ms:5000};
      const remoteDiscovered = await manager.discover(remote);
      assert.equal(remoteDiscovered.tools[0]?.name, "echo", `${transport} should discover tools`);
      const remoteCalled = await manager.call(remote, "echo", {text:transport});
      assert.equal(remoteCalled.content?.[0]?.text, transport, `${transport} should call tools`);
      fixtures.state.toolError = true;
      const failed = await manager.call(remote, "echo", {text:"failure"});
      assert.equal(failed.isError, true);
      assert.equal(manager.calls()[0].ok, false, "Tool errors must not be audited as success");
      fixtures.state.toolError = false;
      if (transport === "streamable-http") {
        fixtures.state.dropCalls = true;
        const count = fixtures.calls.length;
        await assert.rejects(manager.call(remote, "echo", {text:"lost response"}));
        assert.equal(fixtures.calls.length, count + 1, "A lost tool response must never replay a possibly completed action");
        fixtures.state.dropCalls = false;
      }
    }
  } finally {
    await new Promise(resolve => fixtures.server.close(resolve));
  }
  assert.equal(normalizeServer({id:"legacy-http", name:"Legacy", transport:"http", url:"http://127.0.0.1/mcp", enabled:false}).transport, "streamable-http");
  assert.throws(() => normalizeServer({id:"bad-header", name:"Bad", transport:"sse", url:"http://127.0.0.1/sse", headers:{Host:"other"}}), /Terma/);
  const publicRemote = publicAiSettings({mcp_servers:[{id:"secret", name:"Secret", transport:"streamable-http", url:"http://127.0.0.1/mcp", headers:{Authorization:"Bearer secret"}}]});
  assert.equal(publicRemote.mcp_servers[0].headers.Authorization, "");
  assert.doesNotMatch(JSON.stringify(publicRemote), /Bearer secret/);
  let routeBody = null;
  let runtime = {ai:{mcp_servers:[server]}};
  await handleAiRoutes(routeRequest("POST"), routeResponse(), "/api/ai/mcp/servers/fixture/discover", {
    isDesktopRequest:() => true,
    isDirectLoopbackRequest:() => false,
    readJson:async () => ({}),
    readRuntimeSettings:() => runtime,
    writeRuntimeSettings:(_file, value) => { runtime = value; },
    normalizeRuntimeSettings:value => value,
    runtimeSettingsFile:"fixture",
    sendJson:(_response, value) => { routeBody = value; }
  });
  assert.equal(routeBody?.tools?.[0]?.name, "echo");
  assert.equal(runtime.ai.mcp_servers[0].tools[0].name, "echo");
  const {createMcpService} = loadFrontendService("frontend/src/features/assistant/mcp-service.ts");
  const client = createMcpService({now:() => 1, request:async (pathname, options) => {
    await handleAiRoutes(routeRequest(options.method), routeResponse(), pathname, {
      isDesktopRequest:() => true, isDirectLoopbackRequest:() => false,
      readJson:async () => JSON.parse(options.body),
      readRuntimeSettings:() => runtime, runtimeSettingsFile:"fixture",
      sendJson:(_response, value) => { routeBody = value; }
    });
    return routeBody;
  }});
  const displayed = await client.call({server:"fixture", tool:"echo", arguments:{text:"visible tool result"}});
  assert.equal(displayed.called, true);
  assert.equal(displayed.failed, false);
  assert.match(displayed.output, /visible tool result/);
  const failedClient = createMcpService({now:() => 1, request:async () => ({
    content:[{type:"text", text:"fixture tool failure"}], isError:true
  })});
  const failed = await failedClient.call({server:"fixture", tool:"echo", arguments:{}});
  assert.equal(failed.called, true);
  assert.equal(failed.failed, true);
  assert.match(failed.output, /fixture tool failure/);
  runtime = {ai:{mcp_servers:[{id:"remote-secret", name:"Remote secret", transport:"streamable-http", url:"http://127.0.0.1/mcp", headers:{Authorization:"Bearer saved-secret"}, enabled:false, timeout_ms:5000}]}};
  await handleAiRoutes(routeRequest("PUT"), routeResponse(), "/api/ai/mcp/servers/remote-secret", {
    isDesktopRequest:() => true,
    isDirectLoopbackRequest:() => false,
    readJson:async () => ({server:{id:"remote-secret", name:"Renamed", transport:"streamable-http", url:"http://127.0.0.1/mcp", headers:{Authorization:""}, enabled:false, timeout_ms:5000}}),
    readRuntimeSettings:() => runtime,
    writeRuntimeSettings:(_file, value) => { runtime = value; },
    normalizeRuntimeSettings:value => value,
    runtimeSettingsFile:"fixture",
    sendJson:(_response, value) => { routeBody = value; }
  });
  assert.equal(runtime.ai.mcp_servers[0].headers.Authorization, "Bearer saved-secret");
  assert.equal(routeBody.server.headers.Authorization, "");
  assert.doesNotMatch(JSON.stringify(routeBody), /saved-secret/);
  assert.throws(() => normalizeServer({...server, command:"node; rm -rf /"}), /Shell/);
  console.log("MCP service check passed: stdio, HTTP/SSE, Streamable HTTP, secret headers, tool calls, audit records, and command boundaries");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
