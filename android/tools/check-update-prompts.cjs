"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {openDevTools, device} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const {tap, waitNode, revealNode} = require("./check-native.cjs");
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid", "update-prompts");
assert.match(process.env.ANDROID_SERIAL || "emulator-5554", /^emulator-\d+$/);

async function main() {
  let cdp;
  try {
    cdp = await openDevTools();
    cdp = await runWebUiMatrix(cdp, async (client, {size, stage}) => {
      cdp = client;
      const driver = createWebUiDriver(() => cdp, directory);
      const mobile = size.name === "phone";
      await driver.hideKeyboard();
      await driver.touch(`#${mobile ? "mobile" : "nav"}Settings`);
      await driver.touch('[data-explorer-section="settings-general"]');
      await driver.touch('.android-app-settings-link');
      await waitNode(node => /^(App settings|应用设置|About and updates|关于与更新|Workspace is running on this device|工作区正在本机运行)$/.test(node.text));
      const updates = await revealNode(node => /^(About and updates|关于与更新)$/.test(node.text));
      await driver.captureNative(`${stage}-native-update-entry`);
      tap(updates);
      await driver.wait(driver.visible("#checkUpdateBtn"));
      await cdp.evaluate(`(()=>{
        const original=window.fetch.bind(window),version='1.9.99',name='Terma-'+version+'-android.apk';
        const download={state:'idle',platform:'android',arch:'x64',can_open:true,package_type:'apk',selected_asset_name:'previous-release.apk'};
        const update={current_version:'1.8.6',latest_version:version,update_available:true,
          checked_at:new Date().toISOString(),release_notes:[],download_status:download,assets:[]};
        window.__updateFeedback={downloads:0,ignored:0,installs:0,stage:'unavailable'};
        window.__enableApk=()=>{
          Object.assign(download,{package_type:'apk',selected_asset_name:name});
          update.assets=[{name}];
          window.__updateFeedback.stage='available';
        };
        window.addEventListener('terma:android-install-update',()=>window.__updateFeedback.installs++);
        window.fetch=async(input,options)=>{
          const route=typeof input==='string'?input:input.url;
          if(!route.includes('/api/updates/'))return original(input,options);
          let body=update;
          if(route.includes('/download/status'))body=download;
          else if(route.includes('/ignore')){window.__updateFeedback.ignored++;update.update_ignored=true;}
          else if(route.endsWith('/download')){
            window.__updateFeedback.downloads++;
            Object.assign(download,{state:'downloaded',version,asset_name:name,digest:'sha256:'+'a'.repeat(64),size:100});
            body=download;
          }
          return new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'application/json'}});
        };
        return true;
      })()`);
      // Reuse the real About page and its real API/controller/download pipeline.
      await driver.touch("#checkUpdateBtn");
      await driver.wait(`!document.querySelector('#checkUpdateBtn').disabled &&
        /No update available for this platform|当前平台暂无可用更新/.test(document.querySelector('.update-card').innerText)`);
      assert.equal(await cdp.evaluate("!!document.querySelector('.settings-choice-modal,#downloadUpdateBtn,#updateIgnoreCurrentVersion,.update-progress')"), false);
      assert.equal(await cdp.evaluate("window.__updateFeedback.downloads"), 0);
      await driver.capture(`${stage}-no-android-package`);
      await cdp.evaluate("window.__enableApk();true");
      await driver.touch("#checkUpdateBtn");
      await driver.wait("!!document.querySelector('.settings-choice-modal')");
      assert.match(await cdp.evaluate("document.querySelector('.settings-choice-modal').innerText"), /1\.9\.99/);
      await driver.capture(`${stage}-available`);
      await driver.touch('.settings-choice-modal [data-choice="1"]');
      await driver.wait("!document.querySelector('.settings-choice-modal')");
      assert.equal(await cdp.evaluate("window.__updateFeedback.downloads"), 0, "Later must not download");
      await driver.touch("#checkUpdateBtn");
      await driver.wait("!!document.querySelector('.settings-choice-modal')");
      await driver.touch('.settings-choice-modal [data-choice="0"]');
      await driver.wait("!!document.querySelector('.settings-choice-modal') && window.__updateFeedback.downloads===1");
      const ready = await cdp.evaluate("document.querySelector('.settings-choice-modal').innerText");
      assert.match(ready, /install|安装/i);
      assert.equal(await cdp.evaluate("window.__updateFeedback.installs"), 0, "Verified download must wait for install confirmation");
      await driver.capture(`${stage}-verified-install-confirmation`);
      await driver.touch('.settings-choice-modal [data-choice="1"]');
      await driver.touch("#checkUpdateBtn");
      await driver.wait("!!document.querySelector('.settings-choice-modal')");
      await driver.touch('.settings-choice-modal [data-choice="2"]');
      await driver.wait("window.__updateFeedback.ignored===1");
      assert.equal(await cdp.evaluate("window.__updateFeedback.installs"), 0);
      console.log("PASS", stage, "About/update-now, deferred reminder, verified download confirmation, skip without installation");
    });
  } finally {
    if (cdp) {
      await cdp.command("Page.reload").catch(() => {});
      cdp.close();
    }
    device("shell","wm","size","reset");
    device("shell","cmd","uimode","night","no");
    device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales","zh-CN");
    device("shell","rm","-f","/sdcard/terma-native-ui.xml");
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
