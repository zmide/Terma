"use strict";

// Dedicated emulator: fixture providers only, no user settings or external tools.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const {createAiFixture} = require("../../scripts/ai-http-test-helper");
const {createHttpFixtures} = require("../../scripts/mcp-http-test-helper");
const prefix = "android_ai_" + randomUUID().slice(0, 8);
const secret = randomUUID(), mcpSecret = randomUUID();
let cdp, baseline, storage, runtime, security, ownedFile, ownedPidFile, provider, mcp;
const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
  method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${
    body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))
  }}).then(async r=>({status:r.status,data:await r.json()}))`);
async function call(route, method = "GET", body, status = 200) {
  const result = await api(route, method, body);
  assert.equal(result.status, status, `${method} ${route} returned ${result.status}: ${JSON.stringify(result.data)}`);
  return result.data;
}
async function stream(body) {
  return cdp.evaluate(`fetch('/api/ai/chat',{method:'POST',headers:{'Content-Type':'application/json'},
    body:${JSON.stringify(JSON.stringify(body))}}).then(async r=>({status:r.status,text:await r.text()}))`);
}
async function configureProvider() {
  await call("/api/ai/settings", "PUT", {ai:{
    enabled:true, active_provider_id:prefix,
    providers:[{id:prefix, name:prefix, endpoint:`http://10.0.2.2:${provider.port}/v1`,
      model:"android-fixture-model", api_type:"responses", api_key:secret}],
    api_key:secret, timeout_seconds:15, terminal_ai_permission:"confirm",
    user_skills:[], mcp_servers:[]
  }});
}
async function checkChat() {
  await configureProvider();
  const masked = await call("/api/ai/settings");
  assert.equal(masked.api_key_configured, true);
  assert.ok(!JSON.stringify(masked).includes(secret));
  await call("/api/ai/settings", "PUT", {ai:masked});
  assert.deepEqual((await call("/api/ai/models", "POST", {})).models, ["android-fixture-model"]);
  assert.equal(provider.requests.at(-1).authenticated, true, "Masked settings save lost the provider key");
  for (const apiType of ["responses", "completions"]) {
    const body = {message:"Check fixture", mode:"chat", locale:"en-US",
      contexts:[{source:"terminal", title:"Synthetic output", text:"password=fixture-private-value\nsafe output"}],
      ai:{api_type:apiType}};
    assert.equal((await call("/api/ai/chat", "POST", {...body, stream:false})).content, provider.answer);
    const result = await stream(body);
    assert.equal(result.status, 200);
    assert.match(result.text, /event:reasoning/); assert.match(result.text, /event:delta/);
    assert.match(result.text, /event:done/); assert.match(result.text, /"total_tokens":26|"total":26/);
    const outgoing = JSON.stringify(provider.requests.at(-1).body);
    assert.doesNotMatch(outgoing, /fixture-private-value/);
    assert.match(outgoing, /\[REDACTED\]/);
  }
  assert.equal(await cdp.evaluate("fetch('/api/ai/settings',{credentials:'omit'}).then(r=>r.status)"), 401);
  console.log("PASS APK AI model discovery, masked-key preservation, Responses/Completions, streaming, usage and context redaction");

  const skill = {id:prefix, name:prefix, description:"Synthetic workflow", prompt:"ANDROID_SKILL_FIXTURE", enabled:true};
  await call("/api/ai/skills", "POST", skill);
  await call("/api/ai/chat", "POST", {message:"Skill check", mode:"agent", stream:false});
  assert.match(JSON.stringify(provider.requests.at(-1).body), /ANDROID_SKILL_FIXTURE/);
  await call("/api/ai/skills/" + prefix, "PUT", {...skill, enabled:false});
  await call("/api/ai/chat", "POST", {message:"Skill disabled check", mode:"agent", stream:false});
  assert.doesNotMatch(JSON.stringify(provider.requests.at(-1).body), /ANDROID_SKILL_FIXTURE/);
  await call("/api/ai/skills/" + prefix, "DELETE");
  console.log("PASS APK user Skills create/update/remove and enabled-only prompt inclusion");

  provider.state.slow = true;
  const cancelled = await cdp.evaluate(`(async()=>{
    const controller=new AbortController(),id=crypto.randomUUID();
    const response=await fetch('/api/ai/chat',{method:'POST',signal:controller.signal,
      headers:{'Content-Type':'application/json','X-Terma-Ai-Request':id},
      body:JSON.stringify({message:'Cancellation fixture',mode:'chat'})});
    const reader=response.body.getReader(),first=await reader.read();
    const stopped=await fetch('/api/ai/cancel',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({request_id:id})});
    controller.abort();await reader.cancel().catch(()=>{});
    return first.value.length>0&&stopped.status===200;
  })()`);
  assert.equal(cancelled, true);
  for (let attempt = 0; attempt < 20 && provider.active.size; attempt++) await delay(100);
  assert.equal(provider.active.size, 0, "Stopping the browser stream must cancel its provider request");
  assert.ok(provider.state.cancelled > 0);
  provider.state.slow = false;
  assert.equal(await cdp.evaluate("fetch('/api/ai/cancel',{method:'POST',credentials:'omit',headers:{'Content-Type':'application/json'},body:JSON.stringify({request_id:crypto.randomUUID()})}).then(r=>r.status)"), 401);
  console.log("PASS APK explicit AI cancellation releases its active provider stream; unauthenticated cancel rejected");
}

