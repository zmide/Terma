"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {device, delay} = require("./check-runtime.cjs");
const {nodes, tap, waitNode} = require("./check-native.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const python = process.env.TERMA_PYTHON || "C:/Users/junruo/AppData/Local/Programs/Python/Python312/python.exe";
function bounds(node) { return node.bounds.match(/\d+/g).map(Number); }
async function openDisplay() {
  // Compose exposes the button's text and clickable parent as separate nodes.
  tap(await waitNode(node => node.text === "X11" ||
    (node.clickable === "true" && /^(X11 display|X11 显示)$/.test(node["content-desc"]))));
  await waitNode(node => /^X11 (is ready|已就绪)/.test(node.text));
  return waitNode(node => /^(X11 display|X11 显示)$/.test(node["content-desc"]));
}
async function returnToWorkspace() {
  tap(await waitNode(node => /^(Workspace|工作区)$/.test(node.text)));
}
async function stopDisplay() {
  tap(await waitNode(node => /^(Stop X11|停止 X11)$/.test(node.text)));
  for (let i = 0; i < 100; i++) {
    if (!device("shell", "ps", "-A").includes("com.zmide.terma:x11")) return;
    await delay(100);
  }
  throw Error("Native display survived explicit stop");
}
function capture(name) {
  const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "x11-ui");
  fs.mkdirSync(directory, {recursive:true});
  const file = path.join(directory, name + ".png");
  fs.writeFileSync(file, execFileSync(adb, ["-s",process.env.ANDROID_SERIAL,"exec-out","screencap","-p"],
    {windowsHide:true,maxBuffer:16*1024*1024}));
  return file;
}
async function pixels(name, colors) {
  const screen = await waitNode(node => /^(X11 display|X11 显示)$/.test(node["content-desc"]));
  const area = bounds(screen);
  let failure;
  for (let i = 0; i < 12; i++) {
    try {
      const file = capture(name);
      execFileSync(python,["-B","-c",`import sys,json\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert('RGB')\na=json.loads(sys.argv[2]); expected=json.loads(sys.argv[3])\npoints=[(int(a[0]+(i%2*.5+.125)*(a[2]-a[0])),int(a[1]+(i//2*.5+.125)*(a[3]-a[1]))) for i in range(4)]\nactual=[im.getpixel(p) for p in points]\nassert all(all(abs(v-((expected[i]>>shift)&255))<=1 for v,shift in zip(color,(16,8,0))) for i,color in enumerate(actual)),str(actual)`,
        file,JSON.stringify(area),JSON.stringify(colors)],{windowsHide:true,stdio:"pipe"});
      return area;
    } catch(error) { failure=error; await delay(250); }
  }
  throw failure;
}
async function applicationPixels(name, area, points = [180, 400, 600]) {
  // The real xmessage fixture uses 600x300+100+100 on the fixed 1280x1024 root.
  // Wait for rendered window content; an input acknowledgment alone does not
  // prove the Android Surface actually displayed the remote application.
  let failure;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const file = capture(name);
      execFileSync(python, ["-B", "-c",
        "import sys,json\nfrom PIL import Image\nim=Image.open(sys.argv[1]).convert('RGB');a=json.loads(sys.argv[2])\n" +
        "p=[(int(a[0]+x/1280*(a[2]-a[0])),int(a[1]+220/1024*(a[3]-a[1]))) for x in json.loads(sys.argv[3])]\n" +
        "v=[im.getpixel(q) for q in p]\nassert all(min(c)>=220 for c in v),str(v)",
        file, JSON.stringify(area), JSON.stringify(points)], {windowsHide:true, stdio:"pipe"});
      return;
    } catch (error) { failure = error; await delay(250); }
  }
  throw failure;
}
function assertActionsVisible() {
  const size = device("shell","wm","size").match(/(?:Override|Physical) size: (\d+)x(\d+)/g).at(-1).match(/(\d+)x(\d+)/);
  const actions = nodes().filter(node => node.clickable === "true" && node.enabled === "true");
  assert.ok(actions.length >= 2);
  for(const action of actions) {
    const b = bounds(action);
    assert.ok(b[0]>=0 && b[1]>=0 && b[2]<=+size[1] && b[3]<=+size[2], "X11 native control is clipped");
  }
}
function assertKeyLabels() {
  const density = Number(device("shell", "wm", "density").match(/(?:Override|Physical) density: (\d+)/g).at(-1).match(/(\d+)$/)[1]) / 160;
  const scale = Number(device("shell", "settings", "get", "system", "font_scale")) || 1;
  const labels = nodes().filter(node => /^(Ctrl|Alt)\+/.test(node.text));
  assert.ok(labels.length > 0, "Key commands must be visible");
  for (const label of labels) {
    const area = bounds(label);
    assert.ok(area[3] - area[1] <= 30 * scale * density, "Key label wraps: " + label.text);
  }
}
async function revealKey(label) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const visible = nodes();
    const found = visible.find(node => node.text === label);
    if (found) return found;
    const scroll = visible.find(node => node.scrollable === "true" && node.package === "com.zmide.terma");
    assert.ok(scroll, "Native key panel must provide a reachable scroller");
    const area = bounds(scroll), x = String(Math.round((area[0] + area[2]) / 2));
    device("shell", "input", "swipe", x, String(Math.round(area[3] - (area[3] - area[1]) * .15)),
      x, String(Math.round(area[1] + (area[3] - area[1]) * .15)), "350");
    await delay(300);
  }
  throw Error("Native key command is unreachable: " + label);
}
async function revealAction(label) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const visible = nodes();
    const index = visible.findIndex(node => label.test(node.text));
    if (index >= 0) {
      const found = visible[index], area = bounds(found);
      const parent = visible.slice(0, index).reverse().find(node => {
        const candidate = bounds(node);
        return node.clickable === "true" && candidate[0] <= area[0] && candidate[1] <= area[1]
          && candidate[2] >= area[2] && candidate[3] >= area[3];
      });
      const density = Number(device("shell", "wm", "density").match(/(?:Override|Physical) density: (\d+)/g).at(-1).match(/(\d+)$/)[1]) / 160;
      if (parent && bounds(parent)[2] - bounds(parent)[0] >= 48 * density) return found;
    }
    const scroll = visible.find(node => {
      if (node.scrollable !== "true" || node.package !== "com.zmide.terma") return false;
      const area = bounds(node);
      return area[2] - area[0] > (area[3] - area[1]) * 2;
    });
    assert.ok(scroll, "Native display actions must provide a horizontal scroller");
    const area = bounds(scroll), y = String(Math.round((area[1] + area[3]) / 2));
    device("shell", "input", "swipe", String(Math.round(area[2] - (area[2] - area[0]) * .15)), y,
      String(Math.round(area[0] + (area[2] - area[0]) * .15)), y, "350");
    await delay(300);
  }
  throw Error("Native display action is unreachable: " + label);
}
module.exports = {openDisplay,returnToWorkspace,stopDisplay,capture,pixels,applicationPixels,assertActionsVisible,assertKeyLabels,revealKey,revealAction};

