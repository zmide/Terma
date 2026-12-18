"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";

// Uses real touch hit testing and the native IME; never clicks through overlays.
function createWebUiDriver(getClient, directory) {
  fs.mkdirSync(directory, {recursive:true});
  const cdp = {
    evaluate:(...args) => getClient().evaluate(...args),
    command:(...args) => getClient().command(...args)
  };
  const visible = selector => `!![...document.querySelectorAll(${JSON.stringify(selector)})]
    .find(e=>e.checkVisibility())`;
  const wait = async expression => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await cdp.evaluate(expression)) return;
      await delay(100);
    }
    throw new Error("Android UI did not settle: " + expression);
  };
  const capturePicker = name => {
    assert.match(device("shell", "dumpsys", "window"), /mCurrentFocus=.*com\.google\.android\.documentsui/);
    fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb,
      ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
  };
  const captureNative = async name => {
    await delay(400);
    assert.match(device("shell", "dumpsys", "window"), /mCurrentFocus=.*com\.zmide\.terma/);
    fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb,
      ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
  };
  const capture = async name => {
    await cdp.command("Page.captureScreenshot", {format:"png"});
    await captureNative(name);
  };
  const touch = async (selector, {scroll = true} = {}) => {
    await wait(visible(selector));
    if (scroll) await cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(e=>e.checkVisibility()).scrollIntoView({block:'center',behavior:'instant'});true`);
    await cdp.command("Page.captureScreenshot", {format:"png"});
    await delay(150);
    const locate = () => cdp.evaluate(`(()=>{
      const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.checkVisibility());
      if(!e)return null;
      const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      const hit=document.elementFromPoint(x,y);
      return {x,y,covered:!e.contains(hit),hit:hit?.tagName+'#'+hit?.id+'.'+hit?.className,viewport:[innerWidth,innerHeight]};
    })()`);
    let point = await locate();
    for (let attempt = 0; !point && attempt < 20; attempt++) {
      await delay(100);
      point = await locate();
    }
    assert.ok(point, "Android control disappeared while locating: " + selector);
    // Success notifications temporarily cover the top controls on a phone.
    // Wait for the production dismissal; never remove or click through them.
    for (let attempt = 0; (!point || point.covered) && attempt < 24; attempt++) {
      await delay(250);
      // The IME can finish resizing the WebView after the initial scroll.
      // Reveal the control in the new viewport, without dismissing overlays.
      if (scroll && point && (point.y < 0 || point.y >= point.viewport[1]))
        await cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})]
          .find(e=>e.checkVisibility()).scrollIntoView({block:'center',behavior:'instant'});true`);
      point = await locate();
    }
    assert.ok(point && !point.covered, "Covered Android control: " + selector + " " + JSON.stringify(point));
    await cdp.command("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[{x:point.x,y:point.y}]});
    await cdp.command("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
    await delay(300);
  };
  const hideKeyboard = async () => {
    const shown = () => /^\s*mInputShown=true\s*$/m.test(device("shell", "dumpsys", "input_method"));
    // mInputShown changes when showing is requested, before the IME animation
    // and WebView focus transition finish. Back during that transition may be
    // consumed without dismissing the keyboard on the wide emulator.
    await delay(2000);
    // Keep focus until Android handles Back: blurring first can asynchronously
    // dismiss the IME and let Back navigate the Activity instead. A selection
    // action menu may consume the first Back, so recheck before a second one.
    for (let dismissal = 0; dismissal < 2 && shown(); dismissal++) {
      assert.match(device("shell", "dumpsys", "window"), /mCurrentFocus=.*com\.zmide\.terma/);
      device("shell", "input", "keyevent", "KEYCODE_BACK");
      for (let attempt = 0; attempt < 20; attempt++) {
        await delay(100);
        if (!shown()) break;
      }
    }
    assert.equal(shown(), false, "The Android input method did not hide");
    assert.match(device("shell", "dumpsys", "window"), /mCurrentFocus=.*com\.zmide\.terma/,
      "Keyboard setup must not navigate the app into the background");
    await cdp.evaluate("document.activeElement?.blur();true");
    await delay(400);
  };
  return {visible, wait, capture, captureNative, capturePicker, touch, hideKeyboard};
}

// Recreate the real Activity for locale/size changes and reconnect its WebView.
// Callers retain ownership of preferences and fixture cleanup. A check that
// restarts the process returns its replacement client for the next case.
async function runWebUiMatrix(cdp, check) {
  const selected = (process.env.TERMA_ANDROID_UI_CASES || "").split(",").filter(Boolean);
  for (const name of selected) assert.match(name, /^(phone|tablet)-(en-US|zh-CN)-(light|dark)$/);
  for (const size of [{name:"phone", width:840, height:1600}, {name:"tablet", width:2100, height:1600}]) {
    if (selected.length && !selected.some(name => name.startsWith(size.name + "-"))) continue;
    cdp.close();
    device("shell", "wm", "size", `${size.width}x${size.height}`);
    await delay(700);
    cdp = await openDevTools();
    for (const language of ["en-US", "zh-CN"]) {
      if (selected.length && !selected.some(name => name.startsWith(`${size.name}-${language}-`))) continue;
      assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(language)}})})
        .then(r=>r.status)`), 200);
      cdp.close();
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
      await delay(700);
      cdp = await openDevTools();
      for (const theme of ["light", "dark"]) {
        const stage = `${size.name}-${language}-${theme}`;
        if (selected.length && !selected.includes(stage)) continue;
        try {
          await cdp.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)});true`);
          cdp.close();
          device("shell", "cmd", "uimode", "night", theme === "dark" ? "yes" : "no");
          await delay(700);
          device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
          cdp = await openDevTools();
          await cdp.command("Page.reload");
          await delay(2200);
          // Restoring saved tabs can finish after document.readyState. Read the
          // existing compiled owner, as in the graphical checks, before tapping.
          const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../frontend/dist/.vite/manifest.json"), "utf8"));
          const owner = Object.values(manifest).find(entry => /\/shared-ui-[^/]+\.js$/.test(entry.file) &&
            fs.readFileSync(path.join(__dirname, "../../frontend/dist", entry.file), "utf8").includes(" as sharedServices"));
          assert.ok(owner, "The compiled workspace services must be available");
          await createWebUiDriver(() => cdp, process.env.TERMA_ANDROID_CHECK_DIR || "F:/TermaAndroid").wait(`(async()=>{
            const {sharedServices}=await import(${JSON.stringify("/about-vue-assets/" + path.basename(owner.file))});
            return sharedServices.termaBootstrapRuntime?.getSnapshot().phase==='ready';
          })()`);
          const replacement = await check(cdp, {size, language, theme, stage});
          if (replacement !== undefined) cdp = replacement;
        }
        catch (error) { throw new Error(`${stage}: ${error.message}`, {cause:error}); }
      }
    }
  }
  return cdp;
}

module.exports = {createWebUiDriver, runWebUiMatrix};
