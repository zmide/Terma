"use strict";

// Uses the production API inside the APK and the same bounded SSH fixture as
// check-runtime. All listeners, rules and workspace changes belong to this check.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFileSync} = require("node:child_process");
const {openDevTools, device, delay, createRuntimeFixture} = require("./check-runtime.cjs");
const {readAtLeast, requestBytes} = require("../../scripts/socks-test-helper");
const {connect, roundTrip, unusedPort} = require("./forward-test-helper.cjs");
const directory = "F:/TermaAndroid/forward-check";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";

async function main() {
  fs.mkdirSync(directory, {recursive:true});
  const fixture = await createRuntimeFixture();
  let cdp, connectionId, originalStorage, originalLanguage, logsBefore, trustedHostId;
  const rules = [];
  const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${body === undefined ? "" : ",body:"+JSON.stringify(JSON.stringify(body))}
    }).then(async r=>({status:r.status,data:await r.json()}))`);
  const states = async () => (await api("/api/connections")).data.find(row=>row.id===connectionId)?.forwards || [];
  const runningStates = async status => {
    const values = (await states()).filter(row=>rules.slice(0,3).includes(row.id));
    return values.length===3 && values.every(status);
  };
  const allStopped = async () => {
    const values = await states();
    return values.length===4 && values.every(row=>row.status==="stopped"&&Number(row.restore)===0);
  };
  const wait = async (check, label, attempts = 100) => {
    for (let attempt=0;attempt<attempts;attempt++) {
      if (await check()) return;
      await delay(250);
    }
    throw new Error("Android forwarding timed out: "+label);
  };
  const start = async id => assert.equal((await api(`/api/forwards/${id}/start`, "POST", {})).status, 200);
  const stop = async id => assert.equal((await api(`/api/forwards/${id}/stop`, "POST", {})).status, 200);
  const restart = async () => {
    cdp.close();
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
  };
  const traffic = async remotePort => {
    await roundTrip(18126);
    await roundTrip(remotePort);
    await roundTrip(18127, {type:1,host:"127.0.0.1",port:fixture.echoPort});
    await roundTrip(18127, {type:3,host:"localhost",port:fixture.echoPort});
  };
  try {
    cdp = await openDevTools();
    originalStorage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    originalLanguage = (await api("/api/runtime-settings")).data.language;
    logsBefore = new Set((await api("/api/logs")).data.connections.flatMap(row=>row.logs).map(row=>row.path));
    const created = await api("/api/connections", "POST", {name:"Android forwarding fixture",group_name:"Android checks",
      ssh_host:"10.0.2.2",ssh_port:fixture.sshPort,ssh_user:"tester",auth_type:"password",
      ssh_password:"android-fixture-password",x11_mode:"off"});
    assert.equal(created.status, 201); connectionId = created.data.id;
    const trust = await api("/api/ssh/preflight", "POST", {connection_id:connectionId});
    assert.equal(trust.status, 409);
    assert.equal((await api("/api/ssh/host-trust","POST",{token:trust.data.challenge.token,mode:"persist"})).status,200);
    trustedHostId = (await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts
      .find(row=>row.host==="10.0.2.2"&&row.port===fixture.sshPort)?.id;
    assert.ok(trustedHostId);
    const remotePort = await unusedPort();
    for (const [mode,bindPort,targetHost] of [["local",27351,"127.0.0.1"],
      ["remote",remotePort,"10.0.2.2"],["socks",27352,"127.0.0.1"],["local",27351,"127.0.0.1"]]) {
      const value = await api(`/api/connections/${connectionId}/forwards`,"POST",{
        mode,bind_host:"127.0.0.1",bind_port:bindPort,target_host:targetHost,target_port:fixture.echoPort,
        service_name:rules.length===3?"Stopped conflict":mode==="socks"?"SOCKS5":mode==="remote"?"Remote TCP":"Local TCP"});
      assert.equal(value.status,201);rules.push(value.data.id);
    }
    for (const id of rules.slice(0,3)) await start(id);
    assert.equal((await states()).length,4);
    // Starting the same rule twice must retain one working listener.
    await Promise.all([start(rules[0]),start(rules[0])]);
    device("forward","tcp:18126","tcp:27351");
    device("forward","tcp:18127","tcp:27352");
    await traffic(remotePort);
    console.log("PASS APK local TCP, remote TCP, SOCKS5 IPv4/domain and duplicate start");

    for (const value of [{mode:"unknown"},{bind_port:0},{target_port:65536},{url_path:"https://invalid.example/"}]) {
      const response = await api(`/api/connections/${connectionId}/forwards`,"POST",{
        mode:"local",bind_host:"127.0.0.1",bind_port:27353,target_host:"127.0.0.1",target_port:fixture.echoPort,...value});
      assert.ok(response.status>=400);
    }
    assert.equal(await cdp.evaluate(`fetch('/api/forwards/${rules[0]}/stop',
      {method:'POST',credentials:'omit'}).then(r=>r.status)`),401);
    const conflict = await api(`/api/forwards/${rules[3]}/start`,"POST",{});
    assert.ok(conflict.status>=400);
    await stop(rules[3]);
    const badAuth = await connect(18127);
    try {
      const response = readAtLeast(badAuth,2,"SOCKS unsupported authentication");
      badAuth.write(Buffer.from([5,1,2]));
      assert.deepEqual([...await response].slice(0,2),[5,255]);
    } finally { badAuth.destroy(); }
    const rejectedTarget = await connect(18127);
    try {
      let response = readAtLeast(rejectedTarget,2,"SOCKS authentication");
      rejectedTarget.write(Buffer.from([5,1,0])); await response;
      response = readAtLeast(rejectedTarget,10,"SOCKS denied target");
      rejectedTarget.write(requestBytes(1,"127.0.0.1",1));
      assert.notEqual((await response)[1],0);
    } finally { rejectedTarget.destroy(); }
    await traffic(remotePort);
    console.log("PASS APK forwarding auth, invalid rules, occupied port and denied SOCKS target");

    await stop(rules[1]);
    await assert.rejects(connect(remotePort));
    await start(rules[1]);
    await roundTrip(remotePort);
    fixture.disconnect();
    await wait(()=>runningStates(row=>row.status!=="running"),"SSH loss detected",40);
    await wait(()=>runningStates(row=>row.status==="running"),
      "automatic SSH reconnect",180);
    await traffic(remotePort);
    console.log("PASS APK transport loss and automatic reconnect with new SSH channels");

    await restart();
    await wait(()=>runningStates(row=>row.status==="running"),
      "cold restart restores running rules");
    assert.equal((await states()).find(row=>row.id===rules[3]).status,"stopped");
    await traffic(remotePort);
    device("shell","input","keyevent","KEYCODE_HOME");
    await delay(1500);
    await traffic(remotePort);
    device("shell","am","start","-n","com.zmide.terma/.MainActivity");
    console.log("PASS APK cold restore for all three modes; stopped rule stays stopped; Home keeps traffic alive");

    if (process.env.TERMA_FORWARD_UI==="1") cdp = await uiMatrix(cdp, rules[0]);
    for (const id of rules) await stop(id);
    assert.ok(await allStopped());
    await restart();
    await delay(1500);
    assert.ok(await allStopped());
    console.log("PASS APK explicit stop persists across restart without reopening listeners");
  } finally {
    try {
      cdp?.close(); cdp = await openDevTools();
      if (connectionId) assert.equal((await api(`/api/connections/${connectionId}`,"DELETE")).status,200);
      if (trustedHostId) assert.equal((await api("/api/ssh/trusted-hosts","DELETE",{id:trustedHostId})).status,200);
      if (logsBefore) for (const log of (await api("/api/logs")).data.connections.flatMap(row=>row.logs)
        .filter(row=>!logsBefore.has(row.path))) assert.equal((await api("/api/logs/delete","POST",{paths:[log.path]})).status,200);
      if (originalLanguage) await api("/api/runtime-settings","PUT",{language:originalLanguage});
      if (originalStorage) {
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(originalStorage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        await cdp.command("Page.reload");
      }
      console.log("PASS Fixture connection, host trust, logs and workspace preferences cleaned");
    } finally {
      cdp?.close(); fixture.close();
      device("shell","wm","size","reset");
      device("shell","cmd","uimode","night","no");
      device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales","");
      for (const port of [18125,18126,18127])
        if (device("forward","--list").includes(`tcp:${port}`)) device("forward","--remove",`tcp:${port}`);
    }
  }
}

async function uiMatrix(cdp, forwardId) {
  const touch = async selector => {
    await cdp.evaluate(`(()=>{[...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(e=>e.checkVisibility())?.scrollIntoView({block:'center',behavior:'instant'});true})()`);
    // WebView's Android surface can lag a DOM scroll by a frame. Flush that
    // frame before using CSS coordinates for a real touch event.
    await cdp.command("Page.captureScreenshot",{format:"png"});
    await delay(200);
    const point = await cdp.evaluate(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(e=>e.checkVisibility());if(!e)return null;
      const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
    assert.ok(point,"Control missing or covered: "+selector);
    await cdp.command("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await cdp.command("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await delay(400);
  };
  for (const size of [{name:"phone",width:840,height:1600},{name:"tablet",width:2100,height:1600}]) {
    console.log("Checking forwarding UI "+size.name);
    cdp.close();
    device("shell","wm","size",`${size.width}x${size.height}`);
    await delay(700);
    device("shell","am","start","-n","com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    for (const language of ["en-US","zh-CN"]) {
      assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({language:${JSON.stringify(language)}})}).then(r=>r.status)`),200);
      cdp.close();
      device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales",language);
      // A locale update may terminate the process instead of just recreating
      // its Activity. Explicitly resume the new Activity before finding CDP.
      await delay(700);
      device("shell","am","start","-n","com.zmide.terma/.MainActivity");
      cdp = await openDevTools();
      for (const theme of ["light","dark"]) {
        console.log(`Checking forwarding UI ${size.name} ${language} ${theme}`);
        await cdp.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)});localStorage.removeItem('termaTerminalPanelV1');true`);
        cdp.close();
        device("shell","cmd","uimode","night",theme==="dark"?"yes":"no");
        await delay(700);
        device("shell","am","start","-n","com.zmide.terma/.MainActivity");
        cdp = await openDevTools();
        await cdp.command("Page.reload"); await delay(2200);
        if (await cdp.evaluate(`!![...document.querySelectorAll('[data-panel-action="hide"]')].find(e=>e.checkVisibility())`))
          await touch('[data-panel-action="hide"]');
        await touch(size.name==="phone"?"#mobileRunning":"#navRunning");
        if (size.name==="phone") await touch(".running-tools .primary");
        let found = false;
        for (let attempt=0;attempt<40&&!found;attempt++) {
          found = await cdp.evaluate(`!![...document.querySelectorAll('.forward-page [data-forward-id="${forwardId}"]')]
            .find(e=>e.checkVisibility())`);
          if (!found) await delay(250);
        }
        if (!found) {
          fs.writeFileSync(`${directory}/failed.txt`,await cdp.evaluate("document.body.innerText"));
          fs.writeFileSync(`${directory}/failed.png`,execFileSync(adb,
            ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
        }
        assert.ok(found,"Forward page must show the running rule");
        const state = await cdp.evaluate(`({lang:document.documentElement.lang,theme:document.documentElement.dataset.theme,
          overflow:document.documentElement.scrollWidth>innerWidth+1,text:document.body.innerText,
          clipped:[...document.querySelectorAll('.forward-page button,.forward-page select')]
            .filter(e=>e.checkVisibility()).some(e=>{const r=e.getBoundingClientRect();return r.left<0||r.right>innerWidth+1})})`);
        assert.equal(state.lang,language);assert.equal(state.theme,theme);
        assert.equal(state.overflow,false);assert.equal(state.clipped,false);
        if (language==="en-US") assert.doesNotMatch(state.text,/[\u4e00-\u9fff]/);
        await cdp.command("Page.captureScreenshot",{format:"png"});await delay(600);
        fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}.png`,
          execFileSync(adb,["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
        const card = await cdp.evaluate(`(()=>{
          const e=document.querySelector('.forward-page [data-forward-id="${forwardId}"]');
          e.scrollIntoView({block:'start',behavior:'instant'});
          const r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:innerHeight};
        })()`);
        assert.ok(card.top>=0&&card.top<card.height,"Running forward card must be in the viewport");
        await cdp.command("Page.captureScreenshot",{format:"png"});await delay(600);
        fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}-rule.png`,
          execFileSync(adb,["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
        console.log(`PASS APK forwarding UI ${size.name} ${language} ${theme}`);
      }
    }
  }
  return cdp;
}

main().catch(error => {console.error(error);process.exitCode=1;});
