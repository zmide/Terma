"use strict";

// Exercises the production FTP/FTPS and Telnet core inside the installed APK.
// The only listeners are host-loopback fixtures; no user servers are contacted.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const {randomUUID} = require("node:crypto");
const {spawn, execFileSync} = require("node:child_process");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const {saveDocument, assertNoStagedExport} = require("./check-native.cjs");

const directory = "F:/TermaAndroid/protocol-check";
const python = process.env.TERMA_TEST_PYTHON || "F:/TermaAndroid/python-tools/Scripts/python.exe";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";

async function main() {
  fs.mkdirSync(path.join(directory, "files"), {recursive:true});
  assert.match(serial, /^emulator-\d+$/, "Use a disposable emulator");
  fs.writeFileSync(path.join(directory, "files", "hello.txt"), "Terma FTP 中文\n");
  const username = "terma-test", password = randomUUID();
  const fixture = spawn(python, [path.join(__dirname, "ftp-fixture.py")], {
    windowsHide:true, stdio:["pipe", "pipe", "pipe"]
  });
  let fixtureErrors = "";
  fixture.stderr.on("data", data => {fixtureErrors += data;});
  const portPromise = new Promise((resolve, reject) => {
    let data = "";
    const timer = setTimeout(() => reject(new Error("FTP fixture startup timed out")), 10000);
    fixture.once("error", error => {clearTimeout(timer);reject(error);});
    fixture.once("exit", code => {clearTimeout(timer);reject(new Error(`FTP fixture stopped: ${code} ${fixtureErrors}`));});
    fixture.stdout.on("data", chunk => {
      data += chunk;
      if (data.includes("\n")) {clearTimeout(timer);resolve(JSON.parse(data.split("\n")[0]).port);}
    });
  });
  fixture.stdin.write(JSON.stringify({root:path.resolve(directory, "files"), username, password})+"\n");
  const sockets = new Set(), received = [];
  const telnet = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.write(Buffer.concat([Buffer.from([255,253,31]), Buffer.from("TERMA_TELNET_READY 中文\r\n")]));
    socket.on("data", data => {
      received.push(data);
      if (data.includes(Buffer.from("android-input"))) socket.write("TERMA_TELNET_ECHO android-input\r\n");
    });
  });
  let client, downloaded = false;
  const profiles = [];
  let originalStorage, originalLanguage, logsBefore;
  const terminalLogs = data => data.connections.flatMap(item => item.logs);
  const api = (route, method = "GET", body) => client.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${body === undefined ? "" : ",body:"+JSON.stringify(JSON.stringify(body))}
    }).then(async r=>({status:r.status,data:await r.json()}))`);
  try {
    const ftpPort = await portPromise;
    await new Promise((resolve, reject) => {telnet.once("error",reject);telnet.listen(0,"127.0.0.1",resolve);});
    client = await openDevTools();
    originalStorage = await client.evaluate(`Object.fromEntries(['workspaceTabs','termaTerminalPanelV1','theme']
      .map(key=>[key,localStorage.getItem(key)]))`);
    originalLanguage = (await api("/api/runtime-settings")).data.language;
    logsBefore = new Set(terminalLogs((await api("/api/logs")).data).map(item => item.path));
    for (const secure of ["none", "explicit"]) {
      const created = await api("/api/remote-profiles", "POST", {
        name:`Android ${secure === "none" ? "FTP" : "FTPS"} fixture`, protocol:"ftp",
        host:"10.0.2.2", port:ftpPort, username, password,
        options:{secure, base_path:"/", reject_unauthorized:true}
      });
      assert.equal(created.status,201); profiles.push(created.data.id);
      const id = created.data.id, base = `/api/remote-profiles/${id}/ftp`;
      if (secure === "explicit") {
        const refused = await api(`/api/remote-profiles/${id}/test`, "POST", {});
        assert.ok(refused.status >= 400, "Default FTPS must reject a self-signed certificate");
        // Exercise the existing per-profile exception, never global TLS settings.
        assert.equal((await api(`/api/remote-profiles/${id}`, "PUT", {
          name:"Android FTPS fixture",protocol:"ftp",host:"10.0.2.2",port:ftpPort,username,password,
          options:{secure,base_path:"/",reject_unauthorized:false}
        })).status,200);
      }
      assert.equal((await api(`/api/remote-profiles/${id}/test`, "POST", {})).status,200);
      const list = await api(base+"?path=/");
      assert.equal(list.status,200); assert.ok(list.data.entries.some(item=>item.name==="hello.txt"));
      assert.equal((await api(base+"/mkdir","POST",{path:"/",name:"folder"})).status,201);
      const payload = "Android FTP round trip 中文\n";
      assert.equal(await client.evaluate(`(async()=>{const f=new FormData();f.append('path','/folder');
        f.append('file',new File([${JSON.stringify(payload)}],'upload.txt',{type:'text/plain'}));
        return (await fetch(${JSON.stringify(base+"/upload")},{method:'POST',body:f})).status})()`),201);
      assert.equal((await api(base+"/rename","POST",{path:"/folder",name:"upload.txt",new_name:"renamed.txt"})).status,200);
      const download = await client.evaluate(`fetch(${JSON.stringify(base+"/download?path=/folder&name=renamed.txt")})
        .then(async r=>({status:r.status,text:await r.text()}))`);
      assert.equal(download.status,200); assert.equal(download.text,payload);
      for (const name of ["../escape","bad\r\nDELE hello.txt"]) {
        assert.ok((await api(base+"/mkdir","POST",{path:"/",name})).status>=400);
      }
      assert.equal((await api(base+"/delete","POST",{path:"/folder",name:"renamed.txt",type:"file"})).status,200);
      assert.equal((await api(base+"/delete","POST",{path:"/",name:"folder",type:"directory"})).status,200);
      const persisted = (await api("/api/remote-profiles")).data.find(item=>item.id===id);
      assert.ok(!JSON.stringify(persisted).includes(password), "Profile reads must not expose the saved password");
      console.log(`PASS Android ${secure === "none" ? "FTP" : "explicit FTPS"}: list, create, upload, rename, download, delete, invalid names, secret masking`);
    }
    const created = await api("/api/remote-profiles","POST",{name:"Android Telnet fixture",protocol:"telnet",
      host:"10.0.2.2",port:telnet.address().port,options:{encoding:"utf8",terminal_type:"xterm"}});
    assert.equal(created.status,201); profiles.push(created.data.id);
    assert.equal((await api(`/api/remote-profiles/${created.data.id}/test`,"POST",{})).status,200);
    const terminal = await client.evaluate(`new Promise(resolve=>{
      const ws=new WebSocket(location.origin.replace('http:','ws:')+'/ws/remote-terminal?id='+${created.data.id}+'&cols=80&rows=24&language=en-US');
      let text='',sent=false;const timer=setTimeout(()=>{ws.close();resolve({error:'timeout'})},10000);
      ws.onmessage=async e=>{text+=typeof e.data==='string'?e.data:await e.data.text();
        if(text.includes('TERMA_TELNET_READY')&&!sent){sent=true;ws.send(JSON.stringify({type:'resize',cols:111,rows:31}));ws.send('android-input\\r');}
        if(text.includes('TERMA_TELNET_ECHO')){clearTimeout(timer);ws.close();resolve({ok:text.includes('中文')});}};
      ws.onerror=()=>{clearTimeout(timer);resolve({error:'websocket'})};
    })`);
    assert.equal(terminal.ok,true,JSON.stringify(terminal));
    await delay(400);
    const negotiation = Buffer.concat(received);
    assert.ok(negotiation.includes(Buffer.from([255,251,31])));
    assert.ok(negotiation.includes(Buffer.from([255,250,31,0,111,0,31,255,240])));
    console.log("PASS Android Telnet: connection, UTF-8, input/output, NAWS negotiation and resize");
    // The UI check uses real saved fixture profiles and normal application events.
    await client.command("Page.reload");
    await delay(1500);
    if (process.env.TERMA_PROTOCOL_UI === "1") client = await uiMatrix(client, profiles, async () => {
      assert.equal(device("shell", "find", "/sdcard/Download", "-maxdepth", "1", "-name", "hello.txt"), "",
        "Never replace an existing device download");
      downloaded = true;
    });
  } finally {
    try {
      // Locale and theme changes replace the Activity and its DevTools socket.
      client?.close();
      if (downloaded) device("shell", "rm", "-f", "/sdcard/Download/hello.txt");
      device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
      client = await openDevTools();
      for (const id of profiles) assert.equal((await api(`/api/remote-profiles/${id}`,"DELETE")).status,200);
      if (originalStorage) {
        await client.evaluate(`Object.entries(${JSON.stringify(originalStorage)}).forEach(([key,value])=>
          value===null?localStorage.removeItem(key):localStorage.setItem(key,value));true`);
        await client.command("Page.reload");
        await delay(1000);
      }
      if (originalLanguage) await api("/api/runtime-settings","PUT",{language:originalLanguage});
      if (logsBefore) {
        for (const log of terminalLogs((await api("/api/logs")).data).filter(item=>!logsBefore.has(item.path)))
          assert.equal((await api("/api/logs/delete","POST",{paths:[log.path]})).status,200);
      }
    } finally {
      client?.close();
      for (const socket of sockets) socket.destroy();
      telnet.close();
      fixture.stdin.end();
      await Promise.race([new Promise(resolve=>fixture.once("exit",resolve)),delay(4000)]);
      if (fixture.exitCode === null) fixture.kill();
      device("shell","wm","size","reset");
      device("shell","cmd","uimode","night","no");
      device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales","");
      device("forward","--remove","tcp:18125");
    }
  }
}

async function uiMatrix(client, profiles, beforeDownload) {
  let stage = "starting";
  let checkedDownload = false;
  const click = async selector => {
    const point = await client.evaluate(`(async()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(e=>e.checkVisibility());if(!e)return null;e.scrollIntoView({block:'center',behavior:'instant'});
      await Promise.race([new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))),new Promise(r=>setTimeout(r,150))]);
      const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      if(!e.contains(document.elementFromPoint(x,y)))return null;return {x,y}})()`);
    assert.ok(point,`Visible control missing: ${selector}`);
    await client.command("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await client.command("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await delay(200);
  };
  const wait = async expression => {
    for (let attempt=0;attempt<80;attempt++) {
      if (await client.evaluate(expression)) return;
      await delay(100);
    }
    fs.writeFileSync(path.join(directory,"ui-failure.png"),
      execFileSync(adb,["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
    console.log(await client.evaluate(`({body:document.body.innerText,width:innerWidth,height:innerHeight,
      profiles:[...document.querySelectorAll('[data-remote-profile-id]')].map(e=>e.dataset.remoteProfileId)})`));
    assert.fail("Protocol UI timed out: "+expression);
  };
  try {
    for (const size of [{name:"phone",width:840,height:1600},{name:"tablet",width:2100,height:1600}]
      .filter(size=>!process.env.TERMA_PROTOCOL_SIZE || process.env.TERMA_PROTOCOL_SIZE===size.name)) {
      stage = size.name + " resize";
      client.close();
      device("shell","wm","size",`${size.width}x${size.height}`);
      device("shell","am","start","-n","com.zmide.terma/.MainActivity");
      await delay(700);
      client = await openDevTools();
      for (const language of ["en-US","zh-CN"]) {
        stage = size.name + " " + language + " language";
        await client.evaluate(`fetch('/api/runtime-settings',{method:'PUT',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({language:${JSON.stringify(language)}})}).then(r=>r.status)`);
        client.close();
        device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales",language);
        await delay(600);
        client = await openDevTools();
        for (const theme of ["light","dark"]) {
          stage = size.name + " " + language + " " + theme;
          await client.evaluate(`localStorage.removeItem('termaTerminalPanelV1');
            localStorage.setItem('theme',${JSON.stringify(theme)});true`);
          client.close();
          device("shell","cmd","uimode","night",theme==="dark"?"yes":"no");
          await delay(500);
          device("shell","am","start","-n","com.zmide.terma/.MainActivity");
          client = await openDevTools();
          await client.command("Page.reload");
          await wait(`document.documentElement?.dataset.theme===${JSON.stringify(theme)}&&document.getElementById('mobileRemote')!==null`);
          await delay(2000);
          if (await client.evaluate(`!![...document.querySelectorAll('[data-panel-action="hide"]')].find(e=>e.checkVisibility())`))
            await click('[data-panel-action="hide"]');
          if (/mIsInputViewShown=true/.test(device("shell","dumpsys","input_method")))
            device("shell","input","keyevent","KEYCODE_BACK");
          device("shell","am","start","-n","com.zmide.terma/.MainActivity");
          await click(size.name==="phone"?"#mobileRemote":"#navRemote");
          await wait(`!!document.querySelector('.remote-host-head')`);
          if (await client.evaluate(`!!document.querySelector('.remote-host-head[aria-expanded="false"]')`))
            await click('.remote-host-head[aria-expanded="false"]');
          for (const [kind,id] of [["ftp",profiles[0]],["ftps",profiles[1]],["telnet",profiles[2]]]) {
            stage = size.name + " " + language + " " + theme + " " + kind;
            if (size.name==="phone" && await client.evaluate("document.querySelector('#mobileBack')?.checkVisibility()"))
              await click("#mobileBack");
            if (/mIsInputViewShown=true/.test(device("shell","dumpsys","input_method"))) {
              device("shell","input","keyevent","KEYCODE_BACK");
              await delay(300);
              device("shell","am","start","-n","com.zmide.terma/.MainActivity");
            }
            await wait(`!!document.querySelector('[data-remote-profile-id="${id}"] .conn-primary-action')`);
            await click(`[data-remote-profile-id="${id}"] .conn-primary-action`);
            if (await client.evaluate(`!![...document.querySelectorAll('[data-panel-action="hide"]')].find(e=>e.checkVisibility())`))
              await click('[data-panel-action="hide"]');
            if (kind==="telnet") {
              await delay(700);
              if (/mIsInputViewShown=true/.test(device("shell","dumpsys","input_method")))
                device("shell","input","keyevent","KEYCODE_BACK");
              device("shell","am","start","-n","com.zmide.terma/.MainActivity");
            }
            const fileSelector = `[data-ftp-tab-key="ftp-${id}"] .ftp-entry-name`;
            await wait(kind!=="telnet"
              ? `[...document.querySelectorAll(${JSON.stringify(fileSelector)})].some(e=>e.checkVisibility()&&e.textContent==='hello.txt')`
              : `[...document.querySelectorAll('[data-remote-terminal-mount] .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.includes('TERMA_TELNET_READY'))`);
            if (kind!=="telnet") {
              await wait(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(fileSelector)})]
                .find(e=>e.checkVisibility()&&e.textContent==='hello.txt');if(!e)return false;
                e.scrollIntoView({block:'center',behavior:'instant'});const r=e.getBoundingClientRect();
                return r.top>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.x+5,r.y+r.height/2))})()`);
            } else await delay(400);
            // DOM visibility precedes Android WebView's compositor and surface.
            // Flush an actual web frame before taking the Android screen image.
            device("shell","am","start","-n","com.zmide.terma/.MainActivity");
            await client.evaluate(`Promise.race([
              new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))),
              new Promise(resolve=>setTimeout(resolve,1000))])`);
            await client.command("Page.captureScreenshot",{format:"png"});
            await delay(1000);
            if (/mIsInputViewShown=true/.test(device("shell","dumpsys","input_method"))) {
              device("shell","input","keyevent","KEYCODE_BACK");
              await delay(500);
              device("shell","am","start","-n","com.zmide.terma/.MainActivity");
            }
            await wait(kind!=="telnet"
              ? `(()=>{const view=document.querySelector('[data-ftp-tab-key="ftp-${id}"]');
                return !!view&&!view.querySelector('.ftp-state.loading')&&
                  [...view.querySelectorAll('.ftp-entry-name')].some(e=>e.checkVisibility()&&e.textContent==='hello.txt')})()`
              : `[...document.querySelectorAll('[data-remote-terminal-mount] .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.includes('TERMA_TELNET_READY'))`);
            const state = await client.evaluate(`({lang:document.documentElement.lang,theme:document.documentElement.dataset.theme,
              overflow:document.documentElement.scrollWidth>innerWidth+1,
              text:document.body.innerText})`);
            assert.equal(state.lang,language);assert.equal(state.theme,theme);assert.equal(state.overflow,false);
            if (language==="en-US") assert.doesNotMatch(state.text.replace(/TERMA_TELNET_READY 中文/g,""),/[\u4e00-\u9fff]/);
            // Back may dismiss the IME or background the Activity. Bring it to
            // the front and let its transition finish before the screen capture.
            device("shell","am","start","-n","com.zmide.terma/.MainActivity");
            await delay(1000);
            assert.match(device("shell","dumpsys","window"),/mCurrentFocus=.*com\.zmide\.terma/);
            fs.writeFileSync(path.join(directory,`${size.name}-${language}-${theme}-${kind}.png`),
              execFileSync(adb,["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
            if (kind === "ftp" && !checkedDownload && process.env.TERMA_PROTOCOL_DOWNLOAD === "1") {
              await beforeDownload();
              await click(`[data-ftp-tab-key="ftp-${id}"] .ftp-row:not(.ftp-head) .ftp-row-actions button:first-child`);
              await saveDocument("hello.txt", content => content === "Terma FTP 中文");
              await assertNoStagedExport();
              checkedDownload = true;
              console.log("PASS Android FTP production download control preserves its filename through native SAF");
            }
          }
          console.log(`PASS Android FTP/Telnet UI ${size.name} ${language} ${theme}`);
        }
      }
    }
    return client;
  } catch (error) {
    client.close();
    throw new Error(`${stage}: ${error.message}`, {cause:error});
  }
}

main().catch(error => {console.error(error);process.exitCode=1;});
