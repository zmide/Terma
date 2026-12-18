"use strict";

const assert = require("node:assert/strict");
const {device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode, saveDocument, assertNoStagedExport} = require("./check-native.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const directory = "F:/TermaAndroid/config-device-check";

async function checkConfigUi(cdp, {prefix, connectionId, workspaceId, secret, call, pruneSnapshots, setClient}) {
  const {touch, wait, visible, capture, capturePicker, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  const files = new Set();
  let stage = "starting", language = "en-US";
  const translated = key => {
    const [namespace, path] = key.split(":");
    return path.split(".").reduce((item, part) => item[part],
      require(`../../public/locales/${language}/${namespace}.json`));
  };
  const action = (key, scope = "") => touch(`${scope} button[title=${JSON.stringify(translated(key))}]`.trim());
  const chooseFile = async (selector, name) => {
    await touch(selector);
    const file = await waitNode(node => node.text === name);
    capturePicker(stage + "-config-open-picker");
    tap(file);
    await wait("!!document.querySelector(" + JSON.stringify(selector) + ")?.files?.length");
  };
  const exported = async (suffix, verify) => {
    await waitNode(node => node["resource-id"] === "android:id/button1" && node.enabled === "true");
    const name = nodes().find(node => node.class === "android.widget.EditText")?.text;
    assert.ok(name?.endsWith(suffix));
    files.add(name);
    capturePicker(stage + (suffix === ".terma-config.json" ? "-config-save-picker" : "-workspace-save-picker"));
    const text = await saveDocument(name, content => {
      try { return verify(JSON.parse(content)); } catch { return false; }
    });
    await assertNoStagedExport();
    return {name, data:JSON.parse(text)};
  };
  const confirm = async () => {
    await wait(visible('.forward-question [data-choice="0"]'));
    await capture(stage + "-confirm");
    await touch('.forward-question [data-choice="0"]');
    await wait("!document.querySelector('.forward-question')");
  };
  async function openExchange(size, section) {
    if (await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
    await touch(size.name === "phone" ? "#mobileImport" : "#navImport");
    await touch(`[data-explorer-section="${section}"]`);
    await wait(visible("#" + section));
  }
  async function manager() {
    await touch("#quickPanelButton");
    await touch("#quickPanelInput");
    await cdp.command("Input.insertText", {text:translated("common:command_palette.manage_workspaces")});
    await wait(`!![...document.querySelectorAll('#quickPanelResults .quick-result')]
      .find(e=>e.querySelector('strong')?.textContent===${JSON.stringify(translated("common:command_palette.manage_workspaces"))})`);
    const index = await cdp.evaluate(`[...document.querySelectorAll('#quickPanelResults .quick-result')]
      .find(e=>e.querySelector('strong')?.textContent===${JSON.stringify(translated("common:command_palette.manage_workspaces"))}).dataset.index`);
    await touch(`#quickPanelResults .quick-result[data-index="${index}"]`);
    await wait(visible(".named-workspace-manager"));
    await hideKeyboard();
  }
  async function checkLayout(selector) {
    const state = await cdp.evaluate(`(()=>{
      const root=document.querySelector(${JSON.stringify(selector)}),r=root.getBoundingClientRect();
      return {overflow:document.documentElement.scrollWidth>innerWidth+1,
        contentOverflow:root.scrollWidth>root.clientWidth+1,
        height:r.height,
        chinese:document.documentElement.lang==='en-US'&&/[\\u4e00-\\u9fff]/.test(root.innerText),
        effects:[...root.querySelectorAll('button')].filter(e=>e.checkVisibility())
          .some(e=>{const s=getComputedStyle(e);return s.boxShadow!=='none'||s.backgroundImage!=='none';})};
    })()`);
    assert.equal(state.overflow, false); assert.equal(state.contentOverflow, false);
    assert.equal(state.chinese, false); assert.equal(state.effects, false);
    assert.ok(state.height > 100);
  }
  try {
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client; setClient(client);
      stage = context.stage; language = context.language;
      await hideKeyboard();
      await openExchange(context.size, "import-export");
      await wait(visible("#backupBundleNote"));
      assert.equal(await cdp.evaluate("!!document.querySelector('#db_restore_upload')"), false);
      assert.equal(await cdp.evaluate("document.querySelector('[data-selection=\"passwords\"]').checked"), false);
      await action("settings:auto.config_selection_export", "#import-export");
      const config = await exported(".terma-config.json", data => data.type === "terma-config-selection");
      assert.equal(config.data.data.connections.find(item => item.id === connectionId).ssh_password, null);
      await call("/api/connections/" + connectionId, "PUT", {
        ...config.data.data.connections.find(item => item.id === connectionId), name:prefix + "_ui_changed"
      });
      await chooseFile("#config_selection_upload", config.name);
      await capture(stage + "-config-file");
      await action("settings:auto.config_selection_import", "#import-export");
      await confirm();
      await wait(`fetch('/api/connections').then(r=>r.json()).then(rows=>rows.some(r=>
        r.id===${connectionId}&&r.name===${JSON.stringify(prefix)}))`);
      const importedLabel = language === "zh-CN" ? "批量命令" : "batch commands";
      await wait(`document.querySelector('.toast')?.innerText.includes(${JSON.stringify(importedLabel)})`);
      const importNotice = await cdp.evaluate("document.querySelector('.toast')?.innerText");
      assert.doesNotMatch(importNotice, /(?:个|commands)0(?:\s|$)/);
      const retained = await call("/api/config-selection/export", "POST", {selection:{connections:true, passwords:true}});
      assert.equal(retained.data.connections.find(item => item.id === connectionId).ssh_password, secret,
        "A password-free import must preserve the existing encrypted password");
      await checkLayout(".exchange-page");
      await capture(stage + "-config-restored");
      console.log("PASS APK touched selective export, native save/open and configuration import " + stage);

      // Use a distinct filename in every case: DocumentsProvider retains its
      // own rows after adb fixture cleanup and otherwise adds a "(1)" suffix.
      const saved = (await call("/api/named-workspaces")).find(item => item.id === workspaceId);
      await call("/api/named-workspaces/" + workspaceId, "PUT", {...saved, name:prefix + "_" + stage});
      await manager();
      const row = `[data-workspace-id="${workspaceId}"]`;
      await wait(visible(row));
      await checkLayout(".named-workspace-manager");
      await capture(stage + "-workspace-manager");
      await action("common:auto.export", row);
      const workspace = await exported(".terma-workspace.json", data => data.format === "terma-named-workspace");
      assert.equal(workspace.data.workspace.layout.tabs.length, 2);
      assert.doesNotMatch(JSON.stringify(workspace.data), /ssh_password|private_key_passphrase|encryption_salt/);
      await action("common:auto.import", ".named-workspace-toolbar");
      const file = await waitNode(node => node.text === workspace.name);
      capturePicker(stage + "-workspace-open-picker");
      tap(file);
      await wait(`document.querySelectorAll('.named-workspace-list article').length>=2`);
      const imported = (await call("/api/named-workspaces"))
        .find(item => item.name.startsWith(prefix) && item.id !== workspaceId);
      assert.ok(imported);
      await capture(stage + "-workspace-imported");
      await action("common:auto.open", `[data-workspace-id="${imported.id}"]`);
      await wait(visible(".named-workspace-preview"));
      await capture(stage + "-workspace-preview");
      await action("common:named_workspaces.confirm_open", ".named-workspace-manager footer");
      await wait("!!document.querySelector('[data-tab-key=\"settings\"]')&&!!document.querySelector('[data-tab-key=\"import\"]')");
      await capture(stage + "-workspace-opened");
      // Leave through the production command-window Back stack.
      for (let attempt = 0; attempt < 4 && await cdp.evaluate(visible(".command-page-back")); attempt++)
        await touch(".command-page-back");
      if (await cdp.evaluate(visible("#quickPanelInput")))
        await cdp.command("Input.dispatchKeyEvent", {type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
      await call("/api/named-workspaces/" + imported.id, "DELETE");
      await pruneSnapshots();
      console.log("PASS APK touched named workspace native export/import, preview and restored tabs " + stage);
    });
    return cdp;
  } catch (error) {
    try {
      if (/mCurrentFocus=.*com\.google\.android\.documentsui/.test(device("shell", "dumpsys", "window")))
        capturePicker("failure-picker");
      else await capture("failure");
    } catch (captureError) { console.error("Capture:", captureError.message); }
    throw new Error(`${stage}: ${error.message}`, {cause:error});
  } finally {
    for (const name of files) {
      assert.ok(/^[^/\\]+\.(terma-config|terma-workspace)\.json$/.test(name));
      device("shell", "rm", "-f", "/sdcard/Download/" + name);
    }
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
  }
}

module.exports = {checkConfigUi};
