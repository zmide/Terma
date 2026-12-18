"use strict";

const http = require("node:http");

function requestBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.once("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch (error) { reject(error); }
    });
    request.once("error", reject);
  });
}

function mcpResult(message) {
  if (message.method === "initialize") return {protocolVersion:"2025-06-18", capabilities:{tools:{}}, serverInfo:{name:"http-fixture", version:"1"}};
  if (message.method === "tools/list") return {tools:[{name:"echo", description:"Echo fixture input", inputSchema:{type:"object", properties:{text:{type:"string"}}}}]};
  if (message.method === "tools/call") return {content:[{type:"text", text:String(message.params?.arguments?.text || "")}], isError:false};
  return {};
}

async function createHttpFixtures(auth = "fixture-secret") {
  const sseClients = new Map();
  const calls = [];
  const active = new Set(), requests = [], held = new Set();
  const state = {toolError:false, dropCalls:false, stallMethod:"", oversizedMethod:"",
    mismatchMethod:"", eventStream:false, keepStreamOpen:false, fragmentResponse:false, holdMethod:"",
    toolDefinitionChanged:false};
  const release = () => { for (const resume of [...held]) resume(); };
  const result = message => {
    if (message.method === "tools/call") calls.push(message.params);
    if (message.method === state.oversizedMethod) return {content:[{type:"text", text:"x".repeat(2_000_001)}]};
    const output = message.method === "tools/call" && state.toolError
      ? {content:[{type:"text", text:"fixture tool failure"}], isError:true}
      : mcpResult(message);
    if (message.method === "tools/list" && state.toolDefinitionChanged)
      output.tools[0].inputSchema.properties.extra = {type:"boolean"};
    return output;
  };
  let nextClient = 1;
  const server = http.createServer(async (request, response) => {
    active.add(response); response.once("close", () => active.delete(response));
    if (request.headers["x-test-auth"] !== auth) { response.writeHead(401).end(); return; }
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "POST" && url.pathname === "/streamable") {
      const message = await requestBody(request);
      requests.push(message.method);
      if (!Number.isFinite(Number(message.id))) { response.writeHead(202).end(); return; }
      const output = result(message);
      if (message.method === state.holdMethod) await new Promise(resolve => {
        const resume = () => { held.delete(resume); resolve(); };
        held.add(resume); response.once("close", resume);
      });
      if (response.destroyed) return;
      if (message.method === state.stallMethod) return;
      if (message.method === "tools/call" && state.dropCalls) { response.destroy(); return; }
      const envelope = {jsonrpc:"2.0", id:message.id + (message.method === state.mismatchMethod ? 100 : 0), result:output};
      if (state.eventStream) {
        response.writeHead(200, {"Content-Type":"text/event-stream"});
        // Ignore foreign responses and notifications, then consume only the expected id.
        const bytes = Buffer.from(`data: ${JSON.stringify({jsonrpc:"2.0",id:9001,result:{foreign:true}})}\n\n` +
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n' +
          `data: ${JSON.stringify(envelope)}\n\n`);
        const finish = () => { if (!state.keepStreamOpen) response.end(); };
        if (state.fragmentResponse) {
          const at = bytes.indexOf(Buffer.from("中"));
          const split = at < 0 ? Math.floor(bytes.length / 2) : at + 1;
          response.write(bytes.subarray(0, split));
          const timer = setTimeout(() => { if (!response.destroyed) { response.write(bytes.subarray(split)); finish(); } }, 2);
          response.once("close", () => clearTimeout(timer));
        } else { response.write(bytes); finish(); }
        return;
      }
      response.writeHead(200, {"Content-Type":"application/json"});
      response.end(JSON.stringify(envelope));
      return;
    }
    if (request.method === "GET" && url.pathname === "/sse") {
      const client = String(nextClient++);
      response.writeHead(200, {"Content-Type":"text/event-stream", "Cache-Control":"no-cache", Connection:"keep-alive"});
      response.write(`event: endpoint\ndata: /messages?client=${client}\n\n`);
      sseClients.set(client, response);
      response.once("close", () => sseClients.delete(client));
      return;
    }
    if (request.method === "POST" && url.pathname === "/messages") {
      const message = await requestBody(request);
      requests.push(message.method);
      response.writeHead(202).end();
      if (Number.isFinite(Number(message.id))) {
        const output = result(message);
        if (message.method !== state.stallMethod)
          sseClients.get(String(url.searchParams.get("client")))?.write(`event: message\ndata: ${JSON.stringify({jsonrpc:"2.0", id:message.id, result:output})}\n\n`);
      }
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {server, calls, state, active, requests, held, release, origin:`http://127.0.0.1:${server.address().port}`};
}

module.exports = {createHttpFixtures, requestBody};
