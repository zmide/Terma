"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const {randomUUID} = require("node:crypto");
const {setTimeout:delay} = require("node:timers/promises");
const {handleAiRoutes} = require("../dist/routes/ai-routes");
const {createAiRequestOwners} = require("../dist/services/ai-request-owners");
const {DEFAULT_AI_SETTINGS} = require("../dist/runtime-settings");
const {createAiFixture} = require("./ai-http-test-helper");
const {requestBody} = require("./mcp-http-test-helper");
const {loadFrontendService} = require("./frontend-service-test-helper");

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("AI request did not reach the expected bounded state");
}

function checkOwners() {
  let now = 0;
  const owners = createAiRequestOwners("AI", () => now);
  const id = randomUUID(), controller = new AbortController();
  const release = owners.own("one", id, controller);
  owners.cancel("two", id);
  assert.equal(controller.signal.aborted, false);
  assert.throws(() => owners.own("one", id, new AbortController()),
    error => error.publicCode === "ai_request_conflict");
  owners.cancel("one", id);
  assert.equal(controller.signal.aborted, true);
  release();
  owners.cancel("one", id);
  const early = new AbortController();
  owners.own("one", id, early);
  assert.equal(early.signal.aborted, true);
  now = 15001;
  const next = new AbortController();
  owners.own("one", id, next)();
  assert.equal(next.signal.aborted, false);
  for (const invalid of ["", null, [], ["invalid"], "x".repeat(10000)])
    assert.throws(() => owners.cancel("one", invalid), error => error.publicCode === "ai_request_invalid");
  assert.throws(() => owners.cancel("", randomUUID()), error => error.publicCode === "ai_request_invalid");
  for (let count = 0; count < 128; count++) owners.cancel("capacity", randomUUID());
  assert.throws(() => owners.cancel("capacity", randomUUID()), error => error.publicCode === "ai_request_limit");
  now += 15001;
  owners.cancel("capacity", randomUUID());
}

