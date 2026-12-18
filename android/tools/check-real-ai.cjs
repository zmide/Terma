"use strict";

// Explicitly authorized compatibility check. Credentials stay in this process
// and the APK's temporary request; never persist settings or print provider data.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {createHash, randomUUID} = require("node:crypto");
const {resolveRuntimeDirectories} = require("../../scripts/source-runtime-path");
const {openDevTools, device} = require("./check-runtime.cjs");
const checksum = data => createHash("sha256").update(data).digest("hex");
const androidSettings = () => device("exec-out", "run-as", "com.zmide.terma",
  "cat", "files/data/runtime-settings.json");

async function main() {
  assert.match(process.env.ANDROID_SERIAL || "emulator-5554", /^emulator-\d+$/);
  const file = path.join(resolveRuntimeDirectories().desktopDataDir, "runtime-settings.json");
  const source = fs.readFileSync(file), original = checksum(source);
  const saved = JSON.parse(source).ai || {};
  const provider = (saved.providers || []).find(item => item.api_key && item.model
    && /^https:\/\//.test(item.endpoint));
  assert.ok(provider, "No saved HTTPS provider is available");
  const endpoint = new URL(provider.endpoint);
  assert.ok(!endpoint.username && !endpoint.password && !endpoint.hash);
  const marker = "TERMA_ANDROID_" + randomUUID().replaceAll("-", "").slice(0, 12);
  let cdp, initialAndroid, initialStorage;
  const call = async (route, body, stream = false) => {
    // Use raw CDP results so JavaScript exception details can never echo an
    // expression containing a credential into the tool's error output.
    const result = await cdp.command("Runtime.evaluate", {awaitPromise:true, returnByValue:true,
      expression:`(async()=>{
        const response=await fetch(${JSON.stringify(route)},{method:'POST',
          headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify(body))}});
        const text=await response.text();
        if(!response.ok){let data={};try{data=JSON.parse(text)}catch{}
          return {ok:false,status:response.status,code:String(data.error_code||'unknown')};}
        ${stream ? `const frames=text.split(/\\r?\\n\\r?\\n/).flatMap(frame=>{
          const line=frame.split(/\\r?\\n/).find(line=>line.startsWith('data:'));
          if(!line)return [];try{return [{event:frame.split(/\\r?\\n/)[0],data:JSON.parse(line.slice(5))}]}catch{return []}});
          return {ok:!frames.some(f=>f.event==='event:error'),
            done:frames.some(f=>f.event==='event:done'),
            matched:frames.filter(f=>f.event==='event:delta').map(f=>f.data.delta||'').join('').includes(${JSON.stringify(marker)}),
            code:String(frames.find(f=>f.event==='event:error')?.data.error_code||'')};`
          : `const data=JSON.parse(text);return {ok:true,models:Array.isArray(data.models)?data.models.length:0,
            matched:typeof data.content==='string'&&data.content.includes(${JSON.stringify(marker)})};`}
      })()`});
    if (result.exceptionDetails) throw new Error("Real provider evaluation failed");
    return result.result.value;
  };
  try {
    cdp = await openDevTools();
    initialAndroid = checksum(androidSettings());
    initialStorage = await cdp.evaluate("JSON.stringify([localStorage,sessionStorage])");
    const ai = {enabled:true, providers:[{...provider,id:"android_memory_check"}],
      active_provider_id:"android_memory_check", endpoint:provider.endpoint,
      model:provider.model, api_type:provider.api_type, api_key:provider.api_key,
      timeout_seconds:20, reasoning_effort:"none", deep_thinking:false,
      skills_enabled:[], user_skills:[], mcp_servers:[], terminal_ai_permission:"suggest"};
    // At most four API operations; existing bounded retries share each deadline.
    for (const [label, route, body, stream, resultKey] of [
      ["model discovery","/api/ai/models",{ai},false,"models"],
      ["non-streaming","/api/ai/chat",{ai,message:`Reply with exactly ${marker}.`,
        contexts:[],history:[],mode:"chat",locale:"en-US",stream:false},false,"matched"],
      ["streaming","/api/ai/chat",{ai,message:`仅回复 ${marker}。`,
        contexts:[],history:[],mode:"chat",locale:"zh-CN"},true,"matched"],
      ["synthetic history","/api/ai/chat",{ai,message:"Repeat the synthetic marker from my previous message.",
        contexts:[],history:[{role:"user",content:`The synthetic marker is ${marker}.`},
          {role:"assistant",content:"Acknowledged."}],mode:"chat",locale:"en-US",stream:false},false,"matched"]
    ]) {
      const result = await call(route, body, stream);
      if (!result?.ok) {
        console.log("LIMIT APK real HTTPS " + label + ": " + String(result?.code || "request_failed").replace(/[^a-z0-9_]/gi,""));
        process.exitCode = 1; break;
      }
      assert.ok(result[resultKey], "Synthetic compatibility answer missing");
      if (stream) assert.equal(result.done, true);
      console.log("PASS APK real HTTPS " + label + " with synthetic content only");
    }
  } finally {
    if (initialAndroid) assert.equal(checksum(androidSettings()), initialAndroid,
      "Temporary provider request changed Android settings");
    if (cdp && initialStorage !== undefined) assert.equal(
      await cdp.evaluate("JSON.stringify([localStorage,sessionStorage])"), initialStorage,
      "Temporary provider request changed browser storage");
    assert.equal(checksum(fs.readFileSync(file)), original, "Production model settings changed");
    cdp?.close();
    if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    console.log("PASS Real-provider settings and browser storage were unchanged");
  }
}

main().catch(() => {console.error("FAIL Real HTTPS compatibility check; sensitive details suppressed");process.exitCode = 1;});
