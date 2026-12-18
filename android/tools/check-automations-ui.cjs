"use strict";

// Production controls in the installed APK. check-sftp owns the real SSH
// fixture; check-automations owns the isolated task, paths and cleanup.
const assert = require("node:assert/strict");
const {delay} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const directory = "F:/TermaAndroid/automation-device-check";
const root = ".sftp-automation-manager";

async function checkAutomationsUi(cdp, {api, setClient, fixture}) {
  const {visible, wait, capture, touch, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  const row = `[data-sftp-automation-id="${fixture.id}"]`;
  const action = index => `${row} .automation-actions button:nth-child(${index})`;
  let stage = "starting";
  const field = async (selector, text) => {
    await touch(selector);
    // Android's IME can deliver a late selection update while it opens.
    // Select after that transition and verify what was actually entered.
    await delay(700);
    await cdp.command("Input.dispatchKeyEvent", {
      type:"rawKeyDown", key:"a", code:"KeyA", windowsVirtualKeyCode:65, modifiers:2
    });
    await cdp.command("Input.dispatchKeyEvent", {
      type:"keyUp", key:"a", code:"KeyA", windowsVirtualKeyCode:65, modifiers:2
    });
    await wait(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});
      return e===document.activeElement&&e.selectionStart===0&&e.selectionEnd===e.value.length;})()`);
    await cdp.command("Input.dispatchKeyEvent", {
      type:"rawKeyDown", key:"Backspace", code:"Backspace", windowsVirtualKeyCode:8
    });
    await cdp.command("Input.dispatchKeyEvent", {
      type:"keyUp", key:"Backspace", code:"Backspace", windowsVirtualKeyCode:8
    });
    await wait(`document.querySelector(${JSON.stringify(selector)}).value===''`);
    await cdp.command("Input.insertText", {text});
    assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).value`), text);
    await hideKeyboard();
  };
  const layout = async (selector, {language, theme}, {footer = false} = {}) => {
    await wait(`Math.abs(parseFloat(getComputedStyle(document.documentElement)
      .getPropertyValue('--visible-viewport-height'))-Math.min(innerHeight,visualViewport.height))<=1`);
    await cdp.command("Page.captureScreenshot", {format:"png"});
    const result = await cdp.evaluate(`(()=>{
      const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect();
      const buttons=${footer ? "[...e.querySelectorAll(':scope > footer button')]" : "[]"};
      return {language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
        viewport:[innerWidth,innerHeight],rect:[r.left,r.top,r.width,r.height],
        overflow:document.documentElement.scrollWidth>innerWidth+1||e.scrollWidth>e.clientWidth+1,
        outside:r.left<0||r.right>innerWidth+1||r.top<0||r.bottom>innerHeight+1,
        clipped:buttons.filter(b=>b.checkVisibility()).some(b=>{const q=b.getBoundingClientRect();
          return q.left<0||q.right>innerWidth+1||q.top<0||q.bottom>innerHeight+1;}),
        labels:[...e.querySelectorAll('button,label,h2,small,.operations-safety')]
          .filter(b=>!b.closest('.automation-tree-entry')).map(b=>
          [b.textContent,b.title,b.getAttribute('aria-label'),b.getAttribute('placeholder')].join(' ')).join('\\n'),
        effects:[...e.querySelectorAll('button')].filter(b=>b.checkVisibility()).some(b=>{
          const s=getComputedStyle(b);return s.boxShadow!=='none'||s.backgroundImage!=='none';})};
    })()`);
    assert.equal(result.language, language); assert.equal(result.theme, theme);
    assert.equal(result.overflow, false, "Horizontal overflow: " + JSON.stringify(result));
    assert.equal(result.outside, false, "Dialog outside viewport: " + JSON.stringify(result));
    assert.equal(result.clipped, false, "Clipped footer: " + JSON.stringify(result));
    assert.equal(result.effects, false, "Non-flat controls: " + JSON.stringify(result));
    if (language === "en-US") assert.doesNotMatch(result.labels, /[\u4e00-\u9fff]/);
  };
  try {
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client; setClient(client); stage = context.stage;
      await hideKeyboard();
      if (await cdp.evaluate(visible("#operationPanePinGuide:not([hidden]) button")))
        await touch("#operationPanePinGuide button");
      if (context.size.name === "phone" && !await cdp.evaluate(visible("#sftpAutomationQuickButton"))) {
        if (await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
        await touch("#mobileConnections");
        const group = '[data-action="connection-group-toggle"][data-group="Android%20checks"]';
        await wait(visible(group));
        if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)}).getAttribute('aria-expanded')==='false'`))
          await touch(group);
        await touch(`[data-action="connection-open-sftp"][data-connection-id="${fixture.connection_id}"]`);
      }
      await touch("#sftpAutomationQuickButton");
      await wait(visible(row));
      await layout(root, context); await capture(stage + "-manager");
      await touch(action(3));
      await wait(visible("#sftpAutomationName")); await hideKeyboard();
      assert.equal(await cdp.evaluate("document.querySelector('#sftpAutomationLocal').value"), fixture.local_path);
      await layout(root, context); await capture(stage + "-form");
      await touch("#automationChoose");
      const picker = '[data-automation-layer="picker"]';
      await wait(visible(picker + " .automation-tree-entry"));
      await layout(picker, context, {footer:true}); await capture(stage + "-workspace-picker");
      await touch(picker + " .operations-head button");
      await touch("#automationBrowse");
      await wait(visible(picker + " .automation-tree-entry"));
      await layout(picker, context, {footer:true}); await capture(stage + "-remote-picker");
      await touch(picker + " .operations-head button");
      const name = "Android sync " + stage;
      await field("#sftpAutomationName", name);
      await touch("#sftpAutomationEnabled");
      assert.equal(await cdp.evaluate("document.querySelector('#sftpAutomationEnabled').checked"), true);
      await touch("#sftpAutomationEnabled");
      await touch("#sftpAutomationExcludes");
      await wait("innerHeight<400");
      await wait(`(()=>{
        const field=document.querySelector('#sftpAutomationExcludes'),r=field.getBoundingClientRect();
        const body=field.closest('form').getBoundingClientRect();
        return document.activeElement===field&&r.top>=body.top&&r.bottom<=body.bottom+1&&
          r.top>=0&&r.bottom<=innerHeight;
      })()`);
      await layout(root, context); await capture(stage + "-keyboard");
      await hideKeyboard();
      await touch("#automationSave");
      await wait(visible(row));
      assert.equal((await api(`/api/sftp/automations/${fixture.id}`)).data.name, name);
      assert.equal((await api(`/api/sftp/automations/${fixture.id}`)).data.enabled, false);
      await touch(action(4));
      await wait(visible(".automation-run"));
      await touch(".automation-run > summary");
      await layout(root, context); await capture(stage + "-history");
      await touch("#automationClear");
      const confirm = '[data-automation-layer="confirm"]';
      await layout(confirm, context, {footer:true}); await capture(stage + "-clear-confirm");
      await touch(confirm + " footer button:first-child");
      await touch(".automation-main > footer button:last-child");
      await wait(visible(row));
      await touch(action(7));
      await layout(confirm, context, {footer:true}); await capture(stage + "-delete-confirm");
      await touch(confirm + " footer button:first-child");
      assert.equal((await api(`/api/sftp/automations/${fixture.id}`)).status, 200);
      await touch(".automation-main > .operations-head button");
      await wait(`!document.querySelector(${JSON.stringify(root)})`);
      console.log("PASS APK automation manager, edit/save, workspace/remote pickers, IME, history and confirmations " + stage);
    });
    return cdp;
  } catch (error) {
    try { console.error("Automation viewport", JSON.stringify(await cdp.evaluate(`(()=>{
      const field=document.querySelector('#sftpAutomationExcludes');
      const rect=e=>{if(!e)return null;const r=e.getBoundingClientRect(),s=getComputedStyle(e);
        return {top:r.top,bottom:r.bottom,height:r.height,client:e.clientHeight,
          scroll:e.scrollHeight,offset:e.scrollTop,flex:s.flex,overflow:s.overflow};};
      return {viewport:[innerWidth,innerHeight,visualViewport.height,visualViewport.offsetTop],
        active:document.activeElement?.id,field:rect(field),body:rect(field?.closest('form')),
        label:rect(field?.parentElement),main:rect(field?.closest('.automation-main')),
        dialog:rect(field?.closest('.modal-card'))};})()`))); }
    catch (diagnosticError) { console.error(diagnosticError.message); }
    try { await capture("failure"); } catch (captureError) { console.error(captureError.message); }
    throw new Error(`${stage}: ${error.message}`, {cause:error});
  }
}

module.exports = {checkAutomationsUi};