async function checkAiRequestCancellation() {
  checkOwners();
  const fixture = await createAiFixture("ai-cancel-fixture");
  const settings = {...DEFAULT_AI_SETTINGS, enabled:true, model:"android-fixture-model",
    api_key:"ai-cancel-fixture", endpoint:`http://127.0.0.1:${fixture.port}/v1`, timeout_seconds:15};
  const server = http.createServer(async (request, response) => {
    try {
      const handled = await handleAiRoutes(request, response, request.url, {
        readJson:requestBody, readRuntimeSettings:() => ({ai:settings}),
        runtimeSettingsFile:"unused", normalizeRuntimeSettings:value => value,
        requestAuthenticationBinding:req => String(req.headers["x-fixture-session"] || ""),
        isDesktopRequest:() => false, isDirectLoopbackRequest:() => true,
        sendJson:(target, value, status = 200) => {
          target.writeHead(status, {"Content-Type":"application/json"});
          target.end(JSON.stringify(value));
        }
      });
      if (!handled) response.writeHead(404).end();
    } catch (error) {
      response.writeHead(error.statusCode || 500, {"Content-Type":"application/json"});
      response.end(JSON.stringify({error_code:error.publicCode || "request_failed"}));
    }
  });
  const {withRequestCancellation} = loadFrontendService("frontend/src/shared/api/request-cancellation.ts");
  const fallback = loadFrontendService("frontend/src/shared/api/request-cancellation.ts",
    {crypto:{getRandomValues:require("node:crypto").webcrypto.getRandomValues.bind(require("node:crypto").webcrypto)}});
  await fallback.withRequestCancellation("ai", new AbortController().signal,
    () => assert.fail("A completed request must not send cancellation"),
    async headers => assert.match(headers["X-Terma-Ai-Request"],
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
  const {streamResponse} = loadFrontendService("frontend/src/features/assistant/stream-service.ts");
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = async (route, body, session = "current", headers = {}) =>
      fetch(origin + route, {method:"POST", headers:{"Content-Type":"application/json",
        "x-fixture-session":session, ...headers}, body:JSON.stringify(body)});
    for (const kind of ["stream", "models", "chat"]) {
      fixture.state.slow = kind === "stream";
      fixture.state.stallModels = kind === "models";
      fixture.state.stallChat = kind === "chat";
      const controller = new AbortController(), before = fixture.requests.length;
      let activeId, cancelCalls = 0;
      const operation = withRequestCancellation("ai", controller.signal, async (route, options, signal) => {
        cancelCalls++;
        assert.ok(signal && !signal.aborted);
        const response = await fetch(origin + route, {...options, signal,
          headers:{"Content-Type":"application/json", "x-fixture-session":"current"}});
        assert.equal(response.status, 200);
        return response.json();
      }, async headers => {
        activeId = headers["X-Terma-Ai-Request"];
        // Intentionally retain this HTTP connection after the browser signal.
        // Only the production cancellation endpoint can stop its provider.
        const response = await post("/api/ai/" + (kind === "models" ? "models" : "chat"),
          {message:"Synthetic retained request", mode:"chat", stream:kind === "stream"}, "current", headers);
        return {status:response.status, text:await response.text()};
      });
      await until(() => fixture.active.size === 1);
      assert.equal((await post("/api/ai/cancel", {request_id:activeId}, "other")).status, 200);
      assert.equal((await post("/api/ai/mcp/cancel", {request_id:activeId})).status, 200);
      assert.equal(fixture.active.size, 1, "Another session or MCP scope cancelled this model");
      const duplicate = await post("/api/ai/models", {}, "current", {"X-Terma-Ai-Request":activeId});
      assert.equal(duplicate.status, 409);
      assert.equal((await duplicate.json()).error_code, "ai_request_conflict");
      const started = Date.now();
      controller.abort();
      const result = await operation;
      await until(() => fixture.active.size === 0);
      assert.ok(Date.now() - started < 2000, "Explicit cancel waited for the provider timeout");
      assert.equal(cancelCalls, 1);
      assert.equal(fixture.requests.length, before + 1, "Cancelled model request retried");
      assert.equal(result.status, kind === "stream" ? 200 : 499);
      if (kind === "stream") assert.doesNotMatch(result.text, /event:done/);
      else assert.equal(JSON.parse(result.text).error_code, "ai_cancelled");
      console.log("PASS AI explicit cancellation of retained " + kind + " request; session/scope isolation and no retry");
    }
    fixture.state.slow = true;
    fixture.state.stallModels = fixture.state.stallChat = false;
    let cutCancelCalls = 0, deltas = 0;
    await withRequestCancellation("ai", new AbortController().signal, async (route, options, signal) => {
      cutCancelCalls++;
      const response = await fetch(origin + route, {...options, signal,
        headers:{"Content-Type":"application/json", "x-fixture-session":"current"}});
      assert.equal(response.status, 200);
    }, async (headers, cancel) => {
      const response = await post("/api/ai/chat",
        {message:"Synthetic command cutoff", mode:"agent"}, "current", headers);
      await streamResponse(response, {onDelta:() => {deltas++; return false;}}, key => key, cancel);
    });
    await until(() => fixture.active.size === 0);
    assert.equal(cutCancelCalls, 1);
    assert.equal(deltas, 1);
    fixture.state.slow = false;
    const id = randomUUID(), before = fixture.requests.length;
    for (let count = 0; count < 2; count++)
      assert.equal((await post("/api/ai/cancel", {request_id:id})).status, 200);
    const early = await post("/api/ai/models", {}, "current", {"X-Terma-Ai-Request":id});
    assert.equal(early.status, 499);
    assert.equal(fixture.requests.length, before);
    const fresh = await post("/api/ai/models", {}, "current", {"X-Terma-Ai-Request":randomUUID()});
    assert.equal(fresh.status, 200);
    assert.equal((await fresh.json()).models.length, 1);
    const invalid = await post("/api/ai/cancel", {request_id:"invalid"});
    assert.equal(invalid.status, 400);
    const unbound = await post("/api/ai/cancel", {request_id:randomUUID()}, "");
    assert.equal(unbound.status, 400);
    const preCancelled = new AbortController(); preCancelled.abort();
    await assert.rejects(withRequestCancellation("ai", preCancelled.signal,
      () => assert.fail("Pre-cancelled request sent a cancellation"),
      () => assert.fail("Pre-cancelled request reached a provider")), error => error.name === "AbortError");
    const failure = new AbortController();
    const failed = withRequestCancellation("ai", failure.signal,
      async () => {throw Error("Synthetic cancellation delivery failure");},
      async () => {failure.abort();});
    await assert.rejects(failed, /Synthetic cancellation delivery failure/);
    console.log("PASS AI early stream cutoff, early/repeated cancel, fresh request, malformed/unbound identifiers, bounded ownership and cancel delivery failure");
  } finally {
    fixture.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

if (require.main === module) checkAiRequestCancellation().catch(error => {
  console.error(error); process.exitCode = 1;
});
module.exports = {checkAiRequestCancellation};
