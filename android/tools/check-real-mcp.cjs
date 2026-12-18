"use strict";

// One discovery and one read-only public-document search from the packaged
// backend. No model, user context, secret header or third-party write tool.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const path = require("node:path");
const {openDevTools, device} = require("./check-runtime.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");
const id = "android_public_docs_" + randomUUID().slice(0, 8);
let cdp;
const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
  method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${
  body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))
}}).then(async r=>({status:r.status,data:await r.json()}))`);
async function call(route, method = "GET", body, status = 200) {
  const result = await api(route, method, body);
  assert.equal(result.status, status, `Public MCP check returned ${result.status} (${result.data?.error_code || "unknown"})`);
  return result.data;
}

async function main() {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/, "Use an owned emulator");
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use a task-owned directory");
  let original, security;
  try {
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    const ui = createWebUiDriver(() => cdp, path.join(process.env.TERMA_ANDROID_CHECK_DIR, "real-mcp"));
    if (await cdp.evaluate(ui.visible(".language-onboarding"))) {
      await ui.touch('.language-onboarding input[value="en-US"]');
      await ui.touch('.language-onboarding button[type="submit"]');
      await ui.wait("!document.querySelector('.language-onboarding')");
    }
    assert.equal((await call("/api/runtime-settings")).distribution, "android");
    original = await call("/api/ai/settings");
    assert.equal(original.api_key_configured, false);
    assert.ok(original.providers.every(provider => !provider.api_key_configured));
    assert.equal(original.mcp_servers.length, 0, "Do not change a user MCP configuration");
    security = await call("/api/security");
    await call("/api/ai/mcp/servers", "POST", {server:{
      id, name:"Public documentation compatibility", enabled:false,
      transport:"streamable-http", url:"https://learn.microsoft.com/api/mcp", timeout_ms:20000
    }});
    const discovery = await call(`/api/ai/mcp/servers/${id}/discover`, "POST", {});
    assert.equal(discovery.server.enabled, false);
    assert.deepEqual(Object.keys(discovery.server.headers || {}), []);
    const tool = discovery.tools.find(item => item.name === "microsoft_docs_search");
    assert.ok(tool, "The documented read-only search tool was not discovered");
    const request = {server_id:id, tool:tool.name,
      arguments:{query:"Windows App SDK application lifecycle documentation"}};
    await call("/api/ai/mcp/call", "POST", request, 409);
    await call(`/api/ai/mcp/servers/${id}`, "PUT", {server:{...discovery.server, enabled:true}});
    const result = await call("/api/ai/mcp/call", "POST", request);
    assert.notEqual(result.isError, true);
    const output = (result.content || []).filter(item => item.type === "text").map(item => item.text).join("\n");
    assert.ok(output.length > 20); assert.match(output, /learn\.microsoft\.com/);
    console.log("PASS APK real HTTPS MCP: public discovery, explicit enable, schema-checked read-only search and returned documentation");
  } finally {
    cdp?.close();
    if (original) {
      cdp = await openDevTools();
      try {
        const servers = (await call("/api/ai/mcp/servers")).servers;
        if (servers.some(server => server.id === id)) await call(`/api/ai/mcp/servers/${id}`, "DELETE");
        assert.deepEqual(await call("/api/ai/settings"), original);
        assert.deepEqual(await call("/api/security"), security);
        console.log("PASS APK public MCP configuration removed; original settings and security preserved");
      } finally { cdp.close(); }
    }
    const port = String(Number(process.env.TERMA_ANDROID_DEBUG_PORT || 18125));
    if (device("forward", "--list").includes("tcp:" + port)) device("forward", "--remove", "tcp:" + port);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