async function checkRequestLifetime() {
  for (const kind of ["models", "chat"]) {
    provider.state.stallModels = kind === "models";
    provider.state.stallChat = kind === "chat";
    const before = provider.requests.length;
    const cancelled = await cdp.evaluate(`(async()=>{
      const controller=new AbortController(),id=crypto.randomUUID();let cancellation;
      const timer=setTimeout(()=>{
        cancellation=fetch('/api/ai/cancel',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({request_id:id})}).then(r=>r.status);
        controller.abort();
      },500);
      try{await fetch('/api/ai/${kind}',{method:'POST',signal:controller.signal,
        headers:{'Content-Type':'application/json','X-Terma-Ai-Request':id},body:JSON.stringify({
          message:'Synthetic disconnect',mode:'chat',stream:false})});return false;}
      catch(error){return error.name==='AbortError'&&await cancellation===200;}finally{clearTimeout(timer);}
    })()`);
    assert.equal(cancelled, true);
    for (let attempt = 0; attempt < 30 && provider.active.size; attempt++) await delay(50);
    assert.equal(provider.active.size, 0);
    assert.equal(provider.requests.length, before + 1, "Cancelled APK request retried");
  }
  provider.state.stallModels = provider.state.stallChat = false;
  const beforeEarly = provider.requests.length;
  const early = await cdp.evaluate(`(async()=>{
    const id=crypto.randomUUID(),headers={'Content-Type':'application/json'};
    for(let i=0;i<2;i++){
      const result=await fetch('/api/ai/cancel',{method:'POST',headers,body:JSON.stringify({request_id:id})});
      if(result.status!==200)return result.status;
    }
    return fetch('/api/ai/models',{method:'POST',headers:{...headers,'X-Terma-Ai-Request':id},body:'{}'}).then(r=>r.status);
  })()`);
  assert.equal(early, 499);
  assert.equal(provider.requests.length, beforeEarly, "Early cancel reached the model provider");
  provider.state.stallChat = false;
  provider.state.stallModels = true;
  const started = Date.now(), before = provider.requests.length;
  const timedOut = await api("/api/ai/models", "POST", {ai:{timeout_seconds:5}});
  assert.equal(timedOut.status, 504); assert.equal(timedOut.data.error_code, "ai_timeout");
  assert.ok(Date.now() - started < 7500);
  assert.equal(provider.requests.length, before + 1);
  provider.state.stallModels = false;
  for (let attempt = 0; attempt < 30 && provider.active.size; attempt++) await delay(50);
  assert.equal(provider.active.size, 0);
  console.log("PASS APK model timeout, early/repeated cancel and model/non-streaming explicit cancellation without retries");
}

