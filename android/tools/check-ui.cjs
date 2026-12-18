"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode, saveDocument} = require("./check-native.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid", "ui-check");

async function openNativeSettings(driver, cdp) {
  if (await cdp.evaluate("document.querySelector('.android-app-settings-link')?.checkVisibility()")) {
    await driver.touch('.android-app-settings-link');
    return;
  }
  if (await cdp.evaluate("document.querySelector('#mobileBack')?.checkVisibility()"))
    await driver.touch('#mobileBack');
  const mobile = await cdp.evaluate("document.querySelector('#mobileSettings')?.checkVisibility()");
  await driver.touch(mobile ? '#mobileSettings' : '#navSettings');
  if (!await cdp.evaluate("document.querySelector('.android-app-settings-link')?.checkVisibility()"))
    await driver.touch('[data-explorer-section="settings-general"]');
  assert.equal(await cdp.evaluate(`document.querySelectorAll('#generalRemoteDesktopQuickOpen,#generalVncQuickOpenNewWindow,#generalVncFullscreenToolbar').length`), 0,
    "Deferred remote desktop settings must not appear in the core preview");
  await cdp.evaluate("document.querySelector('.android-app-settings-link').click();true");
  await delay(150);
  assert.ok(!nodes().some(node => /^(Workspace is running on this device|工作区正在本机运行)$/.test(node.text)),
    "Synthetic clicks must not open native app settings");
  await driver.touch('.android-app-settings-link');
  await waitNode(node => /^(Workspace is running on this device|工作区正在本机运行)$/.test(node.text));
}

function screenshot(name) {
  fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb, ["-s", serial, "exec-out", "screencap", "-p"],
    {windowsHide:true, maxBuffer:12 * 1024 * 1024}));
}
async function showSettingsActions() {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (nodes().some(node => /^(保存开源许可证|Save open-source licenses)$/.test(node.text))) return;
    // Settings are intentionally scrollable on a short phone viewport.
    const size = device("shell", "wm", "size").match(/(?:Override|Physical) size: (\d+)x(\d+)/g).at(-1).match(/(\d+)x(\d+)/);
    device("shell", "input", "swipe", String(Math.round(+size[1] / 2)),
      String(Math.round(+size[2] * .8)), String(Math.round(+size[1] / 2)),
      String(Math.round(+size[2] * .3)), "350");
    await delay(300);
  }
  throw Error("Native settings actions are unreachable");
}

