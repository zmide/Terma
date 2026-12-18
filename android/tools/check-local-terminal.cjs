"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const {execFileSync} = require("node:child_process");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const {waitNode, tap} = require("./check-native.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");
const directory = require("node:path").join(process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid", "terminal-check");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const protocolOnly = process.argv.includes("--protocol-only");
for (const option of process.argv.slice(2)) assert.ok(["--protocol-only", "--phone-only"].includes(option), "Unknown verification option");
assert.ok(protocolOnly || /^emulator-\d+$/.test(serial), "Full UI matrix requires a dedicated emulator");

async function main() {
  let client;
  fs.mkdirSync(directory, {recursive:true});
  try {
    client = await openDevTools();
    assert.equal(await client.evaluate("document.documentElement.dataset.termaDistribution"), "android");
    const result = await client.evaluate(`(async()=>{
      const sleep=ms=>new Promise(r=>setTimeout(r,ms)), url=location.origin.replace(/^http/,'ws')+'/ws/android/local-terminal';
      const connect=async()=>{const socket=new WebSocket(url);await new Promise((r,j)=>{socket.onopen=r;socket.onerror=j});
        const pending=new Map(), output=new Map(), events=[];let sequence=0;
        socket.onmessage=e=>{const value=JSON.parse(e.data);if(value.event){events.push(value.event);const id=value.event.id;
          output.set(id,(output.get(id)||'')+(value.event.data||''))}
          else{const item=pending.get(value.request);pending.delete(value.request);
            if(value.error)item?.reject(new Error(value.error));else item?.resolve(value.result)}};
        return {socket,output,events,call(action,value={}){return new Promise((resolve,reject)=>{
          const request=++sequence;pending.set(request,{resolve,reject});socket.send(JSON.stringify({request,action,value}))})}}};
      const a=await connect(),b=await connect(),first=crypto.randomUUID(),second=crypto.randomUUID();
      const options=id=>({id,profile:'shell',elevated:false,cols:90,rows:25});
      const wait=async(id,pattern)=>{for(let i=0;i<200;i++){const text=a.output.get(id)||'';if(pattern.test(text))return text;await sleep(25)}
        throw new Error('PTY output timed out: '+pattern+' '+a.output.get(id))};
      const rejects=async(action,value,expected)=>{try{await action.call(null,value);throw new Error('accepted invalid operation')}
        catch(error){if(error.message!==expected)throw error}};
      try{
        const profiles=await a.call('profiles');
        if(JSON.stringify(profiles)!==JSON.stringify([{id:'shell',label:'Shell'}]))throw new Error('profiles');
        await rejects(v=>a.call('start',v),{...options(first),profile:'shell;id'},'LOCAL_TERMINAL_INVALID');
        await rejects(v=>a.call('start',v),{...options(first),elevated:true},'LOCAL_TERMINAL_INVALID');
        await rejects(v=>a.call('start',v),{...options(first),cols:0},'LOCAL_TERMINAL_INVALID');
        await a.call('start',options(first));await a.call('start',options(second));
        await rejects(v=>b.call('write',v),{id:first,data:'id\\r'},'LOCAL_TERMINAL_NOT_FOUND');
        await rejects(v=>b.call('close',v),{id:first},'LOCAL_TERMINAL_NOT_FOUND');
        await a.call('write',{id:first,data:"printf '\\\\nTERMA_UTF8_中文\\\\n'; test -t 0 && echo TERMA_IS_TTY; stty size\\r"});
        const initial=await wait(first,/25 90/);
        if(!initial.includes('TERMA_UTF8_中文')||!initial.includes('TERMA_IS_TTY'))throw new Error('UTF8/TTY');
        await a.call('resize',{id:first,cols:111,rows:31});
        await a.call('write',{id:first,data:"stty size\\r"});
        await wait(first,/31 111/);
        await a.call('write',{id:second,data:"printf '\\\\nTERMA_SECOND\\\\n'; env\\r"});
        const env=await wait(second,/SHELL=\\/system\\/bin\\/sh/);
        if(/TERMA_AUTH_TOKEN|configurationSecret|NODE_PATH|TERMA_DATA_DIR/.test(env))throw new Error('environment leaked');
        if((a.output.get(first)||'').includes('TERMA_SECOND'))throw new Error('session output mixed');
        await a.call('write',{id:first,data:"sleep 300 & printf '\\\\nCHILD_PID:%s\\\\n' $!\\r"});
        const child=(await wait(first,/CHILD_PID:(\\d+)/)).match(/CHILD_PID:(\\d+)/)[1];
        await a.call('close',{id:first});
        await rejects(v=>a.call('write',v),{id:first,data:'id\\r'},'LOCAL_TERMINAL_NOT_FOUND');
        await a.call('write',{id:second,data:'exit\\r'});
        for(let i=0;i<100&&!a.events.some(e=>e.id===second&&e.type==='exit');i++)await sleep(25);
        if(!a.events.some(e=>e.id===second&&e.type==='exit'))throw new Error('shell exit missing');
        // Abrupt owner disconnect must close every remaining shell/job.
        const third=crypto.randomUUID();await a.call('start',options(third));
        await a.call('write',{id:third,data:"printf '\\\\nOWNER_PID:%s\\\\n' $$\\r"});
        const owner=(await wait(third,/OWNER_PID:(\\d+)/)).match(/OWNER_PID:(\\d+)/)[1];
        return {child,owner,checks:['native-PTY','UTF8','resize','parallel-isolation','profiles',
          'no-elevation','invalid-size','invalid-profile','cross-owner-write','cross-owner-close','sanitized-environment','normal-exit']};
      }finally{a.socket.close();b.socket.close()}
    })()`);
    await delay(1200);
    for (const pid of [result.child, result.owner]) {
      const processes = device("shell", "ps", "-A", "-o", "PID,STAT,NAME");
      assert.ok(!new RegExp(`^\\s*${pid}\\s+(?!Z)`, "m").test(processes), `Terminal process ${pid} survived close`);
    }
    console.log("Android PTY checks passed:", result.checks.join(", "), "job and owner cleanup");
    const origin = await client.evaluate("location.origin");
    const port = new URL(origin).port;
    device("forward", "tcp:18126", `tcp:${port}`);
    try {
      const response = await client.command("Network.getCookies", {urls:[origin]});
      const cookie = response.cookies.map(value => `${value.name}=${value.value}`).join("; ");
      assert.ok(cookie);
      const rawUpgrade = headers => new Promise(resolve => {
        const request = http.request("http://127.0.0.1:18126/ws/android/local-terminal", {headers:{
          ...headers, Host:`127.0.0.1:${port}`, Connection:"Upgrade", Upgrade:"websocket",
          "Sec-WebSocket-Version":"13", "Sec-WebSocket-Key":"dGhlIHNhbXBsZSBub25jZQ=="
        }});
        request.on("upgrade", (_response, socket) => {socket.destroy(); resolve(true);});
        request.on("response", response => {response.resume(); resolve(false);});
        request.on("error", () => resolve(false));
        request.setTimeout(3000, () => {request.destroy(); resolve(false);});
        request.end();
      });
      for (const [headers, expected] of [
        [{Origin:origin}, false],
        [{Origin:"https://untrusted.invalid", Cookie:cookie}, false],
        [{Cookie:cookie}, false],
        [{Origin:origin.replace("127.0.0.1", "localhost"), Cookie:cookie}, false],
        [{Origin:origin, Cookie:cookie}, true]
      ]) {
        const accepted = await rawUpgrade(headers);
        assert.equal(accepted, expected, "Local process access requires login and the exact app origin");
      }
      // A raw disconnect without a WebSocket close frame must release the owner
      // quota too. Repeating beyond the quota catches half-open HTTP sockets.
      for (let attempt = 0; attempt < 6; attempt++) {
        assert.equal(await rawUpgrade({Origin:origin, Cookie:cookie}), true,
          "Abrupt raw disconnect must release its owner quota");
        await delay(80);
      }
    } finally {device("forward", "--remove", "tcp:18126");}
    console.log("PASS Android terminal authentication, exact origin and disconnected-owner quota release on " + serial);
    if (protocolOnly) return;
    // Use the real shared UI, not a separate test terminal renderer.
    for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
      if (process.argv.includes("--phone-only") && size.name !== "phone") continue;
      device("shell", "wm", "size", `${size.width}x${size.height}`);
      for (const language of ["en-US", "zh-CN"]) {
      assert.equal(await client.evaluate(`fetch('/api/runtime-settings',{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({language:${JSON.stringify(language)}})}).then(r=>r.status)`), 200);
      client.close(); client = null;
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
      await delay(600);
      client = await openDevTools();
      for (const theme of ["light", "dark"]) {
      await client.evaluate(`localStorage.removeItem('termaTerminalPanelV1');localStorage.setItem('terminalQuickCommandsVisible','0');
        localStorage.setItem('theme',${JSON.stringify(theme)});true`);
      client.close(); client = null;
      device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
      await delay(500);
      client = await openDevTools();
      await client.command("Page.reload");
      for (let attempt = 0; attempt < 60; attempt++) {
        if (await client.evaluate(`document.documentElement?.dataset.theme===${JSON.stringify(theme)}
          &&document.querySelector('[data-local-action="new_terminal"]') !== null`)) break;
        await delay(100);
      }
      const webBounds = (await waitNode(node => node.class === "android.webkit.WebView")).bounds.match(/\d+/g).map(Number);
      const driver = createWebUiDriver(() => client, directory);
      if (await client.evaluate("document.querySelector('#terminalPanelToggleButton')?.getAttribute('aria-pressed') !== 'true'"))
        await driver.touch('#terminalPanelToggleButton');
      const terminalTab = `[data-panel-tab][title="${language === "zh-CN" ? "终端" : "Terminal"}"]`;
      if (!await client.evaluate(`document.querySelector(${JSON.stringify(terminalTab)})?.getAttribute('aria-selected') === 'true'`))
        await driver.touch(terminalTab);
      // Measure the initial half-height layout before the separate IME/input case.
      await driver.hideKeyboard();
      for (let attempt = 0; attempt < 50; attempt++) {
        if (await client.evaluate(`document.querySelector('.panel-local-terminal .xterm-rows')?.textContent.includes('terminal-home')`)) break;
        await delay(100);
      }
      const ui = await client.evaluate(`({
        language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
        viewportWidth:innerWidth,
        maximized:document.querySelector('.terminal-panel-workspace')?.classList.contains('panel-maximized'),
        panelHeight:document.querySelector('.terminal-panel:not([hidden])')?.getBoundingClientRect().height,
        shellHeight:document.querySelector('.terminal-panel-workspace')?.getBoundingClientRect().height,
        workspaceVisible:document.getElementById('workspaceDock')?.checkVisibility(),
        brandVisible:document.querySelector('.brand')?.checkVisibility(),
        visible:[...document.querySelectorAll('.panel-local-terminal')].filter(e=>e.checkVisibility()).length,
        errors:[...document.querySelectorAll('.terminal-panel-notice')].filter(e=>e.checkVisibility()).map(e=>e.innerText)})`);
      assert.ok(ui.visible > 0, "The Android local terminal must be reachable in the shared panel");
      assert.equal(ui.language, language); assert.equal(ui.theme, theme);
      assert.equal(ui.errors.length, 0);
      if (ui.viewportWidth <= 760) {
        assert.equal(ui.maximized, false, "The phone shortcut must not maximize the panel");
        assert.equal(ui.workspaceVisible, true, "The current workspace must stay visible above the terminal");
        assert.ok(ui.panelHeight > ui.shellHeight * .4 && ui.panelHeight < ui.shellHeight * .6,
          "The phone shortcut must open a half-height terminal: " + JSON.stringify(ui));
        assert.equal(ui.brandVisible, false, "The phone must have only the global workspace row");
      }
      assert.equal(await client.evaluate(`document.querySelector('.panel-local-terminal .xterm-rows')?.textContent.includes('terminal-home')`), true,
        "The first prompt must be visible without extra input");
      const point = await client.evaluate(`(()=>{const r=document.querySelector('.panel-local-terminal').getBoundingClientRect();
        return {x:r.x+30,y:r.y+30,scale:devicePixelRatio}})()`);
      device("shell", "input", "tap", String(Math.round(webBounds[0]+point.x*point.scale)),
        String(Math.round(webBounds[1]+point.y*point.scale)));
      await delay(1200);
      device("shell", "input", "text", "echo%sok42");
      device("shell", "input", "keyevent", "66");
      for (let attempt = 0; attempt < 30; attempt++) {
        if (await client.evaluate(`document.querySelector('.panel-local-terminal .xterm-rows')?.innerText.split('\\n').some(line=>line.trim()==='ok42')`)) break;
        await delay(100);
      }
      const entered = await client.evaluate(`document.querySelector('.panel-local-terminal .xterm-rows')?.innerText.split('\\n').some(line=>line.trim()==='ok42')`);
      if (!entered) {
        console.error(await client.evaluate(`({text:document.querySelector('.panel-local-terminal .xterm-rows')?.innerText,
          focus:document.activeElement?.tagName,viewport:[innerWidth,innerHeight],
          panel:document.querySelector('.panel-local-terminal')?.getBoundingClientRect().toJSON()})`));
        fs.writeFileSync(`${directory}/input-failure.png`, execFileSync(adb,
          ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
      }
      assert.equal(entered, true,
        "Native key input must reach the shell and produce command output");
      if (size.name === "phone") {
        assert.ok(await client.evaluate("document.querySelector('.panel-local-terminal').clientHeight >= 60"),
          "The terminal must retain usable rows while the phone keyboard is open");
        assert.equal(await client.evaluate("document.querySelector('.mobile-tabs').checkVisibility()"), false,
          "Phone navigation must leave room for terminal input");
        fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}-keyboard.png`, execFileSync(adb,
          ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
      }
      if (/mInputShown=true|mIsInputViewShown=true/.test(device("shell", "dumpsys", "input_method"))) {
        device("shell", "input", "keyevent", "KEYCODE_BACK");
        await delay(400);
      }
      assert.equal(await client.evaluate("document.visibilityState"), "visible");
      if (size.name === "phone") assert.equal(await client.evaluate(
        "document.querySelector('.mobile-tabs').checkVisibility()"), true, "Navigation must return after keyboard dismissal");
      const before = await client.evaluate(`[...document.querySelectorAll('.panel-local-terminal')].filter(e=>e.checkVisibility()).length`);
      const split = await client.evaluate(`(()=>{const r=document.querySelector('[data-local-action="split_terminal"]').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await client.command("Input.dispatchTouchEvent", {type:"touchStart",touchPoints:[split]});
      await client.command("Input.dispatchTouchEvent", {type:"touchEnd",touchPoints:[]});
      await delay(600);
      if (/mInputShown=true|mIsInputViewShown=true/.test(device("shell", "dumpsys", "input_method"))) {
        device("shell", "input", "keyevent", "KEYCODE_BACK");
        await delay(400);
      }
      assert.equal(await client.evaluate(`[...document.querySelectorAll('.panel-local-terminal')].filter(e=>e.checkVisibility()).length`), before + 1);
      const divider = await client.evaluate(`(()=>{const r=document.querySelector('.panel-terminal-list-resizer').getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await client.command("Input.dispatchTouchEvent", {type:"touchStart",touchPoints:[divider]});
      await delay(60);
      for (let step = 1; step <= 6; step++) {
        await client.command("Input.dispatchTouchEvent", {type:"touchMove",touchPoints:[{x:divider.x+step*25,y:divider.y}]});
        await delay(30);
      }
      await client.command("Input.dispatchTouchEvent", {type:"touchEnd",touchPoints:[]});
      await delay(300);
      assert.equal(await client.evaluate(`document.querySelector('.panel-terminal-instances')?.classList.contains('icons-only')`), true);
      assert.equal(await client.evaluate("document.documentElement.scrollWidth <= innerWidth+1"), true);
      fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}.png`, execFileSync(adb,
        ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
      console.log(`PASS Android terminal ${size.name} ${language} ${theme}: first prompt, native input, split and icon list`);
      }
      }
    }
  } finally {
    if (client && !protocolOnly) {
      try {await client.evaluate("setTimeout(()=>location.reload(),50);true");} catch {}
    }
    client?.close();
    if (!protocolOnly) {
      device("shell", "wm", "size", "reset");
      device("shell", "cmd", "uimode", "night", "no");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", '""');
      device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
    }
    device("forward", "--remove", "tcp:" + (process.env.TERMA_ANDROID_DEBUG_PORT || 18125));
  }
}

main().catch(error => {console.error(error); process.exitCode = 1;});
