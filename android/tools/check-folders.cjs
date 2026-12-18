"use strict";

// Dedicated emulator only. Uses the real system picker; never grants broad storage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {nodes, tap, waitNode, revealNode, saveDocument, assertNoStagedExport} = require("./check-native.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");
const fixture = "Terma-folder-check-"+randomUUID().slice(0,8);
const directory = process.env.TERMA_ANDROID_CHECK_DIR
  ? require("node:path").join(process.env.TERMA_ANDROID_CHECK_DIR, "folder-check") : "F:/TermaAndroid/folder-check";
const root = `/sdcard/Download/${fixture}`;
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const find = text => waitNode(node => text.test(node.label) && node.package === "com.zmide.terma");

async function browser() {
  tap(await find(/^(App settings|应用设置)$/));
  tap(await find(/^(Device files|本机文件)$/));
  assert.ok(!nodes().some(node=>node.class==="android.webkit.WebView"), "Covered workspace retains accessibility focus");
}

async function main() {
  fs.mkdirSync(directory,{recursive:true});
  assert.match(serial,/^emulator-\d+$/, "Use a disposable emulator");
  device("shell","mkdir","-p",root+"/nested",root+"-outside");
  device("shell","touch",root+"/hello.txt",root+"/nested/inside.txt",root+"-outside/outside.txt");
  fs.writeFileSync(directory+"/payload.txt","Terma native copy 中文\n");
  for (const name of [fixture+".txt",fixture+"-中文.txt"])
    device("push",directory+"/payload.txt",root+"/"+name);
  device("shell","mkdir","-p",root+"/"+fixture+"-nested/deeper",root+"/"+fixture+"-empty",
    root+"/"+fixture+"-wide",root+"/"+fixture+"-deep"+"/d".repeat(32));
  device("push",directory+"/payload.txt",root+"/"+fixture+"-nested/deeper/中文.txt");
  device("shell","touch",root+"/"+fixture+"-nested/zero.txt");
  device("shell",`seq 1 1001 | sed 's|^|${root}/${fixture}-wide/|' | xargs touch`);
  device("shell","dd","if=/dev/zero","of="+root+"/"+fixture+"-large.bin","bs=1M","count=64");
  let client, originalStorage, workspace, owned = [];
  const api = (route, method="GET", body) => client.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}
    ${body === undefined ? "" : ",body:"+JSON.stringify(JSON.stringify(body))}
    }).then(async r=>({status:r.status,data:await r.json()}))`);
  const cleanCopies = async () => {
    if (!owned.length) return;
    const list = (await api("/api/server-files?path="+encodeURIComponent(workspace))).data.entries;
    const paths = list.map(item=>item.path).filter(path=>owned.includes(path));
    if (paths.length) assert.equal((await api("/api/server-files/delete","POST",{paths})).status,200);
  };
  try {
    device("shell","am","force-stop","com.zmide.terma");
    device("shell","am","start","-f","0x14000000","-n","com.zmide.terma/.MainActivity");
    client = await openDevTools();
    originalStorage = await client.evaluate(`Object.fromEntries(['workspaceTabs','termaTerminalPanelV1']
      .map(key=>[key,localStorage.getItem(key)]))`);
    await client.evaluate(`localStorage.removeItem('workspaceTabs');
      localStorage.setItem('termaTerminalPanelV1',JSON.stringify({version:1,visible:false}));true`);
    await client.command("Page.reload");
    client.close(); client = await openDevTools();
    await waitNode(node=>node.class==="android.webkit.WebView");
    const sentinel = randomUUID();
    await client.evaluate(`window.termaFolderCheck=${JSON.stringify(sentinel)};true`);
    await browser();
    tap(await find(/^(Choose a folder|选择文件夹)$/));
    // The emulator's DocumentsUI reuses the Downloads location from the save checks.
    let folder;
    for (let count=0;count<5&&!folder;count++) {
      folder=nodes().find(node=>node.text===fixture);
      if (!folder) {
        const roots=nodes().find(node=>/^(Show roots|显示根目录)$/.test(node["content-desc"]));
        if (roots) tap(roots);
        const downloads=nodes().find(node=>/^(Download|Downloads|下载)$/.test(node.text));
        if (downloads) tap(downloads);
        await delay(500);
      }
    }
    tap(folder);
    tap(await waitNode(node=>/^(USE THIS FOLDER|Use this folder|使用此文件夹)$/.test(node.text)));
    tap(await waitNode(node=>/^(ALLOW|Allow|允许)$/.test(node.text)));
    tap(await find(new RegExp("^"+fixture+"$")));
    await find(/^hello\.txt$/);
    tap(await find(/^nested$/));
    await find(/^inside\.txt$/);
    device("shell","input","keyevent","KEYCODE_BACK");
    await find(/^hello\.txt$/);
    workspace = (await api("/api/server-files")).data.entries[0].path;
    const targets = [fixture+".txt",fixture+"-中文.txt"].map(name=>workspace+"/"+name);
    const before = (await api("/api/server-files?path="+encodeURIComponent(workspace))).data.entries;
    assert.ok(!before.some(item=>targets.includes(item.path)),"Never overwrite a pre-existing file");
    owned = targets;
    for (const name of [fixture+".txt",fixture+"-中文.txt"])
      tap(await find(new RegExp("^"+name.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"$")));
    tap(await find(/^(Copy \(2\)|复制（2）|复制 \(2\))$/));
    await find(/^(Copied · 2\/2|复制完成 · 2\/2)$/);
    fs.writeFileSync(directory+"/copied.png",execFileSync(adb,
      ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
    tap(await find(/^(Workspace files|查看工作目录)$/));
    await waitNode(node=>node.class==="android.webkit.WebView");
    let visible = false;
    for (let attempt=0;attempt<80&&!visible;attempt++) {
      visible = await client.evaluate(`window.termaFolderCheck===${JSON.stringify(sentinel)}&&
        ${JSON.stringify([fixture+".txt",fixture+"-中文.txt"])}.every(name=>
          [...document.querySelectorAll('.local-files-file-name')].some(e=>e.checkVisibility()&&e.textContent===name))`);
      if (!visible) await delay(150);
    }
    assert.ok(visible,"Native copy restores the retained workspace and opens the files tab");
    console.log("PASS Native copy UI: two selected UTF-8 files, immediate progress, retained WebView and workspace files");
    if (process.argv.includes("--download-only")) {
      const ui = createWebUiDriver(() => client, directory);
      await ui.touch(`.local-files-check[data-name="${fixture}.txt"]`);
      await ui.touch('[data-action="web-files-download"]');
      await waitNode(node => node["resource-id"] === "android:id/button1");
      ui.capturePicker("workspace-download-picker");
      await saveDocument(fixture + ".txt", content => content === "Terma native copy 中文");
      await assertNoStagedExport();
      console.log("PASS Workspace file production download control preserves its filename/content through native SAF");
    }
    if (!process.argv.includes("--download-only")) {
      await browser();
      tap(await find(new RegExp("^"+fixture+"$")));
      const names = [fixture+"-nested", fixture+"-empty"];
      const targets = names.map(name => workspace+"/"+name);
      const current = (await api("/api/server-files?path="+encodeURIComponent(workspace))).data.entries;
      assert.ok(!current.some(item => targets.includes(item.path)), "Never merge an existing directory");
      owned.push(...targets);
      for (const name of names)
        tap(await waitNode(node => node.package === "com.zmide.terma" &&
          [("Select "+name),("选择 "+name)].includes(node["content-desc"])));
      tap(await find(/^(Copy \(2\)|复制（2）|复制 \(2\))$/));
      await find(/^(Copied · 5\/5|复制完成 · 5\/5)$/);
      const nested = (await api("/api/server-files?path="+encodeURIComponent(targets[0]))).data.entries;
      assert.ok(nested.some(item => item.name === "deeper" && item.type === "dir"));
      assert.ok(nested.some(item => item.name === "zero.txt" && item.size === 0));
      const contents = await client.evaluate(`fetch('/api/server-files/download?path='+
        encodeURIComponent(${JSON.stringify(targets[0]+"/deeper/中文.txt")})).then(r=>r.text())`);
      assert.equal(contents, "Terma native copy 中文\n");
      assert.equal((await api("/api/server-files?path="+encodeURIComponent(targets[1]))).data.entries.length, 0);
      fs.writeFileSync(directory+"/recursive-copied.png",execFileSync(adb,
        ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
      tap(await find(/^(Workspace files|查看工作目录)$/));
      await waitNode(node=>node.class==="android.webkit.WebView");
      console.log("PASS Native recursive copy UI: two selected directories, UTF-8 bytes, zero-byte file and empty directory");
    }
    if (process.argv.includes("--exports") || process.argv.includes("--recursive-exports")) {
      client = await require("./check-exports-ui.cjs").checkExportsUi(client,
        {fixture, root, workspace, api, browser, setClient:value => {client = value;}});
    }
    await cleanCopies();
    owned = [];
    await client.evaluate("delete window.termaFolderCheck;true");
    client.close(); client = null;
    if (process.argv.includes("--download-only") || process.argv.includes("--recursive-exports")) return;
    await browser();
    tap(await find(new RegExp("^"+fixture+"$")));
    device("shell","input","keyevent","KEYCODE_BACK");
    console.log("PASS Native SAF: explicit folder grant, listing, child navigation and Back");

    device("shell","am","force-stop","com.zmide.terma");
    device("shell","am","start","-f","0x14000000","-n","com.zmide.terma/.MainActivity");
    await browser();
    await find(new RegExp("^"+fixture+"$"));
    console.log("PASS Native SAF: read grant survives process restart");
    for (const size of [{name:"phone",width:840,height:1600},{name:"tablet",width:2100,height:1600}]) {
      device("shell","wm","size",`${size.width}x${size.height}`);
      await delay(600);
      for (const language of ["en-US","zh-CN"]) {
        device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales",language);
        await delay(700);
        for (const theme of ["light","dark"]) {
          device("shell","cmd","uimode","night",theme==="dark"?"yes":"no");
          await delay(700);
          device("shell","am","force-stop","com.zmide.terma");
          device("shell","am","start","-f","0x14000000","-n","com.zmide.terma/.MainActivity");
          await browser();
          tap(await find(new RegExp("^"+fixture+"$")));
          tap(await revealNode(node => node.package==="com.zmide.terma" && node.text==="hello.txt"));
          tap(await revealNode(node => node.package==="com.zmide.terma" &&
            [("Select "+fixture+"-empty"),("选择 "+fixture+"-empty")].includes(node["content-desc"]), false));
          await find(/^(Copy \(2\)|复制（2）|复制 \(2\))$/);
          const controls = nodes().filter(node=>node.package==="com.zmide.terma" && node.clickable==="true");
          assert.ok(controls.length>=4);
          for (const control of controls) {
            const [left,top,right,bottom]=control.bounds.match(/\d+/g).map(Number);
            assert.ok(left>=0&&right<=size.width&&top>=0&&bottom<=size.height, control.text+" is clipped");
          }
          fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}.png`,execFileSync(adb,
            ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
          device("shell","input","keyevent","KEYCODE_BACK");
          await find(new RegExp("^"+fixture+"$"));
          console.log(`PASS Native folder UI ${size.name} ${language} ${theme}`);
        }
      }
    }
    const imports=device("shell","am","instrument","-w","-e","class","com.zmide.terma.WorkspaceFileImportsTest",
      "-e","fixtureName",fixture,"com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    assert.match(imports,/OK \(5 tests\)/,imports);
    console.log("PASS Native copy: recursive/empty directories, Unicode, no merge/overwrite, depth/count limits, cancel during scan/transfer, atomic files and rejected paths");
    const report=device("shell","am","instrument","-w","-e","class","com.zmide.terma.NativeFoldersTest",
      "-e","fixtureName",fixture,"com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    assert.match(report,/OK \(1 test\)/,report);
    console.log("PASS Native SAF security: read-only grant, parent/sibling rejection, invalid URI and revocation");
    // Instrumentation starts its own Activity-free process; resume the app after it exits.
    device("shell","am","start","-f","0x14000000","-n","com.zmide.terma/.MainActivity");
    await waitNode(node=>node.class==="android.webkit.WebView");
    console.log("PASS Native overlays restore workspace accessibility");
  } catch (error) {
    console.error("Folder verification failed before cleanup:", error);
    fs.writeFileSync(`${directory}/failure.png`,execFileSync(adb,
      ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
    fs.writeFileSync(`${directory}/failure-nodes.json`,JSON.stringify(nodes(),null,2));
    throw error;
  } finally {
    if (/mCurrentFocus=.*com\.google\.android\.documentsui/.test(device("shell", "dumpsys", "window")))
      device("shell", "input", "keyevent", "KEYCODE_BACK");
    client?.close();
    if (owned.length || originalStorage) {
      client = await openDevTools();
      try {
        await cleanCopies();
        if (originalStorage) await client.evaluate(`Object.entries(${JSON.stringify(originalStorage)}).forEach(([key,value])=>
          value===null?localStorage.removeItem(key):localStorage.setItem(key,value));delete window.termaFolderCheck;true`);
      } finally { client.close(); }
    }
    const cleanup=device("shell","am","instrument","-w","-e","class","com.zmide.terma.NativeFoldersTest",
      "-e","fixtureName",fixture,"-e","cleanupOnly","true",
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner");
    if (!/OK \(1 test\)/.test(cleanup)) { console.error("Folder grant cleanup failed:",cleanup);process.exitCode=1; }
    device("shell","wm","size","reset");
    device("shell","cmd","uimode","night","no");
    device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales","");
    device("shell","rm","-rf",root,root+"-outside");
    if (process.argv.includes("--download-only")) device("shell", "rm", "-f", "/sdcard/Download/" + fixture + ".txt");
    device("shell","rm","-f","/sdcard/terma-native-ui.xml");
    try { device("forward","--remove","tcp:18125"); } catch (error) {
      if (!String(error.stderr).includes("listener 'tcp:18125' not found")) throw error;
    }
    device("shell","am","start","-f","0x14000000","-n","com.zmide.terma/.MainActivity");
  }
}

main().catch(error=>{console.error(error);process.exitCode=1});
