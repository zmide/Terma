"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const {createAiFixture} = require("./ai-http-test-helper");
const {requestBody} = require("./mcp-http-test-helper");
const {DEFAULT_AI_SETTINGS} = require("../dist/runtime-settings");
const {requestAiChat, requestAiChatStream, requestAiModels} = require("../dist/services/ai-service");
const {handleAiRoutes} = require("../dist/routes/ai-routes");

async function checkAiTransport({cancellationOnly = false} = {}) {
  const fixture = await createAiFixture("fixture-key");
  const settings = {...DEFAULT_AI_SETTINGS, enabled:true, model:"android-fixture-model",
    endpoint:`http://127.0.0.1:${fixture.port}/v1`, timeout_seconds:15};
  const server = http.createServer(async (request, response) => {
    try {
      await handleAiRoutes(request, response, request.url, {
        readJson:requestBody, readRuntimeSettings:() => ({ai:settings}),
        runtimeSettingsFile:"unused", normalizeRuntimeSettings:value => value,
        sendJson:(target, data) => target.end(JSON.stringify(data))
      });
    } catch (error) { response.destroy(error); }
  });
  try {
    if (!cancellationOnly) {
      const result = await requestAiChat({settings, apiKey:"fixture-key", message:"Synthetic response"});
      assert.equal(result.content, fixture.answer);
      assert.deepEqual(result.usage, {input_tokens:19, output_tokens:7, total_tokens:26});
      console.log("PASS AI Responses message content is parsed from the HTTP response body");
      fixture.state.rejectReasoning = true;
      for (const apiType of ["responses", "completions"]) {
        const fallback = await requestAiChat({settings:{...settings, api_type:apiType,
          reasoning_effort:"high"}, apiKey:"fixture-key", message:"Synthetic fallback"});
        assert.equal(fallback.content, fixture.answer);
        assert.deepEqual(fallback.usage, result.usage);
      }
      fixture.state.redirectFallback = true;
      await assert.rejects(requestAiChat({settings:{...settings, reasoning_effort:"high"},
        message:"Synthetic redirect"}), error => error.publicCode === "ai_redirect_blocked");
      fixture.state.redirectFallback = false; fixture.state.rejectReasoning = false;
      for (const perform of [
        options => requestAiModels(options),
        options => requestAiChat({...options, message:"Already cancelled"}),
        options => requestAiChatStream({...options, message:"Already cancelled"}, () => assert.fail("Cancelled request emitted output"))
      ]) {
        const cancelled = new AbortController(); cancelled.abort();
        const before = fixture.requests.length;
        await assert.rejects(perform({settings, signal:cancelled.signal}), error => error.publicCode === "ai_cancelled");
        assert.equal(fixture.requests.length, before);
      }
      console.log("PASS AI reasoning fallback body, redirect rejection and pre-cancelled requests");
    }
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    fixture.state.slow = true;
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/ai/chat`, {
      method:"POST", signal:controller.signal, headers:{"Content-Type":"application/json"},
      body:JSON.stringify({message:"Synthetic cancellation", mode:"chat"})
    });
    const reader = response.body.getReader();
    assert.ok((await reader.read()).value.length > 0);
    controller.abort();
    await reader.cancel().catch(error => {
      assert.ok(error.name === "AbortError" || error.name === "TypeError");
    });
    for (let count = 0; count < 20 && fixture.active.size; count++)
      await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(fixture.active.size, 0, "Closing the browser stream must cancel the provider request");
    assert.equal(fixture.state.cancelled, 1);
    assert.equal(fixture.state.completed, 0);
    console.log("PASS AI disconnect aborts its upstream request and does not retry");
    fixture.state.slow = false;
    for (const kind of ["models", "chat"]) {
      fixture.state.stallModels = kind === "models";
      fixture.state.stallChat = kind === "chat";
      const abort = new AbortController();
      const before = fixture.requests.length;
      const pending = fetch(`http://127.0.0.1:${server.address().port}/api/ai/${kind}`, {
        method:"POST", signal:abort.signal, headers:{"Content-Type":"application/json"},
        body:JSON.stringify({message:"Synthetic cancellation", mode:"chat", stream:false})
      });
      const rejected = assert.rejects(pending, error => error.name === "AbortError");
      for (let count = 0; count < 50 && !fixture.active.size; count++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fixture.active.size, 1);
      abort.abort(); await rejected;
      for (let count = 0; count < 50 && fixture.active.size; count++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fixture.active.size, 0);
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.equal(fixture.requests.length, before + 1, "Cancelled request must not retry");
    }
    fixture.state.stallChat = false;
    fixture.state.stallModels = false;
    console.log("PASS AI model discovery and non-streaming disconnect release upstream requests");

    const cancelledRetry = new AbortController();
    fixture.state.failureStatus = 503;
    const beforeRetry = fixture.requests.length;
    const retry = requestAiModels({settings, signal:cancelledRetry.signal});
    const retryRejected = assert.rejects(retry, error => error.publicCode === "ai_cancelled");
    for (let count = 0; count < 30 && fixture.requests.length === beforeRetry; count++) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 40));
    cancelledRetry.abort(); await retryRejected;
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(fixture.requests.length, beforeRetry + 1);
    fixture.state.failureStatus = 0;
    console.log("PASS AI cancellation interrupts retry backoff without another provider call");

    for (const stallBody of [false, true]) {
      fixture.state.stallModels = true; fixture.state.stallBody = stallBody;
      const before = fixture.requests.length, started = Date.now();
      await assert.rejects(requestAiModels({settings:{...settings, timeout_seconds:5}}),
        error => error.publicCode === "ai_timeout" && error.statusCode === 504);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 4800 && elapsed < 7500, `Model deadline took ${elapsed}ms`);
      for (let count = 0; count < 50 && fixture.active.size; count++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fixture.active.size, 0);
      assert.equal(fixture.requests.length, before + 1);
    }
    console.log("PASS AI model deadline bounds both response headers and body, including retries");
  } finally {
    server.closeAllConnections(); server.close(); fixture.close();
  }
}

if (require.main === module) checkAiTransport({
  cancellationOnly:process.argv.includes("--cancellation-only")
}).catch(error => { console.error(error); process.exitCode = 1; });

module.exports = {checkAiTransport};
