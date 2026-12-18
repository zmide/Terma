"use strict";

const assert = require("node:assert/strict");
const {device} = require("./check-runtime.cjs");
const {nodes, waitNode, tap} = require("./check-native.cjs");
const {openDisplay, stopDisplay} = require("./x11-ui-driver.cjs");

async function assertComposerVisible(cdp, {busy = false, keyboard = false} = {}) {
  if (keyboard) assert.ok(/^\s*mInputShown=true\s*$/m.test(device("shell", "dumpsys", "input_method")),
    "The layout check requires the actual Android input method");
  const result = await cdp.evaluate(`(()=>{
    const panel=[...document.querySelectorAll('.terminal-ai-panel')].find(e=>e.checkVisibility());
    const viewport=visualViewport;
    const area={left:viewport?.offsetLeft||0,top:viewport?.offsetTop||0,
      right:(viewport?.offsetLeft||0)+(viewport?.width||innerWidth),
      bottom:(viewport?.offsetTop||0)+(viewport?.height||innerHeight)};
    const selectors=['[data-terminal-ai-prompt]','[data-terminal-ai-mode="chat"]',
      '[data-terminal-ai-mode="agent"]',${JSON.stringify(busy ? "[data-terminal-ai-stop]" : "[data-terminal-ai-send]")}];
    const controls=selectors.map(selector=>{
      const e=panel?.querySelector(selector),r=e?.getBoundingClientRect();
      // Cardinal points stay inside circular icon buttons as well as fields.
      const points=r?[[r.left+r.width/2,r.top+r.height/2],
        [r.left+r.width/4,r.top+r.height/2],[r.right-r.width/4,r.top+r.height/2],
        [r.left+r.width/2,r.top+r.height/4],[r.left+r.width/2,r.bottom-r.height/4]]:[];
      return {selector,visible:!!e?.checkVisibility(),focus:document.activeElement===e,
        rect:r?{left:r.left,top:r.top,right:r.right,bottom:r.bottom}:null,
        hit:!!e&&points.every(([x,y])=>e.contains(document.elementFromPoint(x,y)))};
    });
    return {area,controls,focusedPrompt:document.activeElement===panel?.querySelector('[data-terminal-ai-prompt]'),
      horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1};
  })()`);
  assert.equal(result.horizontalOverflow, false);
  if (keyboard) assert.equal(result.focusedPrompt, true, "Opening the panel must keep focus on its prompt");
  for (const control of result.controls) {
    assert.equal(control.visible, true, JSON.stringify(result));
    const r = control.rect, a = result.area;
    assert.ok(r.left >= a.left - 1 && r.top >= a.top - 1 && r.right <= a.right + 1 && r.bottom <= a.bottom + 1,
      "Composer control outside the visible viewport: " + JSON.stringify(result));
    assert.equal(control.hit, true, "Composer control clipped or covered: " + JSON.stringify(result));
  }
  return result;
}

function assertNativeToolbar(language) {
  const label = language === "zh-CN" ? "工作区工具栏" : "Workspace toolbar";
  const all = nodes(), toolbar = all.find(node => node["content-desc"] === label);
  assert.ok(toolbar, "Missing labeled native workspace toolbar");
  const bounds = toolbar.bounds.match(/\d+/g).map(Number);
  const density = device("shell", "wm", "density").match(/\d+/g).at(-1) / 160;
  assert.ok((bounds[3] - bounds[1]) / density <= 56, "Native workspace toolbar wrapped into multiple rows");
  const labels = language === "zh-CN" ? ["X11 显示", "终端", "应用设置"] :
    ["X11 display", "Terminal", "App settings"];
  const actions = labels.map(text => {
    const node = all.find(node => node["content-desc"] === text && node.clickable === "true");
    assert.ok(node, "Missing native toolbar action: " + text);
    const r = node.bounds.match(/\d+/g).map(Number);
    assert.ok(r[0] >= bounds[0] && r[2] <= bounds[2] && r[1] >= bounds[1] && r[3] <= bounds[3], text);
    assert.ok((r[2] - r[0]) / density >= 47 && (r[3] - r[1]) / density >= 47, "Native action touch target too small");
    return r;
  });
  assert.ok(actions.every(r => Math.abs(r[1] - actions[0][1]) <= 1), "Native actions are not aligned");
  return {heightDp:(bounds[3] - bounds[1]) / density, actions};
}

async function exerciseNativeToolbar(cdp, ui, context) {
  const settings = context.language === "zh-CN" ? "应用设置" : "App settings";
  const workspace = context.language === "zh-CN" ? "工作区" : "Workspace";
  const terminal = context.language === "zh-CN" ? "终端" : "Terminal";
  tap(await waitNode(node => node["content-desc"] === settings && node.clickable === "true"));
  await waitNode(node => node.text === settings);
  await ui.captureNative(context.stage + "-native-settings");
  tap(await waitNode(node => node["content-desc"] === workspace && node.clickable === "true"));
  await ui.wait("document.visibilityState==='visible'");
  const existingTerminals = await cdp.evaluate("document.querySelectorAll('.panel-local-terminal').length");
  tap(await waitNode(node => node["content-desc"] === terminal && node.clickable === "true"));
  await ui.wait(`!![...document.querySelectorAll('.panel-local-terminal .xterm-rows')]
    .find(e=>e.checkVisibility()&&e.textContent.includes('terminal-home'))`);
  await ui.hideKeyboard();
  await ui.captureNative(context.stage + "-native-terminal");
  assert.equal(await cdp.evaluate("document.querySelectorAll('.panel-local-terminal').length"),
    existingTerminals || 1, "The native shortcut must reuse an existing local terminal");
  if (!existingTerminals) {
    await ui.touch('[data-local-action="close_terminal"]');
    await ui.touch("#workspaceCloseTabsConfirm");
    await ui.wait("document.querySelectorAll('.panel-local-terminal .xterm-rows').length===0");
  }
  assert.equal(device("shell", "ps", "-A").includes("com.zmide.terma:x11"), false,
    "Do not stop an existing native display");
  await openDisplay();
  await ui.captureNative(context.stage + "-native-display");
  await stopDisplay();
  await ui.wait("document.visibilityState==='visible'");
}

module.exports = {assertComposerVisible, assertNativeToolbar, exerciseNativeToolbar};
