"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const {delay} = require("./check-runtime.cjs");

const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const directory = process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid/sftp-device-check";

// Called while check-sftp owns the real server fixture. Navigation and saving
// use production controls; the independent SSH connection checks saved bytes.
async function checkSftpUi(cdp, {connectionId, file, read, afterStage}) {
  fs.mkdirSync(directory, {recursive:true});
  const {visible, wait, capture, touch, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  let stage = "starting";
  try {
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
          cdp = client;
          const {size, language, theme} = context;
          stage = context.stage;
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
          await touch(`[data-action="connection-open-sftp"][data-connection-id="${connectionId}"]`);
          await touch("#sftpPathEditButton");
          if (size.name === "phone") assert.ok(await cdp.evaluate(
            "document.querySelector('#sftpPathInput').getBoundingClientRect().width>innerWidth*.5"),
            "The editable path is crowded out by history buttons");
          await touch("#sftpPathInput");
          await cdp.evaluate("document.querySelector('#sftpPathInput').select();true");
          await cdp.command("Input.insertText", {text:file.slice(0, file.lastIndexOf("/"))});
          await touch('#sftpPathEditor button[type="submit"]');
          await wait("document.querySelector('#sftpPathEditor')?.hidden===true");
          await hideKeyboard();
          const open = `.sftp-file-open-button[data-sftp-remote-path=${JSON.stringify(file)}]`;
          const more = `.sftp-row:has(.sftp-check[value=${JSON.stringify(file)}]) .sftp-row-action-more`;
          await wait(visible(more));
          const state = await cdp.evaluate(`({
            lang:document.documentElement.lang,theme:document.documentElement.dataset.theme,
            overflow:document.documentElement.scrollWidth>innerWidth+1
          })`);
          assert.deepEqual(state, {lang:language, theme, overflow:false});
          await capture(stage + "-list");
          if (await cdp.evaluate(visible(open))) await touch(open);
          else {
            await touch(more);
            await capture(stage + "-menu");
            await touch('#actionMenu [data-menu-path="0"]');
          }
          await wait(visible(".sftp-editor-modal"));
          await hideKeyboard();
          const editorState = await cdp.evaluate(`({
            overflow:document.documentElement.scrollWidth>innerWidth+1,
            clipped:[...document.querySelectorAll('.sftp-editor-window-controls button,.sftp-editor-modal>.actions button')]
              .filter(e=>e.checkVisibility()).filter(e=>{
                const r=e.getBoundingClientRect();return r.left<0||r.right>innerWidth+1||r.top<0||r.bottom>innerHeight+1;
              }).map(e=>e.id),
            labels:[...document.querySelectorAll('.sftp-editor-controls,.sftp-editor-options,.sftp-editor-modal>.actions')]
              .map(e=>e.textContent).join('\\n')
          })`);
          if (editorState.clipped.length) console.log("Editor layout diagnostic", await cdp.evaluate(`(()=>{
            const selectors=['.sftp-editor-modal','.sftp-editor-head','.sftp-editor-title',
              '.sftp-editor-window-controls','.sftp-editor-controls','.sftp-editor-workspace',
              '.sftp-editor-options','.sftp-editor-modal>.actions'];
            return {viewport:[innerWidth,innerHeight],roots:[...document.querySelectorAll('.sftp-editor-floating-root,.terma-sftp-editor-root')]
              .map(e=>({class:e.className,html:e.parentElement.className})),sheets:[...document.styleSheets].map(s=>s.href),
              elements:selectors.map(selector=>{const e=document.querySelector(selector),s=getComputedStyle(e),r=e.getBoundingClientRect();
                return {selector,display:s.display,rows:s.gridTemplateRows,cols:s.gridTemplateColumns,height:s.height,
                  minHeight:s.minHeight,overflow:s.overflow,scrollTop:e.scrollTop,rect:[r.x,r.y,r.width,r.height]};})};
          })()`));
          assert.equal(editorState.overflow, false);
          assert.deepEqual(editorState.clipped, [], JSON.stringify(editorState));
          if (language === "en-US") assert.doesNotMatch(editorState.labels, /[\u4e00-\u9fff]/);
          await capture(stage + "-editor");
          if (size.name === "phone") {
            assert.equal(await cdp.evaluate("document.querySelector('#sftpEditorControls').checkVisibility()"), false);
            await touch("#sftpEditorOptionsToggle");
            assert.equal(await cdp.evaluate("document.querySelector('#sftpEditorOptionsToggle').getAttribute('aria-expanded')"), "true");
            await touch("#sftpEditorControls");
            await capture(stage + "-options");
            await touch("#sftpEditorOptionsToggle");
            assert.equal(await cdp.evaluate("document.querySelector('#sftpEditorOptionsToggle').getAttribute('aria-expanded')"), "false");
          }
          await touch("#sftpTextEditor");
          const marker = `ANDROID_TOUCH_SAVE_${stage}_`;
          await cdp.command("Input.insertText", {text:marker});
          await wait(`document.querySelector('#sftpTextEditor')?.__termaAceEditor?.getValue()
            .includes(${JSON.stringify(marker)})`);
          // Ace receives inserted text before the native IME finishes opening.
          // Check the keyboard layout only after Android has resized WebView.
          await wait("matchMedia('(max-height:460px)').matches");
          assert.deepEqual(await cdp.evaluate(`({
            controls:[...document.querySelectorAll('.sftp-editor-window-controls button,.sftp-editor-modal>.actions button')]
              .filter(e=>e.checkVisibility()).filter(e=>{
                const r=e.getBoundingClientRect();return r.left<0||r.right>innerWidth+1||r.top<0||r.bottom>innerHeight+1;
              }).map(e=>e.id),
            compact:!document.querySelector('#sftpEditorControls').checkVisibility()
          })`), {controls:[], compact:true}, "Editor actions must remain visible with the Android keyboard open");
          await capture(stage + "-input");
          await touch("#sftpTextSave");
          let saved = false;
          for (let attempt = 0; attempt < 100 && !saved; attempt++) {
            saved = (await read(file)).toString("utf8").includes(marker);
            if (!saved) await delay(100);
          }
          assert.ok(saved, "Touched Save did not persist the editor contents");
          await hideKeyboard();
          await touch("#sftpEditorCloseTop");
          console.log(`PASS APK real SFTP list/editor, touch input and verified save ${stage}`);
          if (afterStage) await afterStage(cdp, {stage, language, theme, touch, wait, visible, connectionId});
    });
    return cdp;
  } catch (error) {
    try { await capture("failure"); } catch {}
    cdp?.close();
    throw new Error(`${stage}: ${error.message}`, {cause:error});
  }
}

module.exports = {checkSftpUi};