if (require.main === module) (async () => {
  const mode = process.argv[3];
  assert.equal(process.argv[2], "--touch");
  assert.ok(["trusted", "untrusted"].includes(mode));
  await openDisplay();
  const area = await pixels("ssh-" + mode, [0xe53935,0x43a047,0x1e88e5,0xfdd835]);
  device("shell","input","tap",String(Math.round(area[0]+.15*(area[2]-area[0]))),
    String(Math.round(area[1]+.15625*(area[3]-area[1]))));
  if (process.argv.includes("--keys")) {
    const focused = nodes().find(node => /^(X11 display|X11 显示)$/.test(node["content-desc"]));
    assert.equal(focused?.focused, "true", "Native Surface must actually own keyboard focus: " + JSON.stringify(focused));
    device("shell","input","keyboard","keyevent","KEYCODE_A","KEYCODE_DPAD_RIGHT");
    tap(await waitNode(node => node.text === "Enter"));
    tap(await waitNode(node => /^(Keys|按键)$/.test(node.text)));
    tap(await waitNode(node => node.text === "Ctrl+C"));
    capture("keys-" + mode);
    tap(await waitNode(node => /^(Close keys|关闭按键)$/.test(node.text)));
  }
})().catch(error => { console.error(error); process.exitCode=1; });
