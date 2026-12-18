"use strict";

// Extends check-sftp's owned real-server connection and verified managed key.
// The APK connects directly; no local SSH relay or substituted X client is used.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const ui = require("./x11-ui-driver.cjs");

async function checkRealX11(cdp, {api, connectionId, client, setClient}) {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/);
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "An owned screenshot directory is required");
  const probe = await new Promise((resolve, reject) => client.exec(
    "command -v xmessage && command -v xauth && command -v timeout", (error, channel) => {
      if (error) return reject(error);
      channel.on("data", () => {});
      channel.stderr.on("data", () => {});
      channel.on("error", reject);
      channel.on("close", resolve);
    }));
  assert.equal(probe, 0, "The real test host needs xmessage, xauth and bounded execution");
  const wait = async (expression, message) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await cdp.evaluate(expression)) return;
      await delay(150);
    }
    const text = await cdp.evaluate("window.__realX11Check?.text || ''");
    throw Error(message + "\n" + text);
  };
  const openTerminal = async (name, mode) => {
    assert.equal((await api(`/api/connections/${connectionId}/x11-mode`, "POST", {mode})).status, 200);
    assert.equal(await cdp.evaluate(`(()=>{
      const state=window[${JSON.stringify(name)}]={text:'',ready:false,closed:false};
      const socket=state.socket=new WebSocket(location.origin.replace('http:','ws:')+
        '/ws/terminal?id='+${connectionId}+'&cols=100&rows=30');
      socket.onmessage=async event=>{
        const text=typeof event.data==='string'?event.data:await event.data.text();
        state.text=(state.text+text).slice(-65536);
        if(text.startsWith('\\0TERMA:')){
          const value=JSON.parse(text.slice(7));
          if(value.type==='terminal-auth'&&value.state==='complete')state.ready=true;
        }
      };
      socket.onclose=()=>{state.closed=true;};
      return true;
    })()`), true);
    await wait(`window[${JSON.stringify(name)}].ready && /\\[X11\\].*(Forwarding established|转发已建立)/.test(window[${JSON.stringify(name)}].text)`,
      "Direct APK SSH did not establish X11 forwarding");
  };
  const closeTerminal = async name => {
    await cdp.evaluate(`(()=>{
      const state=window[${JSON.stringify(name)}];
      if(state?.socket.readyState===WebSocket.OPEN)state.socket.send(JSON.stringify({type:'terminal-detach'}));
      state?.socket.close();return true;
    })()`);
    await wait(`window[${JSON.stringify(name)}].closed`, "Direct SSH terminal did not close");
  };
  try {
    for (const mode of ["trusted", "untrusted"]) {
      if (nodes().some(node => /^(Stop X11|停止 X11)$/.test(node.text)))
        await ui.stopDisplay();
      await ui.openDisplay();
      ui.assertActionsVisible();
      await ui.returnToWorkspace();
      const marker = randomUUID().replaceAll("-", "");
      await openTerminal("__realX11Check", mode);
      // The complete acknowledgment does not appear in the echoed command.
      // timeout owns only this invocation and prevents a stranded remote client.
      const command = `timeout 40s xmessage -buttons 'OK:42' -default OK -geometry 600x300+100+100 `
        + `'Terma Android direct SSH ${mode}'; printf '\\nTERMA_X11_%s:%s\\n' '${marker}' "$?"\r`;
      await cdp.evaluate(`window.__realX11Check.socket.send(${JSON.stringify(command)});true`);
      await delay(1800);
      const display = await ui.openDisplay();
      const area = display.bounds.match(/\d+/g).map(Number);
      // Actual coordinates inside the real xmessage window, not its black root.
      device("shell", "input", "tap",
        String(Math.round(area[0] + 250 / 1280 * (area[2] - area[0]))),
        String(Math.round(area[1] + 180 / 1024 * (area[3] - area[1]))));
      assert.equal((await waitNode(node => /^(X11 display|X11 显示)$/.test(node["content-desc"]))).focused,
        "true", "The native display must own input focus");
      await ui.applicationPixels("real-direct-" + mode, area);
      tap(await ui.revealAction(/^Enter$/));
      await wait(`window.__realX11Check.text.includes(${JSON.stringify("TERMA_X11_" + marker + ":42")})`,
        "Real xmessage did not acknowledge native Enter with exit code 42");
      await ui.returnToWorkspace();
      await closeTerminal("__realX11Check");
      await wait(`fetch('/api/xserver').then(r=>r.json()).then(d=>!d.available)`,
        "Closing the owning SSH session must revoke its display grant");
      for (let attempt = 0; attempt < 100 &&
        device("shell", "ps", "-A").includes("com.zmide.terma:x11"); attempt++) await delay(100);
      assert.ok(!device("shell", "ps", "-A").includes("com.zmide.terma:x11"),
        "The SSH-owned native display survived lease release");
      await ui.openDisplay();
      ui.assertActionsVisible();
      await ui.stopDisplay();
      assert.equal((await api("/api/auth/status")).status, 200);
      console.log(`PASS APK direct private-key SSH ${mode}: real Linux xmessage, native focus/Enter, SSH-close revocation and explicit display reopen`);
    }
    await ui.openDisplay();
    await ui.returnToWorkspace();
    for (const [name, mode, x] of [["__realX11Check", "trusted", 100], ["__realX11Other", "untrusted", 720]]) {
      await openTerminal(name, mode);
      const command = `timeout 90s xmessage -buttons 'OK:42' -default OK -geometry 500x300+${x}+100 `
        + `'Terma concurrent ${mode}'; printf '\\nTERMA_CONCURRENT_%s:%s\\n' '${mode}' "$?"\r`;
      await cdp.evaluate(`window[${JSON.stringify(name)}].socket.send(${JSON.stringify(command)});true`);
    }
    await delay(1800);
    const surface = await ui.openDisplay();
    const area = surface.bounds.match(/\d+/g).map(Number);
    await ui.applicationPixels("concurrent-two", area, [180, 400, 800, 1000]);
    await ui.returnToWorkspace();
    await closeTerminal("__realX11Check");
    await wait("fetch('/api/xserver').then(r=>r.json()).then(d=>d.available)",
      "Closing one lease must keep the other display available");
    await ui.openDisplay();
    await ui.applicationPixels("concurrent-kept", area, [800, 1000]);
    device("shell", "input", "tap", String(Math.round(area[0] + 900 / 1280 * (area[2] - area[0]))),
      String(Math.round(area[1] + 180 / 1024 * (area[3] - area[1]))));
    tap(await ui.revealAction(/^Enter$/));
    await wait("window.__realX11Other.text.includes('TERMA_CONCURRENT_untrusted:42')",
      "The remaining real remote application must still accept native input");
    await ui.returnToWorkspace();
    await closeTerminal("__realX11Other");
    await wait("fetch('/api/xserver').then(r=>r.json()).then(d=>!d.available)",
      "Last SSH lease must stop the display");
    console.log("PASS APK concurrent trusted/untrusted direct SSH: two real windows, isolated close and remaining native input");
    if (process.argv.includes("--x11-ui")) {
      assert.equal((await api(`/api/connections/${connectionId}/x11-mode`, "POST", {mode:"off"})).status, 200);
      cdp = await require("./check-x11-launcher-ui.cjs").checkX11LauncherUi(cdp, {
        connectionId, setClient:value => { cdp = value; setClient?.(value); }
      });
    }
    return cdp;
  } finally {
    try {
      await cdp.evaluate(`(()=>{
        for(const name of ['__realX11Check','__realX11Other']){
          const state=window[name];
          if(state?.socket.readyState===WebSocket.OPEN)state.socket.send(JSON.stringify({type:'terminal-detach'}));
          state?.socket.close();delete window[name];
        }return true;
      })()`);
    } finally {
      if (nodes().some(node => /^(Stop X11|停止 X11)$/.test(node.text))) {
        await ui.stopDisplay();
      }
      assert.equal((await api(`/api/connections/${connectionId}/x11-mode`, "POST", {mode:"off"})).status, 200);
    }
  }
}

module.exports = {checkRealX11};