async function main() {
  let cdp;
  const originalFont = device("shell","settings","get","system","font_scale");
  const font = process.argv.find(argument => argument.startsWith("--font-scale="))?.split("=")[1];
  if (font) { assert.ok(["1.0","1.5","2.0"].includes(font)); device("shell","settings","put","system","font_scale",font); }
  fs.mkdirSync(directory, {recursive:true});
  try {
    device("shell", "cmd", "statusbar", "collapse");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    const workspace = nodes().find(node => /^(工作区|Workspace)$/.test(node.label)
      && Number(node.bounds.match(/\d+/g)[1]) < 200);
    if (workspace) tap(workspace);
    if (!process.argv.includes("--share-only")) {
    for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
      device("shell", "wm", "size", `${size.width}x${size.height}`);
      for (const language of ["en-US", "zh-CN"]) {
        device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
        device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
        await delay(1000);
        cdp = await openDevTools();
        const driver = createWebUiDriver(() => cdp, directory);
        if (await cdp.evaluate("!!document.querySelector('.language-onboarding')")) {
          await driver.touch(`.language-onboarding input[value="${language}"]`);
          await driver.touch('.language-onboarding button[type="submit"]');
          await driver.wait("!document.querySelector('.language-onboarding')");
        }
        // Set the test preference through the existing API before recreating the
        // activity; an unfinished toggle can otherwise race startup restoration.
        assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(language)}})}).then(r=>r.status)`), 200);
        for (const theme of ["light", "dark"]) {
          await cdp.evaluate("setTimeout(()=>location.reload(),50);true");
          cdp.close();
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          await delay(1000);
          cdp = await openDevTools();
          await cdp.evaluate(`if(document.documentElement.dataset.theme!==${JSON.stringify(theme)}) document.querySelector('.theme-toggle')?.click()`);
          // Lazy workspace views finish their locale rendering after the shell.
          await delay(2500);
          const state = await cdp.evaluate(`({lang:document.documentElement.lang,theme:document.documentElement.dataset.theme,
            width:innerWidth,scroll:document.documentElement.scrollWidth,height:document.documentElement.clientHeight,
            hit:document.elementFromPoint(innerWidth/2,innerHeight/3)?.tagName,text:document.body.innerText})`);
          assert.equal(state.lang, language);
          assert.equal(state.theme, theme);
          assert.ok(state.scroll <= state.width + 1, "Workspace must not overflow horizontally");
          assert.ok(state.height > 200 && state.hit !== "HTML", "Workspace must have a visible, interactive body");
          assert.ok(!/not defined|failed to fetch|runtime_missing/i.test(state.text));
          const header = await cdp.evaluate(`({
            brand:document.querySelector('.brand')?.checkVisibility(),
            global:document.querySelector('.app>.topbar')?.checkVisibility(),
            actions:[...document.querySelectorAll('.topbar>.icon-button,.workspace-quick-actions button,#sftpTaskCenterButton')].filter(e=>e.checkVisibility()).map(e=>{
              const r=e.getBoundingClientRect();return {x:r.x,right:r.right,bottom:r.bottom};}),
            remote:[...document.querySelectorAll('[data-primary="remote"]')].some(e=>e.checkVisibility())
          })`);
          assert.equal(header.brand, false, "Android must not render a duplicate brand header");
          assert.equal(header.global, true, "The shared workspace header must stay global");
          assert.equal(header.remote, false, "Deferred other connections must have no navigation entry");
          assert.ok(header.actions.every(r=>r.x>=0 && r.right<=state.width+1));
          assert.ok(!nodes().some(node => /^(X11 desktop|X11 桌面|Open XDMCP|打开 XDMCP)$/.test(node.label)),
            "Deferred phone display tools must not appear in the native toolbar");
          if (language === "en-US") assert.doesNotMatch(state.text, /[\u4e00-\u9fff]/, "English workspace must not retain Chinese labels");
          if (language === "zh-CN") assert.doesNotMatch(state.text, /Select an item on the left to begin/, "Restored welcome subtitle must use the saved language");
          screenshot(`${size.name}-${language}-${theme}-workspace`);
          if (process.argv.includes("--x11")) {
            const x11 = require("./x11-ui-driver.cjs");
            cdp.close(); cdp = null;
            await x11.openDisplay();
            if (process.argv.includes("--x11-fullscreen")) {
              tap(await waitNode(node => /^(Full screen|全屏)$/.test(node.text)));
              await waitNode(node => /^(Exit full screen|退出全屏)$/.test(node.text));
            }
            x11.assertActionsVisible();
            x11.capture(`${size.name}-${language}-${theme}`);
            if (process.argv.includes("--x11-keys")) {
              tap(await x11.revealAction(/^(Keys|按键)$/));
              await waitNode(node => /^(Close keys|关闭按键)$/.test(node.text));
              await x11.revealKey("Ctrl+C");
              x11.assertKeyLabels();
              x11.assertActionsVisible();
              x11.capture(`${size.name}-${language}-${theme}-keys`);
              tap(await waitNode(node => /^(Close keys|关闭按键)$/.test(node.text)));
              tap(await x11.revealAction(/^(Help|使用说明)$/));
              await waitNode(node => /^(Close help|关闭说明)$/.test(node.text));
              x11.assertActionsVisible();
              x11.capture(`${size.name}-${language}-${theme}-help`);
              tap(await waitNode(node => /^(Close help|关闭说明)$/.test(node.text)));
            }
            await x11.stopDisplay();
            cdp = await openDevTools();
          }
          if (process.argv.includes("--about")) {
            await driver.touch('[data-action="static-primary"][data-primary="settings"]');
            await driver.touch('[data-explorer-section="settings-about"]');
            await driver.wait("!![...document.querySelectorAll('.about-third-party-row')].find(e=>e.textContent.includes('FreeRDP / WinPR'))");
            const components = await cdp.evaluate("fetch('/api/about').then(r=>r.json()).then(r=>r.third_party_components)");
            assert.ok(components.some(item => item.name === "FreeRDP / WinPR" && item.version === "3.34.2"));
            assert.ok(components.some(item => item.name === "OpenSSL (RDP)" && item.version === "4.0.1"));
            await cdp.evaluate("[...document.querySelectorAll('.about-third-party-row')].find(e=>e.textContent.includes('FreeRDP / WinPR')).scrollIntoView({block:'center'});true");
            await driver.capture(`${size.name}-${language}-${theme}-about-rdp`);
            const rows = await cdp.evaluate(`([...document.querySelectorAll('.about-third-party-row')]
              .filter(e=>/FreeRDP|OpenSSL \\(RDP\\)/.test(e.textContent)).map(e=>{
                const r=e.getBoundingClientRect();return {text:e.textContent,x:r.x,right:r.right,width:innerWidth};
              }))`);
            assert.equal(rows.length, 2);
            assert.ok(rows.every(row => row.x >= 0 && row.right <= row.width + 1));
            if (language === "en-US") assert.ok(rows.every(row => !/[\u3400-\u9fff]/.test(row.text)));
          }
          if (size.name === "phone" || process.argv.includes("--shell-only")) {
            await openNativeSettings(driver, cdp);
            await waitNode(node => node.package === "com.zmide.terma" &&
              /^(Workspace is running on this device|工作区正在本机运行)$/.test(node.text));
            assert.ok(nodes().some(node => /^(Workspace settings|工作区设置)$/.test(node.text)),
              "Workspace preferences must be reachable from native settings");
            assert.ok(!nodes().some(node => /^(USB serial devices|USB 串口设备)$/.test(node.text)),
              "Deferred serial devices must have no native settings entry");
            screenshot(`${size.name}-${language}-${theme}-settings`);
            await showSettingsActions();
            const visible = nodes();
            const exit = visible.find(node => node.text === (language === "zh-CN" ? "退出并关闭连接" : "Exit and close connections"));
            assert.ok(exit);
            for (const node of visible.filter(item => item.clickable === "true" && item.enabled === "true")) {
              const bounds = node.bounds.match(/\d+/g).map(Number);
              assert.ok(bounds[0] >= 0 && bounds[2] <= size.width && bounds[3] <= size.height, "Native action is clipped");
            }
            screenshot(`${size.name}-${language}-${theme}-settings-actions`);
            device("shell", "input", "keyevent", "KEYCODE_BACK");
            await delay(250);
            await driver.touch('#sftpTaskCenterButton');
            await driver.wait("document.querySelector('#sftpTaskCenterDrawer')?.checkVisibility()");
            await driver.touch('[data-action="static-task-center-close"]');
            if (state.width <= 760) {
              const tabs = await cdp.evaluate(`[...document.querySelectorAll('.mobile-workspace-tab-main')]
                .filter(e=>e.checkVisibility()).map(e=>e.getBoundingClientRect().height)`);
              assert.ok(tabs.length && tabs.every(height=>height<=30.5), "Android tabs must stay compact");
            }
            screenshot(`${size.name}-${language}-${theme}-workspace-tabs`);
            if (process.argv.includes("--shell-only")) {
              await openNativeSettings(driver, cdp);
              tap(await waitNode(node => /^(Switch workspace theme|切换工作区主题)$/.test(node.text)));
              await driver.wait(`document.documentElement.dataset.theme===${JSON.stringify(theme === "dark" ? "light" : "dark")}`);
              await openNativeSettings(driver, cdp);
              tap(await waitNode(node => /^(Workspace language|工作区语言)$/.test(node.text)));
              await driver.wait(`document.documentElement.lang===${JSON.stringify(language === "zh-CN" ? "en-US" : "zh-CN")}`);
              await openNativeSettings(driver, cdp);
              tap(await waitNode(node => /^(Workspace settings|工作区设置)$/.test(node.text)));
              await driver.wait("!!document.querySelector('.terma-settings-root')");
              // Restore preferences for the next matrix cell through the same
              // settings API used by the existing UI checks.
              assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
                headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(language)}})})
                .then(r=>r.status)`), 200);
            }
          }
          console.log(`PASS ${size.name} ${language} ${theme} rendered and interactive`);
        }
        cdp.close();
        cdp = null;
      }
    }
    console.log("PASS Miuix settings and shared workspace: English/Chinese, light/dark, 320dp phone and 800dp tablet");
    }

    if (process.argv.includes("--x11-only") || process.argv.includes("--shell-only")) return;
    if (!nodes().some(node => /^(保存开源许可证|Save open-source licenses)$/.test(node.text))) {
      cdp ??= await openDevTools();
      await openNativeSettings(createWebUiDriver(() => cdp, directory), cdp);
      await showSettingsActions();
    }
    tap(await waitNode(node => /^(保存开源许可证|Save open-source licenses)$/.test(node.text)));
    const licenses = await saveDocument("Terma-licenses.txt", content => content.includes("Apache") && content.includes("Node.js") && content.length > 900000);
    assert.ok(licenses.includes("GPL"));
    for (const name of ["FreeRDP / WinPR 3.34.2", "OpenSSL-LICENSE.txt", "FreeRDP-LICENSE.txt", "FreeRDP-NOTICES.txt"])
      assert.ok(licenses.includes(name), "Native export must include " + name);
    device("shell", "cmd", "statusbar", "expand-notifications");
    // Android collapses the application's notification group, then the
    // individual notification. Expand both before looking for its action.
    for (let attempt = 0; attempt < 3; attempt++) {
      const visible = nodes();
      if (visible.some(node => /^(SHARE FILE|Share file|分享文件)$/.test(node.text))) break;
      const expand = visible.find(node => node["resource-id"] === "android:id/expand_button" && node["content-desc"] === "Expand");
      if (expand) tap(expand);
      await delay(300);
    }
    tap(await waitNode(node => /^(SHARE FILE|Share file|分享文件)$/.test(node.text)));
    await waitNode(node => /Terma-licenses\.txt/.test(node.text));
    screenshot("native-share");
    device("shell", "input", "keyevent", "KEYCODE_BACK");
    device("shell", "cmd", "statusbar", "collapse");
    console.log("PASS Native license export includes full notices and opens the system share sheet");
    await waitNode(node => /^(导出随包 X11 源码|Export bundled X11 source)$/.test(node.text));
    tap(await waitNode(node => /^(导出随包 X11 源码|Export bundled X11 source)$/.test(node.text)));
    const catalog = JSON.parse(fs.readFileSync(path.resolve(__dirname,
      "../app/build/generated/x11/assets/x11-licenses/delivery.json"), "utf8"));
    const sourceHash = catalog.files.find(file => file.path === "x11-source.zip").sha256;
    await saveDocument("Terma-X11-source.zip", value => value.startsWith(sourceHash + " "),
      file => device("shell", "sha256sum", file));
    screenshot("native-x11-source-export");
    console.log("PASS Native X11 corresponding-source SAF export matches the exact bundled archive digest");
  } finally {
    cdp?.close();
    device("shell", "cmd", "statusbar", "collapse");
    const forward = "tcp:" + (process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
    if (device("forward", "--list").includes(forward)) device("forward", "--remove", forward);
    device("shell", "wm", "size", "reset");
    if (font) {
      if (originalFont === "null") device("shell","settings","delete","system","font_scale");
      else device("shell","settings","put","system","font_scale",originalFont);
    }
    device("shell", "cmd", "uimode", "night", "no");
    device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", '""');
    device("shell", "rm", "-f", "/sdcard/Download/Terma-licenses.txt", "/sdcard/Download/Terma-X11-source.zip");
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
