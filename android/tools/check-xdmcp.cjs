"use strict";

// Installed APK capability discovery and shared UDP connectivity boundary.
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const {randomUUID} = require("node:crypto");
const path = require("node:path");
const {device, openDevTools, openRuntimeApi} = require("./check-runtime.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");

async function main() {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/);
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR);
  const socket = dgram.createSocket("udp4");
  const query = Buffer.from([0,1,0,2,0,1,0]);
  let reply = Buffer.from([0,1,0,5,0,6,0,0,0,0,0,0]), requests=0;
  let cdp, runtime, profileId;
  socket.on("message", (bytes, address) => {
    assert.deepEqual(bytes, query);
    requests++;
    socket.send(reply, address.port, address.address);
  });
  await new Promise((resolve,reject) => {
    socket.once("error",reject);socket.bind(0,"127.0.0.1",resolve);
  });
  try {
    cdp = await openDevTools();
    const ui = createWebUiDriver(()=>cdp,path.join(process.env.TERMA_ANDROID_CHECK_DIR,"apk-probe"));
    if(await cdp.evaluate("!!document.querySelector('.language-onboarding')")) {
      await ui.touch('.language-onboarding input[value="en-US"]');
      await ui.touch('.language-onboarding button[type="submit"]');
      await ui.wait("!document.querySelector('.language-onboarding')");
    }
    runtime = await openRuntimeApi(cdp);
    const diagnostics = await runtime.api("/api/remote-clients/diagnostics");
    assert.equal(diagnostics.status, 200);
    assert.equal(diagnostics.data.xdmcp.available, true);
    assert.equal(diagnostics.data.xdmcp.native_android, true);
    assert.equal(diagnostics.data.xdmcp.can_install, false);
    assert.equal(diagnostics.data.desktop, false);
    const created = await runtime.api("/api/remote-profiles","POST",{
      name:"Android XDMCP probe "+randomUUID(),protocol:"xdmcp",
      host:"10.0.2.2",port:socket.address().port,options:{mode:"query"}
    });
    assert.equal(created.status,201);profileId=created.data.id;
    const route=`/api/remote-profiles/${profileId}/connectivity`;
    const valid=await runtime.api(route);assert.equal(valid.status,200);
    assert.equal(valid.data.ok,true);assert.equal(valid.data.response,"willing");
    for(const malformed of [
      Buffer.from([0,1,0,5,0,0]),
      Buffer.from([0,1,0,5,0,6,0,0,0,9,0,0]),
      Buffer.from([0,1,0,5,0,6,0,0,0,0,0,0,0])
    ]) {
      reply=malformed;
      const result=await runtime.api(route);assert.equal(result.status,200);
      assert.equal(result.data.ok,false);
      assert.equal(result.data.reason_code,"xdmcp_response_invalid");
    }
    assert.equal(requests,4);
    const denied=await cdp.evaluate(`fetch(${JSON.stringify(route)},{credentials:'omit'}).then(r=>r.status)`);
    assert.equal(denied,401);
    assert.equal(requests,4,"Unauthenticated requests must not contact the UDP peer");
    await ui.capture("workspace");
    console.log("PASS installed Android APK: native XDMCP discovery without desktop grants, shared Query, valid Willing, malformed responses and authenticated API boundary");
  } finally {
    try {
      if(profileId)assert.equal((await runtime.api(`/api/remote-profiles/${profileId}`,"DELETE")).status,200);
      if(runtime)assert.equal((await runtime.api("/api/remote-profiles")).data.length,0);
    } finally {
      runtime?.close();cdp?.close();socket.close();
      const port="tcp:"+(process.env.TERMA_ANDROID_DEBUG_PORT||18125);
      if(device("forward","--list").includes(port))device("forward","--remove",port);
    }
  }
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1;});