async function checkMcp() {
  const base = "/api/ai/mcp/servers";
  for (const transport of process.argv.includes("--stdio-only") ? ["stdio"] : ["streamable-http", "sse", "stdio"]) {
    Object.assign(mcp.state, {eventStream:transport === "streamable-http",
      keepStreamOpen:transport === "streamable-http", fragmentResponse:transport === "streamable-http"});
    const id = prefix + "_" + transport, fixture = {
      id, name:id, transport, enabled:false, timeout_ms:transport === "stdio" ? 15000 : 6000
    };
    if (transport === "stdio") {
      const root = (await call("/api/server-files")).entries[0];
      const workspace = root.path;
      const name = prefix + ".sh";
      assert.ok(!(await call("/api/server-files?path=" + encodeURIComponent(workspace))).entries.some(item => item.name === name));
      ownedFile = workspace + "/" + name;
      ownedPidFile = ownedFile + ".pid";
      await call("/api/server-files/create", "POST", {directory:workspace, name, type:"file"});
      await call("/api/server-files/text", "POST", {path:ownedFile, content:stdioFixture()});
      assert.match(root.display_path, /^\/data\/(?:data|user\/0)\/com\.zmide\.terma\/files\/data\/files$/);
      Object.assign(fixture, {command:"/system/bin/sh", args:[root.display_path + "/" + name]});
    } else Object.assign(fixture, {
      url:`http://10.0.2.2:${mcp.server.address().port}/${transport === "sse" ? "sse" : "streamable"}`,
      headers:{"x-test-auth":mcpSecret}
    });
    await call(base, "POST", {server:fixture});
    if (transport !== "stdio") await checkMcpCancellation(fixture, "discover");
    const discovered = await call(`${base}/${id}/discover`, "POST", {});
    assert.equal(discovered.server.enabled, false);
    assert.equal(discovered.tools.length, 1); assert.equal(discovered.tools[0].name, "echo");
    if (transport !== "stdio") assert.equal(discovered.server.headers["x-test-auth"], "");
    await call("/api/ai/mcp/call", "POST", {server_id:id, tool:"echo", arguments:{text:"fixture"}}, 409);
    const enabled = {...discovered.server, enabled:true};
    await call(`${base}/${id}`, "PUT", {server:enabled});
    const result = await call("/api/ai/mcp/call", "POST", {server_id:id, tool:"echo", arguments:{text:"Android 中文🙂"}});
    assert.equal(result.content[0].text, transport === "stdio" ? "Android 中文🙂 stdio fixture" : "Android 中文🙂");
    if (transport === "stdio") {
      const root = (await call("/api/server-files")).entries[0];
      const held = {...enabled, args:[...enabled.args, "hold",
        root.display_path + "/" + ownedPidFile.split("/").at(-1)]};
      await call(`${base}/${id}`, "PUT", {server:held});
      await checkStdioCancellation(held);
      await call(`${base}/${id}`, "PUT", {server:{...enabled, args:[...enabled.args, "oversize"]}});
      const oversized = await call("/api/ai/mcp/call", "POST",
        {server_id:id, tool:"echo", arguments:{text:"fixture"}}, 502);
      assert.equal(oversized.error_code, "mcp_response_limit");
      await call(`${base}/${id}`, "PUT", {server:enabled});
      console.log("PASS APK MCP stdio cancellation terminates its owned shell and real sleep child");
    } else {
      await checkMcpCancellation(enabled, "call");
      mcp.state.oversizedMethod = "tools/call";
      try {
        const oversized = await call("/api/ai/mcp/call", "POST",
          {server_id:id, tool:"echo", arguments:{text:"fixture"}}, 502);
        assert.equal(oversized.error_code, "mcp_response_limit");
      } finally { mcp.state.oversizedMethod = ""; }
    }
    console.log(`PASS APK MCP ${transport}: fragmented Unicode/persistent HTTP SSE where applicable, and oversized responses rejected`);
    await call("/api/ai/mcp/call", "POST", {server_id:id, tool:"unknown", arguments:{}}, 409);
    await call("/api/ai/mcp/call", "POST", {server_id:id, tool:"echo", arguments:{text:3}}, 400);
    await checkMcpRefresh(enabled);
    await call(`${base}/${id}`, "DELETE");
    console.log(`PASS APK MCP ${transport}: discovery while disabled, authenticated call, secret placeholders, tool and schema boundaries`);
  }
}

