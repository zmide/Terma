"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {device, delay} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const {tap} = require("./check-native.cjs");
const display = require("./x11-ui-driver.cjs");

/** Real launcher controls, saved SSH identity, native display and remote process exit. */
async function checkX11LauncherUi(cdp, {connectionId, setClient}) {
  const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "x11-launcher-ui");
  const {visible, wait, touch, capture, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  return runWebUiMatrix(cdp, async (client, {stage, size, language, theme}) => {
    cdp = client;
    setClient(cdp);
    await hideKeyboard();
    if (await cdp.evaluate(visible('[data-panel-action="hide"]'))) await touch('[data-panel-action="hide"]');
    if (size.name === "phone" && await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
    if (!await cdp.evaluate(visible("#connectionGroups")))
      await touch(size.name === "phone" ? "#mobileConnections" : "#navConnections");
    const group = '[data-action="connection-group-toggle"][data-group="Android%20checks"]';
    await wait(visible(group));
    if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)}).getAttribute('aria-expanded')==='false'`))
      await touch(group);
    await touch(`[data-action="connection-open-terminal"][data-connection-id="${connectionId}"]`);
    await wait("document.querySelector('#terminalStatus')?.dataset.connectionState==='connected'");
    await touch(".terminal-x11-button");
    await touch('[data-terminal-display-action="launch-app"]');
    await wait(visible("#x11AppCommand:not(:disabled)"));
    await wait("!document.querySelector('.x11-app-launcher button[type=submit]')?.disabled");
    const layout = await cdp.evaluate(`({
      language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
      overflow:document.documentElement.scrollWidth>innerWidth+1,
      actions:[...document.querySelectorAll('.x11-app-launcher .actions button')].every(e=>{
        const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1;
      }),
      text:document.querySelector('.x11-app-launcher').textContent
    })`);
    assert.equal(layout.language, language); assert.equal(layout.theme, theme);
    assert.equal(layout.overflow, false); assert.equal(layout.actions, true);
    if (language === "en-US") assert.doesNotMatch(layout.text, /[\u4e00-\u9fff]/);
    await capture(stage + "-launcher");
    for (const [selector, text] of [
      ["#x11AppCommand", "/usr/bin/timeout"],
      ["#x11AppArgs", "90s xmessage -buttons OK:42 -default OK -geometry 600x300+100+100 Terma-launcher-" + stage]
    ]) {
      await touch(selector);
      await delay(700);
      device("shell", "input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A");
      await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});
        return document.activeElement===e&&e.selectionStart===0&&e.selectionEnd===e.value.length;})()`);
      device("shell", "input", "keyevent", "KEYCODE_DEL");
      await wait(`document.querySelector(${JSON.stringify(selector)}).value===''`);
      // Keep both selection and editing on the Android input connection. CDP
      // insertText may retain the IME's previous selection on a resized WebView.
      assert.match(text, /^[A-Za-z0-9 /:._+\-]+$/);
      device("shell", "input", "text", text.replaceAll(" ", "%s"));
      assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).value`), text);
    }
    await hideKeyboard();
    await display.openDisplay();
    await display.returnToWorkspace();
    await touch('.x11-app-launcher button[type="submit"]');
    try {
      await wait("!document.querySelector('.x11-app-launcher')");
    } catch (error) {
      await capture(stage + "-launch-failure");
      throw new Error(error.message + ": " + await cdp.evaluate(
        "document.querySelector('.x11-app-launcher')?.textContent"), {cause:error});
    }
    await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>/\\[X11\\].*(Forwarding established|转发已建立)/.test(e.textContent))");
    await capture(stage + "-terminal");
    await hideKeyboard();
    await delay(1800);
    let surface;
    try { surface = await display.openDisplay(); }
    catch (error) { display.capture("failed-" + stage); throw error; }
    const area = surface.bounds.match(/\d+/g).map(Number);
    device("shell", "input", "tap", String(Math.round(area[0] + 250 / 1280 * (area[2] - area[0]))),
      String(Math.round(area[1] + 180 / 1024 * (area[3] - area[1]))));
    await display.applicationPixels("launcher-" + stage, area);
    tap(await display.revealAction(/^Enter$/));
    await display.returnToWorkspace();
    await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>/(exit code|退出码)\\s*42/.test(e.textContent))");
    await wait("fetch('/api/xserver').then(r=>r.json()).then(d=>!d.available)");
    for (let tab = 0; tab < 2; tab++) {
      const close = await cdp.evaluate(visible(".mobile-workspace-tab.active .mobile-workspace-tab-close"))
        ? ".mobile-workspace-tab.active .mobile-workspace-tab-close" : ".tab.active .tab-close";
      await touch(close);
      if (await cdp.evaluate(visible("#workspaceCloseTabsConfirm"))) await touch("#workspaceCloseTabsConfirm");
    }
    console.log("PASS APK touched shared X11 launcher, direct SSH, native display and remote exit 42 " + stage);
    return cdp;
  });
}

module.exports = {checkX11LauncherUi};
