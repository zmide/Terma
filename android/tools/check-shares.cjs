"use strict";

// Dedicated emulator with the debug and test APKs installed. The test provider
// runs under another UID, so the copy uses real Android read grants.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {execFileSync} = require("node:child_process");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const directory = process.env.TERMA_ANDROID_CHECK_DIR
  ? require("node:path").join(process.env.TERMA_ANDROID_CHECK_DIR, "share-check") : "F:/TermaAndroid/share-check";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const names = ["Terma-share-fixture.txt", "Terma-share-中文.txt", "Terma-share-slow.bin", "Terma-share-url.txt", "Terma-share-open.txt"];
const find = pattern => waitNode(node => node.package === "com.zmide.terma" && pattern.test(node.text));
const closeShare = async () => tap(await find(/^(Close|关闭)$/));
const share = mode => device("shell", "am", "start", "-n",
  "com.zmide.terma.test/com.zmide.terma.ShareFixtureActivity", "--es", "mode", mode);
function actionState(visible, text) {
  const label = visible.find(node=>text.test(node.text));
  if (!label) return null;
  const [left,top,right,bottom] = label.bounds.match(/\d+/g).map(Number);
  return visible.find(node=>{
    const bounds = node.bounds.match(/\d+/g).map(Number);
    return node.clickable==="true"&&bounds[0]<=left&&bounds[1]<=top&&bounds[2]>=right&&bounds[3]>=bottom;
  });
}
async function copyFiles(count) {
  const text = new RegExp(`^(Copy \\(${count}\\)|复制 \\(${count}\\))$`);
  for (let attempt=0; attempt<35; attempt++) {
    const action = actionState(nodes(), text);
    if (action?.enabled==="true") { tap(action); return; }
    await delay(300);
  }
  throw new Error("Copy action did not become ready");
}
function screenshot(name) {
  fs.writeFileSync(`${directory}/${name}.png`, execFileSync(adb,
    ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
}

async function main() {
  assert.match(serial, /^emulator-\d+$/, "Use a disposable emulator");
  fs.mkdirSync(directory, {recursive:true});
  let cdp, workspace, originalStorage, originalLanguage, owned = false;
  const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}
    ${body === undefined ? "" : ",body:"+JSON.stringify(JSON.stringify(body))}
  }).then(async r=>({status:r.status,data:await r.json()}))`);
  const list = async () => (await api("/api/server-files?path="+encodeURIComponent(workspace))).data.entries;
  const content = async name => (await api("/api/server-files/text?path="+encodeURIComponent(workspace+"/"+name))).data.content;
  async function cleanCopies() {
    const paths = (await list()).filter(row=>names.includes(row.name)).map(row=>row.path);
    if (paths.length) assert.equal((await api("/api/server-files/delete", "POST", {paths})).status, 200);
  }
  async function openWorkspace(expectedNames) {
    tap(await find(/^(Workspace files|查看工作目录)$/));
    await waitNode(node=>node.class==="android.webkit.WebView");
    cdp?.close(); cdp = await openDevTools();
    let visible = false;
    for (let attempt=0; attempt<80&&!visible; attempt++) {
      visible = await cdp.evaluate(`${JSON.stringify(expectedNames)}.every(name=>
        [...document.querySelectorAll('.local-files-file-name')].some(e=>e.checkVisibility()&&e.textContent===name))`);
      if (!visible) await delay(250);
    }
    assert.ok(visible, "Workspace opens with the copied files");
  }
  try {
    device("shell", "input", "keyevent", "KEYCODE_WAKEUP");
    device("shell", "wm", "dismiss-keyguard");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    originalStorage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    originalLanguage = (await api("/api/runtime-settings")).data.language;
    workspace = (await api("/api/server-files")).data.entries.find(row=>row.root_kind==="workspace").path;
    assert.ok(!(await list()).some(row=>names.includes(row.name)), "Never replace an existing file");
    owned = true;
    for (const mode of ["no-grant", "invalid", "many"]) {
      share(mode);
      await find(/^(Cannot read these shared files|无法读取分享文件)/);
      assert.equal(actionState(nodes(), /^(Copy \(|复制 \()/)?.enabled, "false",
        "The containing copy action must be disabled");
      await closeShare();
    }
    assert.equal((await list()).some(row=>names.includes(row.name)), false);
    console.log("PASS Cross-app share rejects missing grants, links and oversized batches without writing");

    share("text");
    await find(/^Terma-share-url\.txt$/);
    await find(/^The shared content will be saved|^确认后才会将分享内容/);
    assert.equal(nodes().some(node=>node.class==="android.webkit.WebView"), false);
    assert.equal((await list()).some(row=>row.name===names[3]), false, "Text share must wait for confirmation");
    screenshot("text-confirmation");
    await copyFiles(1);
    await find(/^(Copied · 1\/1|复制完成 · 1\/1)$/);
    await openWorkspace([names[3]]);
    assert.equal(await content(names[3]), "https://example.invalid/path?token=keep-as-text\nliteral <&>");
    screenshot("text-copy");
    await cleanCopies();
    console.log("PASS Shared URLs remain literal text and are copied only after confirmation");

    share("multiple");
    await find(/^Terma-share-fixture\.txt$/);
    await find(/^Terma-share-中文\.txt$/);
    assert.equal(nodes().some(node=>node.class==="android.webkit.WebView"), false);
    assert.equal((await list()).some(row=>names.includes(row.name)), false, "Sharing alone must not copy");
    await copyFiles(2);
    await find(/^(Copied · 2\/2|复制完成 · 2\/2)$/);
    screenshot("copied");
    await openWorkspace(names.slice(0,2));
    for (const name of names.slice(0,2)) assert.equal(await content(name), "Shared file 中文\n");
    assert.equal(device("shell", "run-as", "com.zmide.terma.test", "cat", "cache/share-one.txt"), "Shared file 中文");
    console.log("PASS Cross-UID multi-file share confirms before copying; UTF-8 content and originals survive");

    share("single");
    await copyFiles(1);
    await find(/^(Copy not confirmed|未能确认复制结果)/);
    assert.equal(await content(names[0]), "Shared file 中文\n");
    screenshot("conflict");
    await closeShare();
    await cleanCopies();
    console.log("PASS Existing workspace name is rejected without replacement");

    share("open-wait");
    await copyFiles(1);
    let opened = false;
    for (let attempt=0; attempt<30&&!opened; attempt++) {
      opened = device("shell", "run-as", "com.zmide.terma.test", "ls", "cache").split(/\r?\n/)
        .includes("share-open-started");
      if (!opened) await delay(100);
    }
    assert.ok(opened, "Provider must enter its cancellable open before stopping");
    tap(await find(/^(Stop|停止)$/));
    await find(/^(Stopped\.|已停止，)/);
    assert.ok(device("shell", "run-as", "com.zmide.terma.test", "ls", "cache").split(/\r?\n/)
      .includes("share-open-cancelled"), "Android provider must receive the cancellation signal");
    assert.equal((await list()).some(row=>row.name===names[4]), false);
    screenshot("open-stopped");
    await closeShare();
    console.log("PASS Cross-UID document open receives cancellation before any workspace write");

    share("slow");
    await copyFiles(1);
    await find(/^(Copying · 0\/1|正在复制 · 0\/1)$/);
    share("single");
    await find(/^Terma-share-slow\.bin$/);
    assert.equal(nodes().some(node=>node.text==="Terma-share-fixture.txt"), false, "New share must not replace an active task");
    tap(await find(/^(Stop|停止)$/));
    await find(/^(Stopped\.|已停止，)/);
    screenshot("stopped");
    await closeShare(); await delay(500);
    assert.equal((await list()).some(row=>names.includes(row.name)), false, "Stopped upload must not commit partial data");
    console.log("PASS Immediate progress, concurrent-share rejection and stop remove partial copies");

    share("slow");
    await copyFiles(1);
    await find(/^(Copying · 0\/1|正在复制 · 0\/1)$/);
    share("revoke");
    await find(/^(Copy not confirmed|未能确认复制结果)/);
    await closeShare(); await delay(500);
    assert.equal((await list()).some(row=>names.includes(row.name)), false, "Revoked grant must not commit partial data");
    console.log("PASS Provider revokes its read grant during copying; no partial file is committed");

    // No WebView exists when this share arrives. Opening the completed copy must
    // wait for the first authenticated workspace and its existing event listener.
    cdp.close(); cdp = null;
    device("shell", "am", "force-stop", "com.zmide.terma");
    share("single");
    await copyFiles(1);
    await find(/^(Copied · 1\/1|复制完成 · 1\/1)$/);
    assert.equal(nodes().some(node=>node.class==="android.webkit.WebView"), false,
      "Cold native sharing must complete before creating the workspace browser");
    device("shell", "cmd", "uimode", "night", "yes");
    await find(/^(Copied · 1\/1|复制完成 · 1\/1)$/);
    await openWorkspace([names[0]]);
    assert.equal(await content(names[0]), "Shared file 中文\n");
    screenshot("cold-workspace");
    await cleanCopies();
    console.log("PASS Cold share starts its own service and opens the copied file workspace");

    if (process.env.TERMA_SHARE_UI === "1") {
      for (const size of [{name:"phone",width:840,height:1600}, {name:"tablet",width:2100,height:1600}]) {
        cdp?.close(); cdp = null;
        device("shell", "wm", "size", `${size.width}x${size.height}`);
        await delay(700);
        for (const language of ["en-US", "zh-CN"]) {
          device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", language);
          await delay(700);
          for (const theme of ["light", "dark"]) {
            device("shell", "cmd", "uimode", "night", theme==="dark"?"yes":"no");
            await delay(700);
            share("text");
            await find(language==="en-US"?/^Copy shared files into Terma$/:/^将分享文件复制到 Terma$/);
            await find(language==="en-US"?/^The shared content will be saved/:/^确认后才会将分享内容/);
            await find(/^(Copy \(1\)|复制 \(1\))$/);
            const controls = nodes().filter(node=>node.package==="com.zmide.terma" && node.clickable==="true");
            assert.ok(controls.length>=3);
            for (const control of controls) {
              const [left,top,right,bottom] = control.bounds.match(/\d+/g).map(Number);
              assert.ok(left>=0&&right<=size.width&&top>=0&&bottom<=size.height, control.text+" is clipped");
            }
            screenshot(`${size.name}-${language}-${theme}`);
            // Change configuration with the share screen open: preserve the intent,
            // file list and unconfirmed state through Activity recreation.
            if (size.name==="phone"&&language==="en-US"&&theme==="light") {
              device("shell", "cmd", "uimode", "night", "yes");
              await find(/^Terma-share-url\.txt$/);
              await find(/^Copy \(1\)$/);
            }
            await closeShare();
            console.log(`PASS Share confirmation UI ${size.name} ${language} ${theme}`);
          }
        }
      }
    }
  } catch (error) {
    screenshot("failure");
    fs.writeFileSync(directory+"/failure-nodes.json", JSON.stringify(nodes(), null, 2));
    throw error;
  } finally {
    device("shell", "input", "keyevent", "KEYCODE_BACK");
    device("shell", "wm", "size", "reset");
    device("shell", "cmd", "uimode", "night", "no");
    device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
    await delay(700);
    // A locale/theme recreation can leave a destroyed target briefly advertised.
    // Start a fresh process before restoring preferences through DevTools.
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    try {
      cdp?.close(); cdp = await openDevTools();
      if (owned) await cleanCopies();
      if (originalLanguage) await api("/api/runtime-settings", "PUT", {language:originalLanguage});
      if (originalStorage) {
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(originalStorage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        await cdp.command("Page.reload");
      }
      console.log("PASS Shared test files and workspace preferences cleaned");
    } finally {
      cdp?.close();
      device("shell", "run-as", "com.zmide.terma.test", "rm", "-f", "cache/share-one.txt", "cache/share-two.txt",
        "cache/share-open-started", "cache/share-open-cancelled");
      device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
      if (device("forward", "--list").includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    }
  }
}

main().catch(error=>{console.error(error); process.exitCode=1;});
