"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {openDevTools, device} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR || "", "usb-serial");
assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use a task-owned output directory");
async function main() {
  let cdp, baseline, preferences, theme, profileId;
  const size = device("shell", "wm", "size");
  const night = device("shell", "cmd", "uimode", "night");
  const sdk = Number(device("shell", "getprop", "ro.build.version.sdk"));
  const locales = sdk >= 33 ? device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0") : "";
  const api = (url, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(url)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'},
    ${body === undefined ? "" : "body:" + JSON.stringify(JSON.stringify(body))}
  }).then(async r=>({status:r.status,data:await r.json()}))`);
  try {
    cdp = await openDevTools();
    baseline = await api("/api/remote-profiles");
    preferences = await api("/api/runtime-settings");
    theme = await cdp.evaluate("localStorage.getItem('theme')");
    const driver = createWebUiDriver(() => cdp, directory);
    if (await cdp.evaluate("!!document.querySelector('.language-onboarding')"))
      await driver.touch(".language-onboarding button[type=submit]");
    const listed = await api("/api/serial/ports", "POST", {});
    assert.equal(listed.status, 200, JSON.stringify(listed));
    assert.equal(listed.data.available, true, "The installed APK must load its private serial binding");
    assert.deepEqual(listed.data.ports, [], "Dedicated emulators must not be treated as physical USB fixtures");
    assert.equal((await api("/api/serial/ports")).status, 403, "GET without an explicit Origin cannot access hardware");
    const created = await api("/api/remote-profiles", "POST", {protocol:"serial", name:"USB fixture " + randomUUID(),
      group_name:"USB fixture", host:"", port:0, options:{path:`usb:${randomUUID()}:0`,baud_rate:115200,
        data_bits:8,stop_bits:1,parity:"none",encoding:"utf8"}});
    assert.equal(created.status, 201, JSON.stringify(created)); profileId = created.data.id;
    const tested = await api(`/api/remote-profiles/${profileId}/test`, "POST", {});
    assert.ok(tested.status >= 400 && tested.status < 500, JSON.stringify(tested));
    assert.equal(tested.data.error_code, "serial_port_test_failed");
    const removed = await api(`/api/remote-profiles/${profileId}`, "DELETE");
    assert.equal(removed.status, 200); profileId = undefined;
    const check = async (client, {stage, language}) => {
      cdp = client;
      await driver.touch('[data-action="static-primary"][data-primary="remote"]');
      await driver.touch('[data-action="workspace-remote-add"]');
      await driver.touch('#actionMenu [data-terminal-display-action="action-5"]');
      await driver.wait("document.querySelector('#remote_serial_path')?.tagName==='SELECT'");
      await driver.wait("document.querySelector('#remoteProfileForm')?.getAttribute('aria-busy')==='false'");
      assert.equal(await cdp.evaluate("document.querySelector('#remote_serial_path').options.length"), 1);
      assert.equal(await cdp.evaluate("[...document.querySelector('#remote_stop_bits').options].some(o=>o.value==='1.5')"), false);
      assert.equal(await cdp.evaluate("getComputedStyle(document.querySelector('#remoteProfileForm fieldset')).borderInlineStartWidth"), "0px",
        "Protocol options must not retain the browser's double groove border");
      const text = await cdp.evaluate("document.querySelector('#remoteProfileForm').innerText");
      assert.match(text, language === "en-US" ? /Authorize the device.*USB devices/ : /应用设置 → USB 设备/);
      if (language === "en-US") assert.doesNotMatch(text, /[\u3400-\u9fff]/);
      await driver.touch(".serial-device-controls button");
      await driver.wait("!document.querySelector('.serial-device-controls button')?.disabled");
      assert.equal(await cdp.evaluate("document.querySelectorAll('.toast.info:not(.is-leaving)').length"), 1,
        "Only the explicit empty scan should notify");
      await driver.wait("!document.querySelector('.toast.info:not(.is-leaving)')");
      await driver.capture(stage + "-form");
      const layout = await cdp.evaluate(`({width:innerWidth,scroll:document.documentElement.scrollWidth,
        bounds:[...document.querySelectorAll('#remoteProfileForm input,#remoteProfileForm select,.serial-device-controls button')]
          .filter(e=>e.checkVisibility()).map(e=>{const r=e.getBoundingClientRect();return {x:r.x,right:r.right,width:r.width}})})`);
      assert.ok(layout.scroll <= layout.width + 1, JSON.stringify(layout));
      assert.ok(layout.bounds.every(r=>r.x>=0 && r.right<=layout.width+1 && r.width>0), JSON.stringify(layout));
      await driver.touch('#remote_baud_rate');
      assert.equal(await cdp.evaluate("document.activeElement?.id"), "remote_baud_rate");
      await driver.hideKeyboard();
      await driver.capture(stage + "-controls");
      console.log("PASS " + stage + ": native binding, scan, Android port selection, options, focus and flat form");
    };
    if (sdk >= 33 && !process.argv.includes("--single")) cdp = await runWebUiMatrix(cdp, check);
    else await check(cdp, {stage:"api" + sdk, language:await cdp.evaluate("document.documentElement.lang")});
    assert.deepEqual((await api("/api/remote-profiles")).data, baseline.data, "No fixture profiles may remain");
  } finally {
    if (cdp) {
      try {
        if (profileId) assert.equal((await api(`/api/remote-profiles/${profileId}`, "DELETE")).status, 200);
        if (preferences) assert.equal((await api("/api/runtime-settings", "PUT", {
          language:preferences.data.language, language_onboarding_version:preferences.data.saved?.language_onboarding_version || 0})).status, 200);
        if (theme === null) await cdp.evaluate("localStorage.removeItem('theme');true");
        else if (theme !== undefined) await cdp.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)});true`);
      } finally {cdp.close();}
    }
    const previous = size.match(/Override size: (\d+x\d+)/)?.[1];
    device("shell", "wm", "size", previous || "reset");
    device("shell", "cmd", "uimode", "night", /yes/.test(night) ? "yes" : "no");
    if (sdk >= 33) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
      "--locales", locales.match(/\[([^\]]*)\]/)?.[1] || "");
    const forwards = device("forward", "--list");
    if (forwards.includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
  }
}
if (require.main === module) main().catch(error => {console.error(error); process.exitCode = 1;});
