"use strict";

// Run on a disposable emulator with the installed debug APK. SAF is exercised
// through the real Android document picker, rather than mocked activity results.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const id = randomUUID().slice(0, 8);
const blobName = `terma-check-${id}.txt`;
const httpName = `terma-http-${id}.json`;
const silentName = `terma-silent-${id}.txt`;
const payload = "Android native document 中文\n";
const dumpPath = "/sdcard/terma-native-ui.xml";

function nodes() {
  let result;
  try {
    result = device("shell", "uiautomator", "dump", "--compressed", dumpPath);
  } catch (error) {
    // API 34's UiAutomation process can die while shutting down its Binder
    // connection after writing a valid dump. Other adb failures stay fatal.
    if (error.status !== 137) throw error;
    if (String(error.stdout).includes("UI hierchary dumped")) result = String(error.stdout);
    // Its NAF traversal can also dereference a disappearing accessibility
    // child. Retry one fresh dump, never read the preceding hierarchy.
    else if (!String(error.stdout).trim() && !String(error.stderr).trim())
      result = device("shell", "uiautomator", "dump", "--compressed", dumpPath);
    else throw error;
  }
  if (!result.includes("UI hierchary dumped")) return [];
  return [...device("shell", "cat", dumpPath).matchAll(/<node\b([^>]+)>/g)].map(match => {
    const node = Object.fromEntries([...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(item => [item[1], item[2]]));
    return {...node, label:node.text || node["content-desc"] || ""};
  });
}

function tap(node, long = false) {
  assert.ok(node, "Android control not found");
  const bounds = /^\[(\d+),(\d+)]\[(\d+),(\d+)]$/.exec(node.bounds);
  assert.ok(bounds);
  const x = String(Math.round((+bounds[1] + +bounds[3]) / 2));
  const y = String(Math.round((+bounds[2] + +bounds[4]) / 2));
  device("shell", "input", ...(long ? ["swipe", x, y, x, y, "900"] : ["tap", x, y]));
}

async function waitNode(predicate, maxAttempts = 8) {
  for (let count = 0; count < maxAttempts; count++) {
    const found = nodes().find(predicate);
    if (found) return found;
    await delay(300);
  }
  throw new Error("Expected Android control did not appear");
}

async function revealNode(predicate, down = true) {
  const bounds = node => node.bounds.match(/\d+/g).map(Number);
  for (let attempt = 0; attempt < 10; attempt++) {
    const visible = nodes();
    const list = visible.find(node => node.package === "com.zmide.terma" && node.scrollable === "true");
    const candidate = visible.find(predicate);
    if (candidate) {
      const [, top, , bottom] = bounds(candidate);
      if (!list || top >= bounds(list)[1] && bottom <= bounds(list)[3]) return candidate;
    }
    assert.ok(list, "Native list cannot reveal the requested item");
    const [left, top, right, bottom] = bounds(list);
    const x = String(Math.round((left + right) / 2));
    device("shell", "input", "swipe", x, String(down ? bottom - 24 : top + 24),
      x, String(down ? top + 24 : bottom - 24), "350");
    await delay(200);
  }
  throw new Error("Native list item is unreachable");
}

async function saveDocument(expectedName, verifyContent, readContent) {
  await waitNode(node => node["resource-id"] === "android:id/button1" && node.enabled === "true");
  let visible = nodes();
  assert.equal(visible.find(node => node.class === "android.widget.EditText")?.text, expectedName);
  if (!visible.some(node => node.text === "Downloads")) {
    tap(visible.find(node => /^(Show roots|显示根目录)$/.test(node["content-desc"])));
    tap(await waitNode(node => /^(Downloads|下载)$/.test(node.text)));
    await waitNode(node => node["resource-id"] === "android:id/button1");
    visible = nodes();
  }
  assert.ok(visible.some(node => node.text === "Downloads"), "Use the emulator's Downloads folder");
  tap(visible.find(node => node["resource-id"] === "android:id/button1"));
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const file = `/sdcard/Download/${expectedName}`;
      const content = readContent ? readContent(file) : device("shell", "cat", file);
      if (verifyContent(content)) return content;
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    await delay(150);
  }
  throw new Error(`Native document save did not finish: ${expectedName}`);
}

