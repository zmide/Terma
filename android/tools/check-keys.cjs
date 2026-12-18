"use strict";

// Exercises the installed APK, its real authenticated API and real SSH key
// signatures. Every key, connection and trust record belongs to this fixture.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const {utils} = require("ssh2");
const {openDevTools, device, delay, createRuntimeFixture} = require("./check-runtime.cjs");
const directory = "F:/TermaAndroid/key-device-check";
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";

async function main() {
  fs.mkdirSync(directory, {recursive:true});
  const accepted = new Map();
  const fixture = await createRuntimeFixture({authenticate(auth) {
    const parsed = auth.method === "publickey" && accepted.get(auth.key.data.toString("base64"));
    if (auth.username === "tester" && parsed &&
        (!auth.signature || parsed.verify(auth.blob,auth.signature,auth.hashAlgo) === true)) auth.accept();
    else auth.reject();
  }});
  let cdp, connectionId, trustId, originalStorage, originalLanguage;
  const paths = [];
  const prefix = "android_key_" + randomUUID().replaceAll("-","");
  const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}${
      body === undefined ? "" : ",body:"+JSON.stringify(JSON.stringify(body))
    }}).then(async r=>({status:r.status,data:await r.json()}))`);
  const pub = async file => {
    const result = await api("/api/managed-keys/public?scope=project&path="+encodeURIComponent(file));
    assert.equal(result.status,200);
    const parsed = utils.parseKey(result.data.public_key);
    assert.ok(!(parsed instanceof Error));
    accepted.set(parsed.getPublicSSH().toString("base64"),parsed);
    return parsed.getPublicSSH().toString("base64");
  };
  const hash = file => {
    assert.match(file,/^\/data\/(?:user\/0|data)\/com\.zmide\.terma\/files\/[A-Za-z0-9_./-]+$/);
    assert.ok(file.includes(prefix));
    return device("shell","run-as","com.zmide.terma","sha256sum",file).split(/\s+/)[0];
  };
  const base = {name:"Android keys fixture",group_name:"Android checks",ssh_host:"10.0.2.2",
    ssh_port:fixture.sshPort,ssh_user:"tester",auth_type:"key",x11_mode:"off",ssh_agent_mode:"off"};
  const login = async (file,passphrase,expected=true) => {
    const result = await api("/api/test-ssh","POST",{...base,identity_file:file,private_key_passphrase:passphrase});
    assert.equal(result.status,200);
    assert.equal(result.data.ok,expected,"SSH signature authentication disagrees with the key passphrase");
  };
  const change = async (file,current,next) => {
    const result = await api("/api/managed-keys/properties","PUT",{path:file,scope:"project",
      current_passphrase:current,new_passphrase:next,change_passphrase:true,comment:"Android key fixture"});
    assert.equal(result.status,200);
    assert.equal(result.data.item.has_passphrase,Boolean(next));
  };
  try {
    cdp = await openDevTools();
    originalStorage = await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    originalLanguage = (await api("/api/runtime-settings")).data.language;
    if(process.argv.includes("--ui-only")) {
      const generated=await api("/api/ssh/keys/generate","POST",{
        name:prefix+"_ed25519",key_type:"ed25519",comment:"Android key fixture"});
      assert.equal(generated.status,201);paths.push(generated.data.private_path);
    } else {
    for (const [type,bits] of [["ed25519",256],["rsa",2048],["ecdsa",256]]) {
      const generated = await api("/api/ssh/keys/generate","POST",{
        name:prefix+"_"+type,key_type:type,key_bits:bits,comment:"Android key fixture"});
      assert.equal(generated.status,201);
      const file = generated.data.private_path;
      paths.push(file);
      const publicBefore = await pub(file);
      if (!connectionId) {
        const created = await api("/api/connections","POST",{...base,identity_file:file});
        assert.equal(created.status,201); connectionId=created.data.id;
        const trust = await api("/api/ssh/preflight","POST",{connection_id:connectionId});
        assert.equal(trust.status,409);
        assert.equal((await api("/api/ssh/host-trust","POST",{token:trust.data.challenge.token,mode:"persist"})).status,200);
        trustId=(await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts
          .find(row=>row.host==="10.0.2.2"&&row.port===fixture.sshPort)?.id;
        assert.ok(trustId);
        assert.equal((await api("/api/managed-keys","DELETE",{path:file,scope:"project"})).status,409);
      }
      await login(file,"");
      await change(file,"","Synthetic-first-中文");
      await login(file,"Synthetic-first-中文");
      const beforeWrong = hash(file);
      assert.equal((await api("/api/managed-keys/properties","PUT",{path:file,scope:"project",
        current_passphrase:"wrong",new_passphrase:"changed"})).status,400);
      assert.equal(hash(file),beforeWrong,"Wrong passphrase changed the key");
      await login(file,"wrong",false);
      await change(file,"Synthetic-first-中文","Synthetic-second");
      await login(file,"Synthetic-second");
      await change(file,"Synthetic-second","");
      await login(file,"");
      assert.equal(await pub(file),publicBefore,"Passphrase changes altered the key identity");
      assert.equal(device("shell","run-as","com.zmide.terma","stat","-c","%a",file),"600");
      console.log("PASS APK "+type+" generation, signature login, add/rotate/remove, wrong passphrase and mode 600");
    }

    const imported = utils.generateKeyPairSync("ed25519",{
      cipher:"aes256-ctr",passphrase:"Synthetic-import",comment:"Imported fixture"
    });
    const importOnce = () => cdp.evaluate(`(async()=>{
      const body=new FormData();
      body.append('key',new File([${JSON.stringify(imported.private)}],${JSON.stringify(prefix+"_import")}));
      const r=await fetch('/api/managed-keys/import?scope=project',{method:'POST',body});
      return {status:r.status,data:await r.json()};
    })()`);
    for (let i=0;i<2;i++) {
      const result=await importOnce();
      assert.equal(result.status,201);paths.push(result.data.item.path);
      await pub(result.data.item.path);
      await login(result.data.item.path,"Synthetic-import");
    }
    assert.notEqual(paths.at(-1),paths.at(-2),"Duplicate import overwrote the first key");
    for (const body of [{path:"/data/user/0/com.zmide.terma/files/runtime/data/tunnels.db"},
      {path:paths[0],scope:"user"},{path:paths[0],current_passphrase:"bad\nvalue"}]) {
      assert.ok((await api("/api/managed-keys/properties","PUT",body)).status>=400);
    }
    console.log("PASS APK encrypted import, duplicate preservation, referenced delete and invalid scope/path/password");
    }
    cdp=await uiMatrix(cdp,paths[0]);
  } finally {
    try {
      cdp?.close(); cdp=await openDevTools();
      if(connectionId)assert.equal((await api(`/api/connections/${connectionId}`,"DELETE")).status,200);
      for(const file of paths)assert.equal((await api("/api/managed-keys","DELETE",{path:file,scope:"project"})).status,200);
      if(trustId)assert.equal((await api("/api/ssh/trusted-hosts","DELETE",{id:trustId})).status,200);
      const remaining=(await api("/api/managed-keys")).data.items;
      assert.ok(!remaining.some(row=>row.name.startsWith(prefix)));
      if(originalLanguage)await api("/api/runtime-settings","PUT",{language:originalLanguage});
      if(originalStorage) {
        await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(originalStorage)})
          .forEach(([key,value])=>localStorage.setItem(key,value));true`);
        await cdp.command("Page.reload");
      }
      console.log("PASS APK key fixture, connection, trust and workspace preferences cleaned");
    } finally {
      cdp?.close();fixture.close();
      device("shell","wm","size","reset");
      device("shell","cmd","uimode","night","no");
      device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales","");
      if(device("forward","--list").includes("tcp:18125"))device("forward","--remove","tcp:18125");
    }
  }
}

