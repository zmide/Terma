"use strict";

// Disposable emulator only: change its real default network, restore its Wi-Fi
// and preferences, and verify the installed APK receives the native event.
const assert = require("node:assert/strict");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const debugPort = Number(process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
const signal = "terma:android-network-available";
const directory = process.env.TERMA_ANDROID_CHECK_DIR
  ? require("node:path").join(process.env.TERMA_ANDROID_CHECK_DIR, `network-device-check-${serial}`)
  : `F:/TermaAndroid/network-device-check-${serial}`;

async function main() {
  assert.match(serial, /^emulator-\d+$/);
  assert.equal(device("shell", "settings", "get", "global", "wifi_on"), "1",
    "This test requires initially enabled Wi-Fi and leaves it enabled");
  const api = Number(device("shell", "getprop", "ro.build.version.sdk"));
  let cdp = await openDevTools();
  const originalSize = device("shell", "wm", "size");
  const originalNight = device("shell", "cmd", "uimode", "night");
  const originalLocales = api >= 33
    ? device("shell", "cmd", "locale", "get-app-locales", "com.zmide.terma", "--user", "0") : "";
  const preferences = await cdp.evaluate(`(async()=>({
    language:(await fetch('/api/runtime-settings').then(r=>r.json())).language,
    onboarding:(await fetch('/api/runtime-settings').then(r=>r.json())).saved?.language_onboarding_version || 0,
    theme:localStorage.getItem('theme')
  }))()`);
  const driver = createWebUiDriver(() => cdp, directory);
  const {capture} = driver;
  async function check(client, {stage}) {
    cdp = client;
    const onboardingComplete = await cdp.evaluate(`fetch('/api/runtime-settings').then(r=>r.json())
      .then(settings=>Number(settings.saved?.language_onboarding_version || 0)>0)`);
    if (!onboardingComplete) {
      await driver.wait(driver.visible('.language-onboarding button[type=submit]'));
      await driver.touch('.language-onboarding button[type=submit]');
      await driver.wait(`!document.querySelector('.language-onboarding')`);
      assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings').then(r=>r.json())
        .then(settings=>Number(settings.saved?.language_onboarding_version || 0)>0)`), true,
      "Submit the real language onboarding before workspace verification");
    }
    assert.equal(await cdp.evaluate("document.documentElement.dataset.termaDistribution"), "android");
    await cdp.evaluate(`window.__termaNetworkCheck={count:0};
      window.__termaNetworkCheck.listener=()=>window.__termaNetworkCheck.count++;
      window.addEventListener(${JSON.stringify(signal)},window.__termaNetworkCheck.listener);true`);
    let services;
    try {
      if (process.argv.includes("--services"))
        services = await require("./network-service-check.cjs").openNetworkServices(cdp);
      device("shell", "svc", "wifi", "disable");
      await delay(3500);
      await cdp.evaluate("window.__termaNetworkCheck.count=0;true");
      device("shell", "svc", "wifi", "enable");
      let count = 0;
      for (let attempt = 0; attempt < 100 && !count; attempt++) {
        await delay(250);
        count = await cdp.evaluate("window.__termaNetworkCheck.count");
      }
      const networkObservedAt = Date.now();
      assert.ok(count > 0, "Native default-network callback did not reach the authenticated workspace");
      assert.ok(count <= 3, "Network callback must be debounced");
      assert.equal(await cdp.evaluate("fetch('/api/security').then(r=>r.status)"), 200);
      assert.equal(await cdp.evaluate("document.documentElement.scrollWidth>innerWidth+1"), false);
      if (services) await services.verify(networkObservedAt);
      assert.equal(await cdp.evaluate(`!!document.querySelector('.language-onboarding')`), false,
        "Language onboarding must not cover workspace evidence");
      await capture(stage + "-recovered");
      console.log(`PASS API ${api} Wi-Fi recovery event and authenticated workspace ${stage}`);
    } finally {
      device("shell", "svc", "wifi", "enable");
      try {
        if (services) await services.close();
      } finally {
        await cdp.evaluate(`window.removeEventListener(${JSON.stringify(signal)},window.__termaNetworkCheck.listener);
          delete window.__termaNetworkCheck;true`);
      }
    }
  }
  try {
    if (process.argv.includes("--ui")) {
      assert.ok(api >= 33, "The locale matrix requires Android 13+");
      cdp = await runWebUiMatrix(cdp, check);
    } else await check(cdp, {stage:`api-${api}`});
  } finally {
    device("shell", "svc", "wifi", "enable");
    if (cdp) {
      await cdp.command("Network.emulateNetworkConditions", {
        offline:false, latency:0, downloadThroughput:-1, uploadThroughput:-1
      }).catch(() => {});
      await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({language:${JSON.stringify(preferences.language)},language_onboarding_version:${preferences.onboarding}})}).then(r=>r.status)`);
      await cdp.evaluate(preferences.theme === null ? "localStorage.removeItem('theme');true"
        : `localStorage.setItem('theme',${JSON.stringify(preferences.theme)});true`);
      cdp.close();
    }
    const override = /Override size: (\d+x\d+)/.exec(originalSize)?.[1];
    device("shell", "wm", "size", override || "reset");
    device("shell", "cmd", "uimode", "night", /Night mode: (yes|no|auto)/.exec(originalNight)?.[1] || "no");
    if (api >= 33) device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
      "--locales", /\[([^\]]*)\]/.exec(originalLocales)?.[1] || "");
    if (device("forward", "--list").includes(`tcp:${debugPort}`)) device("forward", "--remove", `tcp:${debugPort}`);
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  // openDevTools can fail before main's try on an unsupported WebView. Its
  // forwarding map still belongs to this invocation and must be released.
  if (device("forward", "--list").includes(`${serial} tcp:${debugPort} `)) {
    device("forward", "--remove", `tcp:${debugPort}`);
  }
});
