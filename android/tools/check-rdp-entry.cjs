"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const {randomUUID} = require("node:crypto");
const {device, openDevTools, delay} = require("./check-runtime.cjs");
const {tap, waitNode} = require("./check-native.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");

async function main() {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/);
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR);
  const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "rdp-entry");
  fs.mkdirSync(directory, {recursive:true});
  // Only endpoint probing uses this host-loopback listener. The native form is canceled.
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {}); socket.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  let cdp, id, original;
  const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}
    ${body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))}
    }).then(async r=>({status:r.status,data:await r.json()}))`);
  try {
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    original = {settings:(await api("/api/runtime-settings")).data,
      storage:await cdp.evaluate("Object.fromEntries(['theme','workspaceTabs','termaTerminalPanelV1','openRemoteGroups','openRemoteHostsV2'].map(k=>[k,localStorage.getItem(k)]))")};
    assert.equal((await api("/api/runtime-settings", "PUT", {remote_desktop_quick_open_enabled:false})).status, 200);
    const created = await api("/api/remote-profiles", "POST", {name:"RDP entry " + randomUUID(),
      protocol:"rdp", host:"10.0.2.2", port:server.address().port, username:"fixture",
      options:{width:800,height:600}});
    assert.equal(created.status, 201); id = created.data.id;
    const profile = (await api("/api/remote-profiles")).data.find(item => item.id === id);
    assert.equal(typeof profile?.group_name, "string");
    let geometryCase = 0;
    cdp = await runWebUiMatrix(cdp, async (client, {size, language, stage}) => {
      cdp = client;
      const ui = createWebUiDriver(() => cdp, directory);
      await ui.hideKeyboard();
      const [width, height] = [[2560,1440], [3840,2160], [2160,3840]][geometryCase++ % 3];
      assert.equal((await api(`/api/remote-profiles/${id}`, "PUT",
        {options:{display_mode:"fixed", width, height}})).status, 200);
      const diagnostics = (await api("/api/remote-clients/diagnostics")).data;
      assert.equal(diagnostics.rdp.native_android, true);
      assert.equal(diagnostics.rdp.available, true);
      if (await cdp.evaluate(ui.visible("#mobileBack"))) await ui.touch("#mobileBack");
      await ui.touch(size.name === "phone" ? "#mobileRemote" : "#navRemote");
      const group = `.group[data-group-name="${encodeURIComponent(profile.group_name)}"]`;
      await ui.wait(`!!document.querySelector(${JSON.stringify(group)})`);
      if (await cdp.evaluate(ui.visible(group + ' .group-head[aria-expanded="false"]')))
        await ui.touch(group + ' .group-head[aria-expanded="false"]');
      const host = group + ` .remote-host-group[data-remote-host-key="${encodeURIComponent(
        JSON.stringify(["host", profile.group_name, "10.0.2.2"]))}"] .remote-host-head`;
      await ui.wait(`!!document.querySelector(${JSON.stringify(host)})`);
      if (await cdp.evaluate(ui.visible(host + '[aria-expanded="false"]')))
        await ui.touch(host + '[aria-expanded="false"]');
      await ui.wait(`!!document.querySelector('[data-remote-profile-id="${id}"]')`);
      await ui.touch(`[data-remote-profile-id="${id}"] .conn-primary-action`);
      await ui.wait("!!document.querySelector('#remoteDesktopLaunchButton:not(:disabled)')");
      assert.equal(await cdp.evaluate(`document.documentElement.scrollWidth>innerWidth+1`), false);
      assert.equal(await cdp.evaluate(`document.querySelector('#remoteDesktopLaunchButton').disabled`), false);
      await cdp.evaluate(`document.querySelector('#remoteDesktopLaunchButton')
        .scrollIntoView({block:'center',behavior:'instant'});true`);
      await delay(300);
      assert.equal(await cdp.evaluate(`(()=>{const r=document.querySelector('#remoteDesktopLaunchButton')
        .getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight})()`), true);
      await ui.capture(stage + "-shared-rdp");
      await ui.touch("#remoteDesktopLaunchButton");
      await waitNode(node => node.text === (language === "zh-CN" ? "打开 RDP" : "Open RDP"));
      await waitNode(node => node.text === (language === "zh-CN" ? "固定桌面：" : "Fixed desktop: ")
        + `${width} × ${height}`);
      try { await ui.captureNative(stage + "-native-confirmation"); }
      finally { tap(await waitNode(node => /^(Cancel|取消)$/.test(node.text))); }
      await delay(400);
      assert.equal((await api("/api/remote-profiles")).data.filter(item => item.id === id).length, 1);
      console.log(`PASS shared Web → native RDP ${width}x${height} fixed confirmation and cancel: ${stage}`);
    });
  } finally {
    try {
      cdp?.close(); cdp = await openDevTools();
      if (id) assert.equal((await api(`/api/remote-profiles/${id}`, "DELETE")).status, 200);
      if (original) {
        assert.equal((await api("/api/runtime-settings", "PUT", {
          language:original.settings.language,
          remote_desktop_quick_open_enabled:original.settings.remote_desktop_quick_open_enabled
        })).status, 200);
        await cdp.evaluate(`Object.entries(${JSON.stringify(original.storage)}).forEach(([k,v])=>
          v===null?localStorage.removeItem(k):localStorage.setItem(k,v));true`);
      }
    } finally {
      cdp?.close();
      device("shell", "wm", "size", "reset");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "en-US");
      device("shell", "cmd", "uimode", "night", "no");
      device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
      device("forward", "--remove", `tcp:${Number(process.env.TERMA_ANDROID_DEBUG_PORT || 18125)}`);
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
main().catch(error => {console.error(error);process.exitCode = 1;});
