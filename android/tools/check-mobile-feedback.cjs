"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const {openDevTools, openRuntimeApi, createRuntimeFixture, device, delay} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
assert.match(serial, /^emulator-\d+$/, "Mobile feedback checks require the dedicated emulator");
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid", "mobile-feedback");

async function main() {
  let cdp, runtime, fixture, connectionId, snippetId, preferences, savedStorage;
  const server = http.createServer((_request, response) => response.end("Terma browser return fixture"));
  await new Promise(resolve => server.listen(0, "0.0.0.0", resolve));
  try {
    fixture = await createRuntimeFixture({forwardTargets:[server.address().port]});
    cdp = await openDevTools();
    runtime = await openRuntimeApi(cdp);
    const {api} = runtime;
    preferences = (await api("/api/runtime-settings")).data;
    savedStorage = await cdp.evaluate(`Object.fromEntries(['workspaceTabs','termaTerminalPanelV1','globalForwardSearch','globalForwardStatus']
      .map(key=>[key,localStorage.getItem(key)]))`);
    await api("/api/runtime-settings", "PUT", {restore_workspace_tabs:false});
    const connection = await api("/api/connections", "POST", {name:"Mobile feedback fixture", group_name:"Mobile feedback fixture",
      ssh_host:"10.0.2.2", ssh_port:fixture.sshPort, ssh_user:"tester", auth_type:"password",
      ssh_password:"android-fixture-password", x11_mode:"off"});
    connectionId = connection.data.id;
    const preflight = await api("/api/ssh/preflight", "POST", {connection_id:connectionId}, [409]);
    assert.equal(preflight.status, 409);
    await api("/api/ssh/host-trust", "POST", {token:preflight.data.challenge.token, mode:"persist"});
    const forward = (await api(`/api/connections/${connectionId}/forwards`, "POST", {
      mode:"local", bind_host:"127.0.0.1", bind_port:27352, target_host:"127.0.0.1",
      target_port:server.address().port, service_name:"Mobile browser return", access_scheme:"http"
    })).data;
    snippetId = (await api("/api/command-snippets", "POST", {name:"Mobile top command",
      command:"printf 'feedback\\n'", quick_visible:1, quick_badge:"TOP"})).data.id;
    await cdp.evaluate("localStorage.removeItem('termaTerminalPanelV1');localStorage.setItem('globalForwardSearch','Mobile browser return');localStorage.setItem('globalForwardStatus','all');true");
    cdp = await runWebUiMatrix(cdp, async (client, {size, language, stage}) => {
      cdp = client;
      const driver = createWebUiDriver(() => cdp, directory);
      const mobile = size.name === "phone";
      const nav = name => `#${mobile ? "mobile" : "nav"}${name}`;
      if (await cdp.evaluate("document.querySelector('#terminalPanelToggleButton')?.getAttribute('aria-pressed')==='true'"))
        await driver.touch("#terminalPanelToggleButton");
      await driver.hideKeyboard();
      await driver.touch(nav("Running"));
      await driver.wait(`document.querySelector('${nav("Running")}')?.classList.contains('active')`);
      await driver.touch(".running-tools > button.primary");
      await driver.wait(`!!document.querySelector('[data-forward-id="${forward.id}"]')`);
      const geometry = await cdp.evaluate(`({
        width:innerWidth,scroll:document.documentElement.scrollWidth,
        tabs:[...document.querySelectorAll('.mobile-workspace-tab')].filter(e=>e.checkVisibility()).map(e=>e.getBoundingClientRect().height)
      })`);
      assert.ok(geometry.scroll <= geometry.width + 1, "Mobile workspace must not overflow");
      if (mobile) assert.ok(geometry.tabs.length && geometry.tabs.every(height => height <= 30.5), JSON.stringify(geometry));
      const row = `[data-forward-id="${forward.id}"]`;
      const start = `${row} .forward-row-actions button:first-child`;
      await driver.touch(start);
      await driver.wait(`!!document.querySelector('${row} a.open-forward-link')`);
      await driver.capture(`${stage}-compact-tabs-forward`);
      // Exercise the actual forwarding link and Android's external navigation,
      // without synthesizing unload events or removing an overlay.
      await driver.touch(`${row} a.open-forward-link`);
      for (let attempt = 0; attempt < 50; attempt++) {
        if (/mCurrentFocus=.*(?:chrome|resolver|intentresolver)/i.test(device("shell", "dumpsys", "window"))) break;
        await delay(200);
      }
      assert.match(device("shell", "dumpsys", "window"), /mCurrentFocus=.*(?:chrome|resolver|intentresolver)/i);
      device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
      await delay(800);
      for (const name of ["Settings", "Logs", "Connections", "Running"]) {
        await driver.touch(nav(name));
        await driver.wait(`document.querySelector('${nav(name)}')?.classList.contains('active')`);
      }
      await driver.touch(".running-tools > button.primary");
      await driver.touch(start);
      await driver.wait(`!document.querySelector('${row} a.open-forward-link')`);
      if (await cdp.evaluate("document.querySelector('#terminalPanelToggleButton')?.getAttribute('aria-pressed')!=='true'"))
        await driver.touch("#terminalPanelToggleButton");
      await driver.wait("document.querySelector('#terminalPanel')?.checkVisibility()");
      const terminal = `[data-panel-tab][title="${language === "zh-CN" ? "终端" : "Terminal"}"]`;
      await driver.touch(terminal);
      await driver.hideKeyboard();
      await driver.wait("!!document.querySelector('.panel-local-terminal .xterm-rows')?.textContent.includes('terminal-home')");
      const shellCount = () => cdp.evaluate("[...document.querySelectorAll('[data-local-pane]')].filter(e=>e.checkVisibility()).length");
      const previous = await shellCount();
      const panelMenu = !await cdp.evaluate(driver.visible('[data-panel-action="split_horizontal"]'));
      if (panelMenu) {
        await driver.touch('[data-panel-action="more_actions"]');
        await driver.touch('[data-terminal-display-action="split_horizontal"]');
      } else await driver.touch('[data-panel-action="split_horizontal"]');
      await driver.wait(`[...document.querySelectorAll('[data-local-pane]')].filter(e=>e.checkVisibility()).length>${previous}`);
      await driver.capture(`${stage}-split-terminals`);
      await driver.hideKeyboard();
      if (panelMenu) {
        await driver.touch('[data-panel-action="more_actions"]');
        await driver.touch('[data-terminal-display-action="hide_panel"]');
      } else await driver.touch('[data-panel-action="hide"]');
      await driver.wait("document.querySelector('#terminalPanelToggleButton')?.getAttribute('aria-pressed')==='false'");
      await driver.touch("#terminalPanelToggleButton");
      await driver.wait("document.querySelector('#terminalPanelToggleButton')?.getAttribute('aria-pressed')==='true'");
      // The shortcut list must remain top aligned even in a tall panel.
      await driver.touch(nav("Connections"));
      const group = '[data-action="connection-group-toggle"][data-group="Mobile%20feedback%20fixture"]';
      if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)})?.getAttribute('aria-expanded')==='false'`))
        await driver.touch(group);
      await driver.touch(`[data-action="connection-open-terminal"][data-connection-id="${connectionId}"]`);
      const quick = `[data-panel-tab][title="${language === "zh-CN" ? "快捷命令" : "Quick commands"}"]`;
      await driver.touch(quick);
      await driver.wait("!!document.querySelector('.terminal-panel .terminal-quick-command-list button')");
      const gap = await cdp.evaluate(`(()=>{const list=document.querySelector('.terminal-panel .terminal-quick-command-list');
        const item=list.querySelector('button');return item.getBoundingClientRect().top-list.getBoundingClientRect().top})()`);
      assert.ok(gap >= 0 && gap <= 12, "Quick commands must be at the top: " + gap);
      await driver.capture(`${stage}-top-commands`);
      console.log("PASS", stage, "30px tabs; forwarded browser return and four navigation actions; menu split/close; top commands");
    });
  } finally {
    if (runtime) {
      if (connectionId) await runtime.api(`/api/connections/${connectionId}`, "DELETE").catch(() => {});
      if (snippetId) await runtime.api(`/api/command-snippets/${snippetId}`, "DELETE").catch(() => {});
      if (preferences) await runtime.api("/api/runtime-settings", "PUT", {
        language:preferences.language, restore_workspace_tabs:preferences.restore_workspace_tabs
      }).catch(error => {console.error("Could not restore emulator preferences", error); process.exitCode = 1;});
      if (cdp && savedStorage) await cdp.evaluate(`(()=>{for(const [key,value] of Object.entries(${JSON.stringify(savedStorage)})){
        if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);
      }return true})()`).catch(error => {console.error("Could not restore emulator layout", error); process.exitCode = 1;});
      runtime.close();
    }
    cdp?.close();
    await fixture?.close();
    await new Promise(resolve => server.close(resolve));
    device("shell", "wm", "size", "reset");
    device("shell", "cmd", "uimode", "night", "no");
    device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "zh-CN");
  }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
