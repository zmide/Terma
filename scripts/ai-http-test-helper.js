"use strict";

// A bounded, loopback-only provider for integration checks. All credentials are
// synthetic; request bodies stay in memory and no external model is contacted.
const http = require("node:http");
const {requestBody} = require("./mcp-http-test-helper");

async function createAiFixture(apiKey) {
  const active = new Set();
  const requests = [];
  const state = {slow:false, answer:null, rejectReasoning:false, redirectFallback:false,
    stallModels:false, stallChat:false, stallBody:false, failureStatus:0, completed:0, cancelled:0};
  const answer = "Terma Android AI fixture";
  const server = http.createServer(async (request, response) => {
    try {
      const body = request.method === "POST" ? await requestBody(request) : {};
      requests.push({path:request.url, body, authenticated:request.headers.authorization === `Bearer ${apiKey}`});
      if (state.failureStatus) {
        response.writeHead(state.failureStatus, {"Content-Type":"application/json"});
        response.end(JSON.stringify({error:{message:"Synthetic provider failure"}}));
        return;
      }
      if ((request.url === "/v1/models" && state.stallModels)
        || (request.url !== "/v1/models" && state.stallChat)) {
        active.add(response);
        if (state.stallBody) {
          response.writeHead(200, {"Content-Type":"application/json"});
          response.write('{"data":[');
        }
        response.once("close", () => { active.delete(response); state.cancelled++; });
        return;
      }
      if (request.url === "/v1/models") {
        response.writeHead(200, {"Content-Type":"application/json"});
        response.end(JSON.stringify({data:[{id:"android-fixture-model"}]}));
        return;
      }
      if (!["/v1/chat/completions", "/v1/responses"].includes(request.url)) {
        response.writeHead(404).end(); return;
      }
      if (state.rejectReasoning && (body.reasoning || body.reasoning_effort)) {
        response.writeHead(400, {"Content-Type":"application/json"});
        response.end(JSON.stringify({error:{message:"Unsupported reasoning parameter"}}));
        return;
      }
      if (state.redirectFallback) {
        response.writeHead(302, {Location:"http://127.0.0.1:9/blocked"}).end();
        return;
      }
      const responses = request.url.endsWith("/responses");
      const content = state.answer ?? answer;
      const usage = responses ? {input_tokens:19, output_tokens:7, total_tokens:26}
        : {prompt_tokens:19, completion_tokens:7, total_tokens:26};
      if (!body.stream) {
        response.writeHead(200, {"Content-Type":"application/json"});
        response.end(JSON.stringify(responses
          ? {model:"android-fixture-model", output:[{type:"message", content:[{type:"output_text", text:content}]}], usage}
          : {model:"android-fixture-model", choices:[{message:{content}}], usage}));
        return;
      }
      response.writeHead(200, {"Content-Type":"text/event-stream", "Cache-Control":"no-cache"});
      const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      event(responses ? {type:"response.reasoning_summary_text.delta", delta:"Fixture reasoning"}
        : {choices:[{delta:{reasoning_summary:"Fixture reasoning"}}]});
      event(responses ? {type:"response.output_text.delta", delta:content}
        : {choices:[{delta:{content}}]});
      active.add(response);
      let finished = false;
      const timer = setTimeout(() => {
        finished = true; state.completed++;
        if (responses) event({type:"response.completed", response:{model:"android-fixture-model", usage}});
        else { event({model:"android-fixture-model", choices:[], usage}); response.write("data: [DONE]\n\n"); }
        response.end();
      }, state.slow ? 8000 : 120);
      response.once("close", () => {
        clearTimeout(timer); active.delete(response);
        if (!finished) state.cancelled++;
      });
    } catch (error) {
      response.destroy(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject); server.listen(0, "127.0.0.1", resolve);
  });
  return {
    server, state, requests, active, answer, port:server.address().port,
    close() { for (const response of active) response.destroy(); server.closeAllConnections(); server.close(); }
  };
}

module.exports = {createAiFixture};
