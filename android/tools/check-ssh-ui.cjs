"use strict";

const assert = require("node:assert/strict");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");

// Real APK controls backed by check-ssh's authenticated SSH servers.
// The page's API, sockets and feature state are never replaced with stubs.
async function checkSshUi(cdp, {connectionId, targets, command, marker, inputs}) {
  const {visible, wait, capture, touch, hideKeyboard} = createWebUiDriver(
    () => cdp, process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid/ssh-device-check");
  const selected = (process.env.TERMA_ANDROID_UI_CASES || "").split(",").filter(Boolean);
  for (const name of selected) assert.match(name, /^(phone|tablet)-(en-US|zh-CN)-(light|dark)$/);
  let stage = "starting";
  const layout = async (selector, language, theme) => {
    const result = await cdp.evaluate(`({
      language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
      overflow:document.documentElement.scrollWidth>innerWidth+1,
      labels:[...document.querySelectorAll(${JSON.stringify(selector)})]
        .map(e=>[e.textContent,e.title,e.getAttribute('aria-label'),e.getAttribute('placeholder')].join(' ')).join('\\n')
    })`);
    assert.equal(result.language, language);
    assert.equal(result.theme, theme);
    assert.equal(result.overflow, false);
    if (language === "en-US") assert.doesNotMatch(result.labels, /[\u4e00-\u9fff]/);
  };
  try {
    for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
      cdp.close();
      device("shell", "wm", "size", `${size.width}x${size.height}`);
      await delay(700);
      cdp = await openDevTools();
      for (const language of ["en-US", "zh-CN"]) {
        assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(language)}})})
          .then(r=>r.status)`), 200);
        cdp.close();
        device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
        await delay(700);
        cdp = await openDevTools();
        for (const theme of ["light", "dark"]) {
          stage = `${size.name}-${language}-${theme}`;
          if (selected.length && !selected.includes(stage)) continue;
          await cdp.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)});true`);
          cdp.close();
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          await delay(700);
          device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
          cdp = await openDevTools();
          await cdp.command("Page.reload");
          await delay(2000);
          await hideKeyboard();
          if (await cdp.evaluate(visible('[data-panel-action="hide"]'))) await touch('[data-panel-action="hide"]');
          if (size.name === "phone" && await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
          if (!await cdp.evaluate(visible("#connectionGroups"))) {
            await touch(size.name === "phone" ? "#mobileConnections" : "#navConnections");
          }
          const group = '[data-action="connection-group-toggle"][data-group="Android%20checks"]';
          await wait(visible(group));
          if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)}).getAttribute('aria-expanded')==='false'`)) {
            await touch(group);
          }
          await touch(`[data-action="connection-open-terminal"][data-connection-id="${connectionId}"]`);
          await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.includes('TERMA_ANDROID_SSH_READY'))");
          const input = "UI_" + stage + "_中文";
          await touch("#terminalMount .xterm-screen");
          await cdp.command("Input.insertText", {text:input});
          for (let attempt = 0; attempt < 100 && !inputs().includes(input); attempt++) await delay(100);
          assert.ok(inputs().includes(input), "Touched terminal input did not reach the SSH server");
          await hideKeyboard();
          await layout(".terminal-toolbar button,#terminalMobileInput", language, theme);
          await capture(stage + "-terminal");

          if (size.name === "phone") await touch("#mobileBack");
          await touch(size.name === "phone" ? "#mobileCommand" : "#navCommand");
          if (await cdp.evaluate(visible(".batch-tools .primary"))) await touch(".batch-tools .primary");
          await wait(visible("#batchCommandText"));
          await touch(".batch-page-head .batch-actions button:last-child");
          for (const id of targets) await touch(`.batch-target:has(.batch-command-check[value="${id}"])`);
          await touch("#batchCommandText");
          await cdp.command("Input.insertText", {text:command});
          await hideKeyboard();
          await layout(".batch-run-actions button,.batch-field>span,.batch-page-head,.batch-target-head", language, theme);
          await capture(stage + "-batch-draft");
          await touch(".batch-run-actions .primary");
          await wait("document.querySelectorAll('.batch-result.ok').length===2&&document.querySelectorAll('.batch-result.bad').length===1");
          assert.deepEqual(await cdp.evaluate(`({
            ok:document.querySelectorAll('.batch-result.ok').length,
            failed:document.querySelectorAll('.batch-result.bad').length,
            count:document.querySelectorAll('.batch-result').length,
            output:[...document.querySelectorAll('.command-output')].every(e=>e.textContent.includes(${JSON.stringify(marker)}))
          })`), {ok:2, failed:1, count:3, output:true});
          await touch("#batchCommandResults");
          await capture(stage + "-batch-results");
          await touch("#batchCommandStatus button");
          await wait("document.querySelector('.log-view')?.textContent.includes(" + JSON.stringify(marker) + ")");
          await layout(".log-view-actions button", language, theme);
          await capture(stage + "-log");
          await touch(".log-view-actions button:last-child");
          await touch("#logDetailSearch");
          await cdp.command("Input.insertText", {text:marker});
          await cdp.command("Input.dispatchKeyEvent", {type:"keyDown", key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
          await cdp.command("Input.dispatchKeyEvent", {type:"keyUp", key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
          await hideKeyboard();
          await wait("!!document.querySelector('.log-view mark')");
          await layout(".log-detail-search-actions button,#logDetailSearch", language, theme);
          await capture(stage + "-log-search");
          console.log("PASS APK touched SSH input, batch results and searchable logs " + stage);
        }
      }
    }
    return cdp;
  } catch (error) {
    try { await capture("failure"); } catch {}
    cdp?.close();
    throw new Error(stage + ": " + error.message, {cause:error});
  }
}

module.exports = {checkSshUi};