async function checkStdioCancellation(server) {
  const key = prefix + "_cancellation", requestId = randomUUID();
  const route = "/api/server-files/text?path=" + encodeURIComponent(ownedPidFile);
  await cdp.evaluate(`(()=>{
    const controller=new AbortController();
    globalThis[${JSON.stringify(key)}]={controller,result:fetch('/api/ai/mcp/call',{
      method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json',
        'X-Terma-Mcp-Request':${JSON.stringify(requestId)}},
      body:JSON.stringify({server_id:${JSON.stringify(server.id)},tool:'echo',arguments:{text:'Synthetic cancel'}})
    }).then(()=>false,error=>error.name==='AbortError')};return true;
  })()`);
  try {
    let pids;
    for (let attempt = 0; attempt < 50 && !pids; attempt++) {
      const directory = await call("/api/server-files?path=" +
        encodeURIComponent(ownedPidFile.slice(0, ownedPidFile.lastIndexOf("/"))));
      if (directory.entries.some(item => item.path === ownedPidFile)) {
        const output = await call(route);
        if (output.content.trim()) pids = output.content.trim().split(" ");
      }
      if (!pids) await delay(100);
    }
    assert.equal(pids?.length, 2, "MCP tool must reach its real child before cancellation");
    for (const pid of pids) assert.match(pid, /^\d+$/);
    const before = device("shell", "run-as", "com.zmide.terma", "cat", ...pids.map(pid => `/proc/${pid}/stat`));
    assert.equal(before.split("\n").length, 2);
    assert.doesNotMatch(before, /\) Z /, "Fixture exited before cancellation");
    assert.ok(before.split("\n").every(line =>
      line.slice(line.lastIndexOf(")") + 2).split(" ")[2] === pids[0]),
    "Both fixture processes must belong to the spawned MCP group");
    const started = Date.now();
    assert.equal(await cdp.evaluate(`(async()=>{
      const state=globalThis[${JSON.stringify(key)}];state.controller.abort();return await state.result;
    })()`), true);
    await call("/api/ai/mcp/cancel", "POST", {request_id:requestId});
    let running = "";
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        running = device("shell", "run-as", "com.zmide.terma", "cat", ...pids.map(pid => `/proc/${pid}/stat`));
      } catch (error) {
        if (error.status !== 1 || !/No such file or directory/.test(String(error.stderr))) throw error;
        running = String(error.stdout || "").trim();
      }
      if (!running || running.split("\n").every(line => /\) Z /.test(line))) break;
      assert.ok(attempt < 39, "Canceled MCP shell descendant survived");
      await delay(50);
    }
    assert.ok(Date.now() - started < 5000, `MCP cancellation/process audit took ${Date.now() - started} ms`);
    console.log(`PASS APK MCP stdio: both live processes exited ${Date.now() - started} ms after explicit cancellation`);
  } finally {
    await cdp.evaluate(`(()=>{globalThis[${JSON.stringify(key)}]?.controller.abort();
      delete globalThis[${JSON.stringify(key)}];return true;})()`);
  }
}

async function checkMcpRefresh(server) {
  const route = `/api/ai/mcp/servers/${server.id}`;
  await call(route, "PUT", {server:{...server,
    tools:server.tools.map(tool => ({...tool, enabled:false, requires_approval:false}))}});
  await call("/api/ai/mcp/call", "POST", {server_id:server.id, tool:"echo", arguments:{text:"fixture"}}, 409);
  const refreshed = await call(route + "/discover", "POST", {});
  assert.equal(refreshed.tools[0].enabled, false);
  assert.equal(refreshed.tools[0].requires_approval, false);
  if (server.transport !== "stdio") {
    mcp.state.toolDefinitionChanged = true;
    try {
      const changed = await call(route + "/discover", "POST", {});
      assert.equal(changed.tools[0].enabled, false);
      assert.equal(changed.tools[0].requires_approval, true);
    } finally { mcp.state.toolDefinitionChanged = false; }
  }
  console.log(`PASS APK MCP ${server.transport}: rediscovery preserves disabled tools and rechecks changed definitions`);
}

async function checkMcpCancellation(server, kind) {
  const stdio = server.transport === "stdio";
  const method = kind === "discover" ? "tools/list" : "tools/call";
  const before = mcp.requests.length, calls = mcp.calls.length;
  if (!stdio) mcp.state.stallMethod = method;
  try {
    const route = kind === "discover" ? `/api/ai/mcp/servers/${server.id}/discover` : "/api/ai/mcp/call";
    const cancelled = await cdp.evaluate(`(async()=>{
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),700);
      try{await fetch(${JSON.stringify(route)},{method:'POST',signal:controller.signal,
        headers:{'Content-Type':'application/json'},body:JSON.stringify({
          server_id:${JSON.stringify(server.id)},tool:'echo',arguments:{text:'Synthetic cancel'}})});
        return false;}catch(error){return error.name==='AbortError';}finally{clearTimeout(timer);}
    })()`);
    assert.equal(cancelled, true);
    if (!stdio) {
      assert.ok(mcp.requests.slice(before).includes(method), "Cancellation did not reach the intended MCP stage");
      for (let attempt = 0; attempt < 30 && mcp.active.size; attempt++) await delay(50);
      assert.equal(mcp.active.size, 0);
      assert.equal(mcp.calls.length, calls + (kind === "call" ? 1 : 0));
    }
    console.log(`PASS APK MCP ${server.transport} ${kind}: browser cancellation releases backend work without retry`);
  } finally { mcp.state.stallMethod = ""; }
}