async function assertNoStagedExport() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const cache = device("shell", "run-as", "com.zmide.terma", "ls", "cache");
    if (!cache.includes("terma-export-")) return;
    await delay(100);
  }
  assert.fail("Native export left a staged file");
}

async function main() {
  let cdp;
  const files = [blobName, httpName, silentName];
  const airplane = device("shell", "settings", "get", "global", "airplane_mode_on");
  try {
    device("shell", "input", "keyevent", "KEYCODE_WAKEUP");
    device("shell", "wm", "dismiss-keyguard");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    if (nodes().some(node => node.package === "com.google.android.documentsui")) {
      device("shell", "input", "keyevent", "KEYCODE_BACK");
      await delay(300);
    }
    cdp = await openDevTools();
    const origin = await cdp.evaluate("location.origin");
    const download = (href, name) => cdp.evaluate(`(() => {
      const a=document.createElement('a'); a.href=${href};a.download=${JSON.stringify(name)};
      document.body.append(a);a.click();a.remove();
    })()`, true);
    if (!process.argv.includes("--denied-only")) {
    await download(`URL.createObjectURL(new Blob([${JSON.stringify(payload)}],{type:'text/plain'}))`, blobName);
    await saveDocument(blobName, content => content === payload.trim());
    await assertNoStagedExport();
    console.log("PASS Native blob export preserves filename/content and removes staged data");

    await download(`location.origin+'/api/about'`, httpName);
    const about = JSON.parse(await saveDocument(httpName, content => content.endsWith("}")));
    assert.ok(JSON.stringify(about).includes("Terma"));
    console.log("PASS Authenticated HTTP download through Android SAF");

    const cancelName = `terma-cancel-${id}.txt`;
    await download(`URL.createObjectURL(new Blob(['cancel'],{type:'text/plain'}))`, cancelName);
    await waitNode(node => node["resource-id"] === "android:id/button1");
    device("shell", "input", "keyevent", "KEYCODE_BACK");
    await delay(500);
    await assertNoStagedExport();
    console.log("PASS Cancelled export removes its temporary file");

    await cdp.evaluate(`(() => {
      const input=document.createElement('input');input.type='file';input.multiple=true;
      input.id='android-native-file-check';document.body.append(input);input.click();
    })()`, true);
    const first = await waitNode(node => node.text === blobName);
    tap(first, true);
    tap(await waitNode(node => node.text === httpName));
    tap(await waitNode(node => node["resource-id"].endsWith(":id/action_menu_select") || /^(OPEN|SELECT|打开|选择)$/.test(node.text)));
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await cdp.evaluate("document.querySelector('#android-native-file-check').files.length === 2")) break;
      await delay(150);
    }
    const selected = await cdp.evaluate(`Promise.all([...document.querySelector('#android-native-file-check').files].map(async file=>({name:file.name,text:await file.text()})))`);
    assert.equal(selected.length, 2);
    assert.equal(selected.find(file => file.name === blobName)?.text, payload);
    assert.ok(JSON.parse(selected.find(file => file.name === httpName).text));
    await cdp.evaluate("document.querySelector('#android-native-file-check').remove()");
    console.log("PASS Native multi-file picker returns readable content URIs");

    await cdp.evaluate(`(() => {
      const input=document.createElement('input');input.id='android-native-clipboard-check';
      input.style.cssText='position:fixed;top:0;left:0;width:100%;height:80px;z-index:2147483647;background:white;color:black';
      document.body.append(input);input.focus();
    })()`);
    const webBounds = (await waitNode(node => node.class === "android.webkit.WebView")).bounds;
    const top = +/^\[\d+,(\d+)]/.exec(webBounds)[1];
    device("shell", "input", "tap", "300", String(top + 60));
    assert.equal(await cdp.evaluate(`(() => {
      const field=document.querySelector('#android-native-clipboard-check');
      field.value='Terma Android clipboard ${id}';field.select();
      const copied=document.execCommand('copy');field.value='';return copied;
    })()`, true), true);
    device("shell", "input", "keyevent", "KEYCODE_PASTE");
    await delay(300);
    assert.equal(await cdp.evaluate("document.querySelector('#android-native-clipboard-check').value"), `Terma Android clipboard ${id}`);
    await cdp.evaluate("document.querySelector('#android-native-clipboard-check').remove()");
    console.log("PASS System clipboard writes and native paste");

    await cdp.evaluate(`(() => {
      const content=document.createElement('div');content.id='android-native-fullscreen-check';
      content.textContent='Terma fullscreen';document.body.append(content);return content.requestFullscreen();
    })()`, true);
    assert.equal(await cdp.evaluate("document.fullscreenElement?.id"), "android-native-fullscreen-check");
    device("shell", "input", "keyevent", "KEYCODE_BACK");
    await delay(500);
    assert.equal(await cdp.evaluate("document.fullscreenElement === null"), true);
    await cdp.evaluate("document.querySelector('#android-native-fullscreen-check').remove()");
    console.log("PASS Native fullscreen and Back restore the workspace");

    const pid = device("shell", "pidof", "com.zmide.terma").split(/\s+/)[0];
    device("shell", "input", "keyevent", "KEYCODE_HOME");
    await delay(1200);
    assert.equal(await cdp.evaluate("fetch('/api/connections').then(r=>r.status)"), 200);
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    await delay(600);
    assert.ok(device("shell", "pidof", "com.zmide.terma").split(/\s+/).includes(pid));
    assert.equal(await cdp.evaluate("location.origin"), origin);
    assert.equal(await cdp.evaluate("fetch('/api/security').then(r=>r.json()).then(s=>s.encryption_unlocked)"), true);
    console.log("PASS Background/foreground keeps the local service and unlocked vault");

    const notifications = device("shell", "dumpsys", "notification", "--noredact");
    assert.match(notifications, /terma_downloads/);
    assert.match(notifications, /Share file|分享文件/);
    assert.match(notifications, /terma_runtime/);
    console.log("PASS Foreground service and completed-download share notifications");

    device("shell", "cmd", "connectivity", "airplane-mode", "enable");
    await delay(700);
    assert.equal(await cdp.evaluate("fetch('/api/connections').then(r=>r.status)"), 200);
    device("shell", "cmd", "connectivity", "airplane-mode", airplane === "1" ? "enable" : "disable");
    await delay(700);
    assert.equal(await cdp.evaluate("fetch('/api/connections').then(r=>r.status)"), 200);
    console.log("PASS Local workspace survives airplane mode and network restoration");
    }

    cdp.close();
    cdp = null;
    device("shell", "pm", "set-permission-flags", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS", "user-fixed");
    device("shell", "pm", "revoke", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS");
    await delay(2000);
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    await download(`URL.createObjectURL(new Blob(['notifications denied'],{type:'text/plain'}))`, silentName);
    await saveDocument(silentName, content => content === "notifications denied");
    assert.equal(await cdp.evaluate("fetch('/api/connections').then(r=>r.status)"), 200);
    console.log("PASS Denied notification permission does not break file saving or the workspace");
  } finally {
    device("shell", "cmd", "connectivity", "airplane-mode", airplane === "1" ? "enable" : "disable");
    device("shell", "pm", "clear-permission-flags", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS", "user-fixed");
    device("shell", "pm", "grant", "com.zmide.terma", "android.permission.POST_NOTIFICATIONS");
    if (cdp) {
      await cdp.evaluate(`for (const id of ['file','clipboard','fullscreen']) document.querySelector('#android-native-'+id+'-check')?.remove()`)
        .catch(error => console.error("Fixture DOM cleanup:", error.message));
      cdp.close();
    }
    const forwards = device("forward", "--list");
    if (forwards.includes("tcp:18125")) device("forward", "--remove", "tcp:18125");
    for (const name of files) device("shell", "rm", "-f", `/sdcard/Download/${name}`);
    device("shell", "rm", "-f", dumpPath);
  }
}

module.exports = {nodes, tap, waitNode, revealNode, saveDocument, assertNoStagedExport};
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