async function uiMatrix(cdp,file) {
  const properties = `.ssh-managed-key-row:has(strong[title="${file.split("/").at(-1)}"]) [data-managed-action="properties"]`;
  const click = async selector => {
    await cdp.evaluate(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.checkVisibility());
      e?.scrollIntoView({block:'center',behavior:'instant'});true})()`);
    await cdp.command("Page.captureScreenshot",{format:"png"});await delay(150);
    const point=await cdp.evaluate(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.checkVisibility());
      if(!e)return null;const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      return e.contains(document.elementFromPoint(x,y))?{x,y}:null})()`);
    if(!point) {
      fs.writeFileSync(`${directory}/failed-control.png`,execFileSync(adb,
        ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
      console.log("Control state",JSON.stringify(await cdp.evaluate(`({
        width:innerWidth,height:innerHeight,body:document.body.className,
        controls:[...document.querySelectorAll(${JSON.stringify(selector)})].map(e=>({
          visible:e.checkVisibility(),rect:e.getBoundingClientRect().toJSON(),
          coveredBy:document.elementFromPoint(e.getBoundingClientRect().x+e.getBoundingClientRect().width/2,
            e.getBoundingClientRect().y+e.getBoundingClientRect().height/2)?.outerHTML.slice(0,350)
        }))})`)));
    }
    assert.ok(point,"Missing or covered key control: "+selector);
    await cdp.command("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await cdp.command("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await delay(350);
  };
  try {
  for(const size of [{name:"phone",width:840,height:1600},{name:"tablet",width:2100,height:1600}]) {
    cdp.close();device("shell","wm","size",`${size.width}x${size.height}`);
    await delay(700);cdp=await openDevTools();
    for(const language of ["en-US","zh-CN"]) {
      assert.equal(await cdp.evaluate(`fetch('/api/runtime-settings',{method:'PUT',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({language:${JSON.stringify(language)}})}).then(r=>r.status)`),200);
      cdp.close();
      device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales",language);
      await delay(700);
      device("shell","am","start","-n","com.zmide.terma/.MainActivity");
      cdp=await openDevTools();
      for(const theme of ["light","dark"]) {
      await cdp.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)});true`);
      cdp.close();
      device("shell","cmd","uimode","night",theme==="dark"?"yes":"no");
      await delay(700);
      device("shell","am","start","-n","com.zmide.terma/.MainActivity");
      cdp=await openDevTools();
      await cdp.command("Page.reload");await delay(2200);
      // A restored settings explorer is already open on some Activity
      // recreations. Clicking its active navigation button would collapse it.
      if(!await cdp.evaluate(`!![...document.querySelectorAll('[data-explorer-section="settings-key-management"]')]
        .find(e=>e.checkVisibility())`)) {
        await click(size.name==="phone"?"#mobileSettings":"#navSettings");
      }
      await click('[data-explorer-section="settings-key-management"]');
      for(let i=0;i<60;i++) {
        if(await cdp.evaluate("!!document.querySelector('#managedKeysList [data-managed-action=\"properties\"]')"))break;
        await delay(100);
      }
      await click(properties);
      const state=await cdp.evaluate(`({
        lang:document.documentElement.lang,theme:document.documentElement.dataset.theme,
        open:!!document.querySelector('#managedKeyComment'),
        overflow:document.documentElement.scrollWidth>innerWidth+1,
        clipped:[...document.querySelectorAll('.ssh-key-properties-modal button')].filter(e=>e.checkVisibility())
          .filter(e=>{const r=e.getBoundingClientRect();return r.left<0||r.right>innerWidth+1||
            (e.closest('.modal-title-row,.ssh-key-modal-actions')&&(r.top<0||r.bottom>innerHeight+1))})
          .map(e=>({text:e.textContent,rectangle:e.getBoundingClientRect().toJSON()})),
        text:document.querySelector('.ssh-key-properties-modal')?.innerText||''
      })`);
      await cdp.command("Page.captureScreenshot",{format:"png"});await delay(250);
      fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}.png`,execFileSync(adb,
        ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
      assert.equal(state.lang,language);assert.equal(state.theme,theme);assert.equal(state.open,true);
      assert.equal(state.overflow,false);assert.deepEqual(state.clipped,[],JSON.stringify(state));
      if(language==="en-US")assert.doesNotMatch(state.text,/[\u4e00-\u9fff]/);
      await cdp.evaluate(`document.querySelector('#managedNewPassphrase').scrollIntoView({block:'center'});true`);
      await cdp.command("Page.captureScreenshot",{format:"png"});await delay(250);
      const inputState=await cdp.evaluate(`(()=>{
        const field=document.querySelector('#managedNewPassphrase'),r=field.getBoundingClientRect();
        const x=r.left+r.width/2,y=r.top+r.height/2;
        return {reachable:document.elementFromPoint(x,y)===field,
          actions:[...document.querySelectorAll('.ssh-key-modal-actions button')].every(e=>{
            const b=e.getBoundingClientRect();return b.left>=0&&b.right<=innerWidth+1&&b.top>=0&&b.bottom<=innerHeight+1
          })};
      })()`);
      assert.deepEqual(inputState,{reachable:true,actions:true});
      fs.writeFileSync(`${directory}/${size.name}-${language}-${theme}-scrolled.png`,execFileSync(adb,
        ["-s",serial,"exec-out","screencap","-p"],{windowsHide:true,maxBuffer:12*1024*1024}));
      await click('.ssh-key-properties-modal [data-managed-modal-close]');
      console.log(`PASS APK key properties UI ${size.name} ${language} ${theme}`);
      }
    }
  }
  return cdp;
  } catch (error) {
    cdp?.close();
    throw error;
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});