function stdioFixture() {
  return String.raw`while IFS= read -r line; do
  # The fixture consumes this client's fixed JSON-RPC envelope. Android's sed
  # regex can reject a valid line containing supplementary Unicode characters.
  id=$(printf '%s\n' "$line" | /system/bin/cut -d, -f2 | /system/bin/cut -d: -f2)
  case "$id" in ''|*[!0-9]*) continue ;; esac
  case "$line" in
    *'"method":"initialize"'*) result='{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"android-shell-fixture","version":"1"}}' ;;
    *'"method":"tools/list"'*) result='{"tools":[{"name":"echo","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}}}]}' ;;
    *'"method":"tools/call"'*)
      if [ "$1" = hold ]; then
        /system/bin/sleep 20 &
        child=$!
        printf '%s %s' "$$" "$child" > "$2"
        wait "$child"
        exit 0
      fi
      if [ "$1" = oversize ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"' "$id"
        /system/bin/head -c 2000001 /dev/zero | /system/bin/tr '\000' x
        printf '"}]}}\n'
        continue
      fi
      result='{"content":[{"type":"text","text":"Android 中文🙂 stdio fixture"}],"isError":false}' ;;
    *) result='{}' ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" "$result"
done
`;
}

async function main() {
  assert.match(process.env.ANDROID_SERIAL || "emulator-5554", /^emulator-\d+$/);
  try {
    cdp = await openDevTools();
    const initial = await call("/api/ai/settings");
    assert.equal(initial.api_key_configured, false, "Do not replace a user provider credential");
    assert.ok(initial.providers.every(item => !item.api_key_configured));
    assert.ok(initial.mcp_servers.every(item => !Object.keys(item.headers || {}).length),
      "Do not replace a user MCP credential");
    runtime = await call("/api/runtime-settings");
    assert.equal(runtime.distribution, "android");
    security = await call("/api/security");
    storage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    baseline = initial;
    mcp = await createHttpFixtures(mcpSecret);
    if (!process.argv.includes("--mcp-only")) {
      provider = await createAiFixture(secret);
      if (process.argv.includes("--ui-only")) await configureProvider();
      else {
        await checkChat();
        await checkRequestLifetime();
      }
    }
    if (!process.argv.includes("--ui-only")) await checkMcp();
    if (!process.argv.includes("--api-only") && !process.argv.includes("--mcp-only")) {
      const check = process.env.TERMA_ANDROID_AI_UI_SCOPE === "provider-stop"
        ? require("./check-ai-provider-ui.cjs").checkAiProviderUi
        : require("./check-ai-ui.cjs").checkAiUi;
      cdp = await check(cdp, {
        prefix, provider, mcp, mcpSecret, call, setClient:client => {cdp = client;}
      });
    }
  } finally {
    provider?.close();
    if (mcp) { mcp.server.closeAllConnections(); mcp.server.close(); }
    cdp?.close();
    if (baseline) {
      cdp = await openDevTools();
      try {
        await call("/api/ai/settings", "PUT", {ai:{...baseline,
          providers:baseline.providers.map(item => ({...item, clear_api_key:true})),
          api_key:"", clear_api_key:true}});
        assert.deepEqual(await call("/api/ai/settings"), baseline);
        if (ownedFile) {
          const paths = [ownedFile];
          const entries = (await call("/api/server-files?path=" + encodeURIComponent(ownedFile.slice(0, ownedFile.lastIndexOf("/"))))).entries;
          if (ownedPidFile && entries.some(item => item.path === ownedPidFile)) paths.push(ownedPidFile);
          await call("/api/server-files/delete", "POST", {paths});
        }
        await call("/api/runtime-settings", "PUT", {language:runtime.language});
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(storage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        assert.deepEqual(await call("/api/security"), security);
        await cdp.command("Page.reload");
        console.log("PASS APK AI settings, credentials, fixtures, preferences and security restored");
      } finally { cdp.close(); }
    }
    device("shell", "wm", "size", "reset");
    device("shell", "cmd", "uimode", "night", "no");
    device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
    if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
