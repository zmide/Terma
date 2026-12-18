"use strict";
// Real APK, SSH protocol and touched Vue controls; no production service stubs.
const assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm");
const {randomUUID} = require("node:crypto");
const {openDevTools, device, delay, createRuntimeFixture} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const {roundTrip, unusedPort} = require("./forward-test-helper.cjs");
const prefix = "ANDROID_MFA_" + randomUUID().replaceAll("-", "");
const jumped = process.argv.includes("--jump");
const sftp = process.argv.includes("--sftp");
const batch = process.argv.includes("--batch");
const forwarding = process.argv.includes("--forward");
const forwardGroup = process.argv.includes("--forward-group");
const forwardRestart = process.argv.includes("--forward-restart");
const forwardRules=[];
let forwardCase=0;
const password = "pw-" + randomUUID(), otp = "otp-" + randomUUID(), recovery = "recovery-" + randomUUID();
let cdp, connection, secondConnection, jumpConnection, trustId, storage, language, fixture, jumpFixture, stage;
const batchCommand = "printf '" + prefix + "\\n'", batchLogs = new Set(), originalBatchLogs = new Set();
// Reuse the script builder without opening the host's application database.
const commandModule = {exports:{}};
vm.runInNewContext(fs.readFileSync(require.resolve("../../dist/commands"),"utf8"),{
  module:commandModule,exports:commandModule.exports,
  require:name=>name.startsWith("node:")?require(name):name==="./config"?{DATA_DIR:"."}:{}
});
const batchSource = commandModule.exports.buildRemoteScript(batchCommand).trimEnd();
let batchExecutions = 0;
const size = device("shell","wm","size"), night = device("shell","cmd","uimode","night");
const locales = device("shell","cmd","locale","get-app-locales","com.zmide.terma","--user","0");
const api = (route, method="GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
  method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'}
  ${body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))}
}).then(async r=>({status:r.status,data:await r.json()}))`);
const driver = createWebUiDriver(() => cdp, "F:/TermaAndroid/interactive-auth-device-check/"
  +(forwarding?"forward"+(forwardGroup?"-group":""):batch?"batch":sftp?"sftp":"terminal")+(jumped?"-jump":"-direct"));
const {visible, wait, touch, capture, hideKeyboard} = driver;
async function captureAuthentication(name) {
  // A new round focuses its first field and may reopen the native IME. Wait for
  // that resize before accepting a screenshot with inaccessible action buttons.
  await delay(1200);
  await wait(`(()=> {
    const top=visualViewport?.offsetTop||0,bottom=top+(visualViewport?.height||innerHeight);
    return ['terminalAuthCancel','terminalAuthSubmit'].every(id=>{
      const button=document.getElementById(id),r=button?.getBoundingClientRect();
      return r&&r.top>=top&&r.bottom<=bottom&&r.left>=0&&r.right<=innerWidth;
    });
  })()`);
  await capture(name);
}
let accepted = 0;
const authenticationClients = new Map(), authenticationTrace = [], closedClients = new Set();
function authenticate(auth, client) {
  if(!authenticationClients.has(client)){
    const id=authenticationClients.size+1;
    authenticationClients.set(client,id);
    client.once("close",()=>closedClients.add(id));
  }
  authenticationTrace.push({client:authenticationClients.get(client),method:auth.method,at:Date.now()});
  if (auth.username !== "tester") return auth.reject();
  if (auth.method === "password" && auth.password === password) return auth.reject(["keyboard-interactive"], true);
  if (auth.method !== "keyboard-interactive") return auth.reject(["password","keyboard-interactive"]);
  auth.prompt([{prompt:"Account",echo:true},{prompt:"Verification code",echo:false}],
    "SSH verification #"+authenticationClients.get(client), "Enter this login's account and code.", values => {
      authenticationTrace.push({client:authenticationClients.get(client),step:"verification",
        count:values.length,accountValid:values[0]==="tester",codeValid:values[1]===otp});
      if (values.length !== 2 || values[0] !== "tester" || values[1] !== otp) return auth.reject();
      auth.prompt([{prompt:"Recovery code",echo:false}], "Second step", "Finish this SSH login.", values => {
        authenticationTrace.push({client:authenticationClients.get(client),step:"recovery",
          count:values.length,valid:values[0]===recovery});
        if (values.length !== 1 || values[0] !== recovery) return auth.reject();
        accepted++; auth.accept();
      });
    });
}
async function openConnection(size, action) {
  await hideKeyboard();
  if (await cdp.evaluate(visible('[data-panel-action="hide"]'))) await touch('[data-panel-action="hide"]');
  if (size.name === "phone" && await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
  if (!await cdp.evaluate(visible("#connectionGroups")))
    await touch(size.name === "phone" ? "#mobileConnections" : "#navConnections");
  const group = '[data-action="connection-group-toggle"][data-group="Android%20checks"]';
  await wait(visible(group));
  if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)}).getAttribute('aria-expanded')==='false'`))
    await touch(group);
  await touch(`[data-action="connection-open-${action}"][data-connection-id="${connection.id}"]`);
}
async function open(size) {
  await openConnection(size, sftp?"sftp":"terminal");
  await wait(visible("#terminalAuthResponse1"));
}
async function completeChallenge(context, role) {
  await hideKeyboard();
  const layout = await cdp.evaluate(`(()=>{
    const modal=document.querySelector('.terminal-auth-dialog'),buttons=[...modal.querySelectorAll('button')];
    return {lang:document.documentElement.lang,theme:document.documentElement.dataset.theme,
      title:modal.querySelector('h2').textContent,
      peer:modal.querySelector('.terminal-auth-peer')?.textContent,
      overflow:document.documentElement.scrollWidth>innerWidth+1,labels:buttons.map(e=>e.textContent).join(' '),
      inputs:[...modal.querySelectorAll('input')].map(e=>({type:e.type,autocomplete:e.autocomplete})),
      buttons:buttons.every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight;})};
  })()`);
  assert.equal(layout.lang,context.language); assert.equal(layout.theme,context.theme);
  assert.equal(layout.title,context.language==="en-US"?"SSH verification":"SSH 身份验证");
  assert.ok(layout.peer.includes(context.language==="en-US"
    ? (role==="jump"?"Jump host:":"Target host:") : (role==="jump"?"跳板主机：":"目标主机：")));
  assert.ok(layout.peer.includes("tester@"+(role==="jump"||!jumped?"10.0.2.2":"127.0.0.1")+":"
    +(role==="jump"?jumpFixture.sshPort:fixture.sshPort)));
  assert.equal(layout.overflow,false); assert.equal(layout.buttons,true);
  assert.deepEqual(layout.inputs,[{type:"text",autocomplete:"off"},{type:"password",autocomplete:"off"}]);
  if(context.language==="en-US")assert.doesNotMatch(layout.labels,/[\u4e00-\u9fff]/);
  await captureAuthentication(stage+"-"+role+"-challenge");
  await touch("#terminalAuthResponse0"); await cdp.command("Input.insertText",{text:"tester"});
  // Wait for the native IME's opening resize before scrolling to the next field.
  // The account is synthetic; the verification response remains masked.
  await delay(2000);
  await touch("#terminalAuthResponse1");
  await cdp.command("Input.insertText",{text:otp});
  if(!jumped||role==="jump")await captureAuthentication(stage+"-"+role+"-keyboard");
  await hideKeyboard();
  assert.equal(await cdp.evaluate(`document.getElementById('terminalAuthResponse0')?.value==='tester'
    &&document.getElementById('terminalAuthResponse1')?.value===${JSON.stringify(otp)}`),true,
    "The keyboard changed a verification response before submission");
  await touch("#terminalAuthSubmit");
  await wait("document.querySelector('.terminal-auth-dialog')?.textContent.includes('Recovery code')");
  if(!jumped||role==="target")await captureAuthentication(stage+"-"+role+"-second-step");
  await touch("#terminalAuthResponse0");
  // The next round focuses its first input while Android is reopening the IME.
  // Insert only after that native focus transition, just like the first round.
  await delay(2000);
  assert.equal(await cdp.evaluate("document.activeElement?.id==='terminalAuthResponse0'"),true,
    "The recovery field lost focus before text entry");
  await cdp.command("Input.insertText",{text:recovery});
  assert.equal(await cdp.evaluate(`document.getElementById('terminalAuthResponse0')?.value===${JSON.stringify(recovery)}`),
    true,"The recovery response was not inserted into its focused field");
  await hideKeyboard();
  assert.equal(await cdp.evaluate(`document.getElementById('terminalAuthResponse0')?.value===${JSON.stringify(recovery)}`),
    true,"The keyboard changed a recovery response before submission");
  await touch("#terminalAuthSubmit");
}
async function check(client, context) {
  cdp = client; stage = context.stage;
  const before = accepted;
  await open(context.size);
  if(jumped){
    await completeChallenge(context,"jump");
    await wait(visible("#sshHostTrustOnce"));
    const hostTrust=await cdp.evaluate(`document.querySelector('.ssh-host-trust-modal').textContent`);
    assert.ok(hostTrust.includes("127.0.0.1:"+fixture.sshPort));
    assert.ok(hostTrust.includes(fixture.fingerprint));
    assert.equal(accepted,before+1,"The target must not authenticate before its host key is accepted");
    await capture(stage+"-target-host-trust");
    await touch("#sshHostTrustOnce");
    await wait(visible("#terminalAuthResponse1"));
  }
  await completeChallenge(context,"target");
  if(sftp) await wait("[...document.querySelectorAll('.sftp-row')].some(e=>e.checkVisibility()&&e.textContent.includes('hello.txt'))");
  else await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.includes('TERMA_ANDROID_SSH_READY'))");
  assert.equal(accepted,before+(jumped?2:1));
  if(sftp) {
    const download=await cdp.evaluate(`fetch('/api/connections/${connection.id}/sftp/download?path=/hello.txt')
      .then(async r=>({status:r.status,text:await r.text()}))`);
    assert.equal(download.status,200);assert.equal(download.text,"Terma Android SFTP 中文\n");
  } else {
  // Keep this raw echo fixture below one terminal row: it does not implement a
  // shell's redraw on SIGWINCH while the Android keyboard changes PTY columns.
  const marker="MFA_"+prefix.slice(-8), inputOffset=fixture.stats.inputs.length;
  await touch("#terminalMount .xterm-screen"); await cdp.command("Input.insertText",{text:marker});
  await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.includes("+JSON.stringify(marker)+"))");
  assert.equal(fixture.stats.inputs.slice(inputOffset).join(""),marker);
  }
  await hideKeyboard();
  assert.doesNotMatch(fixture.stats.inputs.join(""),new RegExp(otp+"|"+recovery));
  const stored = await cdp.evaluate("JSON.stringify(localStorage)");
  assert.ok(!stored.includes(otp)&&!stored.includes(recovery));
  await capture(stage+"-connected");
  // The toolbar reconnects the existing tab. Cancel must not open credential
  // repair or retry automatically and must not leave a pending SSH socket.
  const toggle=sftp?'#sftpConnectionToggle':'.terminal-toolbar:not([hidden]) .terminal-action-reconnect';
  const disconnected=sftp?"document.querySelector('#sftpConnectionToggle')?.dataset.status==='disconnected'"
    :"document.querySelector('.terminal-toolbar:not([hidden]) #terminalStatus')?.dataset.connectionState==='disconnected'";
  if(sftp&&!await cdp.evaluate(visible(toggle)))await touch("#sftpMobileToolbarToggle");
  await touch(toggle);
  await wait(disconnected);
  await touch(toggle);
  await wait(visible("#terminalAuthCancel"));
  const clientId=await cdp.evaluate("Number(document.querySelector('.terminal-auth-dialog strong').textContent.split('#')[1])");
  assert.ok(clientId>0);
  const attempt=authenticationTrace.filter(item=>item.client===clientId).length;
  // The newly focused challenge may still be opening Android's keyboard.
  // Stabilize that resize before locating the real cancel button.
  await hideKeyboard();
  await touch("#terminalAuthCancel");
  await wait("!"+visible(".terminal-auth-dialog"));
  await delay(3000);
  assert.equal(authenticationTrace.filter(item=>item.client===clientId).length,attempt);
  assert.ok(closedClients.has(clientId),"Cancelled authentication left its SSH socket open");
  assert.equal(accepted,before+(jumped?2:1));
  assert.equal(await cdp.evaluate(disconnected),true);
  assert.equal(await cdp.evaluate(visible(".terminal-auth-dialog")),false);
  assert.equal(await cdp.evaluate(visible("#connectionCredentialRepairPassword")),false);
  // Do not leave a cancelled test tab for the next matrix case's page reload:
  // restoring a workspace deliberately starts a new login for its open tabs.
  const close=await cdp.evaluate(visible(".mobile-workspace-tab.active .mobile-workspace-tab-close"))
    ? ".mobile-workspace-tab.active .mobile-workspace-tab-close" : ".tab.active .tab-close";
  const owned=await cdp.evaluate(`(()=>{
    const button=document.querySelector(${JSON.stringify(close)});
    return {key:button?.dataset.tabKey,title:button?.closest('.mobile-workspace-tab,.tab')?.textContent};
  })()`);
  assert.ok(owned.key && owned.title.includes(prefix),"Refusing to close an unrelated workspace tab");
  await touch(close);
  if(await cdp.evaluate(visible("#workspaceCloseTabsConfirm")))await touch("#workspaceCloseTabsConfirm");
  await wait(`!document.querySelector('[data-action="workspace-tab-close"][data-tab-key=${JSON.stringify(owned.key)}]')`);
  console.log("PASS APK "+(sftp?"SFTP ":"")+(jumped?"jump and target MFA with target host trust":"direct two-round MFA")
    +", secret isolation and cancel "+stage);
}
async function checkBatch(client, context) {
  cdp=client;stage=context.stage;
  await hideKeyboard();
  if(await cdp.evaluate(visible("#mobileBack")))await touch("#mobileBack");
  await touch(context.size.name==="phone"?"#mobileCommand":"#navCommand");
  if(!await cdp.evaluate(visible("#batchCommandText")))await touch(".batch-tools .primary");
  await wait(visible("#batchCommandText"));
  await touch(".batch-page-head .batch-actions button:last-child");
  for(const row of [connection,secondConnection])await touch(`.batch-command-check[value="${row.id}"]`);
  async function fill(selector,value){
    await touch(selector);
    await delay(2000);
    await wait(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`);
    const count=await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).value.length`);
    for(const [key,code,keyCode]of [["End","End",35],...Array.from({length:count},()=>["Backspace","Backspace",8])]){
      await cdp.command("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode:keyCode});
      await cdp.command("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode:keyCode});
    }
    assert.equal(await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).value`),"");
    await cdp.command("Input.insertText",{text:value});
  }
  await fill("#batchCommandText",batchCommand);
  await fill("#batchCommandTimeout","5");
  await hideKeyboard();
  assert.equal(await cdp.evaluate("document.getElementById('batchCommandText').value"),batchCommand);
  assert.equal(await cdp.evaluate("document.getElementById('batchCommandTimeout').value"),"5");
  const before=accepted,executions=batchExecutions;
  await touch(".batch-run-actions button:first-child");
  for(const [index,row]of [connection,secondConnection].entries()){
    stage=context.stage+"-target"+(index+1);
    await wait(visible("#terminalAuthResponse1"));
    const owner=await cdp.evaluate("document.querySelector('.terminal-auth-dialog .muted').textContent");
    assert.ok(owner.includes(row.name),"Unexpected authentication owner: "+JSON.stringify({owner,expected:row.name}));
    if(jumped){
      await completeChallenge(context,"jump");
      await wait(visible("#sshHostTrustOnce"));
      const trust=await cdp.evaluate("document.querySelector('.ssh-host-trust-modal').textContent");
      assert.ok(trust.includes(fixture.fingerprint));await capture(stage+"-target-host-trust");
      await touch("#sshHostTrustOnce");await wait(visible("#terminalAuthResponse1"));
    }
    await completeChallenge(context,"target");
  }
  await wait("document.querySelectorAll('.batch-result.ok').length===2&&document.querySelector('.batch-run-actions button:nth-child(2)').disabled");
  assert.equal(accepted,before+(jumped?4:2));assert.equal(batchExecutions,executions+2);
  const results=await cdp.evaluate("[...document.querySelectorAll('.batch-result .command-output')].map(e=>e.textContent)");
  assert.equal(results.length,2);assert.ok(results.every(value=>value.includes(prefix)));
  assert.ok(!JSON.stringify(results).includes(otp)&&!JSON.stringify(results).includes(recovery));
  assert.equal(await cdp.evaluate("document.documentElement.scrollWidth>innerWidth+1"),false);
  stage=context.stage;
  await touch("#batchCommandResults");
  await capture(stage+"-batch-results");
  // Starting again creates fresh challenge identities. Cancel both targets via
  // visible controls; neither may execute or open a credential repair prompt.
  await touch(".batch-run-actions button:first-child");
  for(let index=0;index<2;index++){
    await wait(visible("#terminalAuthCancel"));
    const clientId=await cdp.evaluate("Number(document.querySelector('.terminal-auth-dialog strong').textContent.split('#')[1])");
    await hideKeyboard();await touch("#terminalAuthCancel");
    await wait(`document.getElementById('batchResult-${[connection,secondConnection][index].id}')?.classList.contains('bad')`);
    await wait(`!document.querySelector('.terminal-auth-dialog strong')?.textContent.includes('SSH verification #${clientId}')`);
    assert.ok(closedClients.has(clientId),"Cancelled batch authentication left an SSH socket open");
  }
  await wait("document.querySelectorAll('.batch-result.bad').length===2&&document.querySelector('.batch-run-actions button:nth-child(2)').disabled");
  await delay(1500);
  assert.equal(batchExecutions,executions+2);assert.equal(accepted,before+(jumped?4:2));
  const stored=await cdp.evaluate("JSON.stringify(localStorage)");
  assert.ok(!stored.includes(otp)&&!stored.includes(recovery));
  assert.equal(await cdp.evaluate(visible("#connectionCredentialRepairPassword")),false);
  console.log("PASS APK batch two-target "+(jumped?"jump and target ":"")+"MFA, five-second execution timeout, output, isolation and cancel "+context.stage);
}
async function checkForward(client, context) {
  cdp=client;stage=context.stage;
  await hideKeyboard();
  const index=forwardCase++%3,rule=forwardRules[index],selected=forwardGroup?forwardRules:[rule];
  await openConnection(context.size, "forwards");
  const rowButton=`[data-forward-id="${rule.id}"] .forward-row-actions button:first-child`;
  const trigger=forwardGroup?".forward-page-head .forward-row-actions button:first-child":rowButton;
  await wait(visible(trigger));await touch(trigger);
  const before=accepted;
  for(const [number,current]of selected.entries()){
    stage=context.stage+"-"+current.mode;
    await wait(visible("#terminalAuthResponse1"));
    if(jumped){
      await completeChallenge(context,"jump");
      if(number===0){
        await wait(visible("#sshHostTrustOnce"));
        assert.ok((await cdp.evaluate("document.querySelector('.ssh-host-trust-modal').textContent")).includes(fixture.fingerprint));
        await capture(stage+"-target-host-trust");await touch("#sshHostTrustOnce");
      }
      await wait(visible("#terminalAuthResponse1"));
    }
    await completeChallenge(context,"target");
  }
  const read=async()=>((await api("/api/connections")).data.find(row=>row.id===connection.id)?.forwards||[]);
  await wait(`!${visible(".terminal-auth-dialog")}&&[...document.querySelectorAll('[data-forward-id] .forward-row-actions button:first-child')].filter(e=>e.checkVisibility()).every(e=>!e.disabled)`);
  assert.equal(accepted,before+selected.length*(jumped?2:1));
  const state=await read();
  for(const current of selected){
    assert.equal(state.find(row=>row.id===current.id)?.status,"running");
    if(current.mode==="remote")await roundTrip(current.bind_port);
    else{
      device("forward","tcp:18126","tcp:"+current.bind_port);
      await roundTrip(18126,current.mode==="socks"?{type:1,host:"127.0.0.1",port:fixture.echoPort}:undefined);
      if(current.mode==="socks")await roundTrip(18126,{type:3,host:"localhost",port:fixture.echoPort});
      device("forward","--remove","tcp:18126");
    }
  }
  assert.equal(await cdp.evaluate("document.documentElement.scrollWidth>innerWidth+1"),false);
  assert.ok(!(await cdp.evaluate("JSON.stringify(localStorage)")).includes(otp));
  await hideKeyboard();
  await wait(`${JSON.stringify(selected.map(current=>current.id))}.every(id=>
    document.querySelector('[data-forward-id="'+id+'"] .forward-state.running'))`);
  await cdp.evaluate(`document.querySelector('[data-forward-id="${rule.id}"]')
    .scrollIntoView({block:'start',behavior:'instant'});true`);
  stage=context.stage;await capture(stage+"-forward-running");
  if(forwardRestart){
    cdp.close();device("shell","am","force-stop","com.zmide.terma");
    device("shell","am","start","-n","com.zmide.terma/.MainActivity");
    cdp=await openDevTools();
    let stopped=false;
    for(let attempt=0;attempt<60;attempt++){
      if((await read()).every(row=>row.status==="stopped"&&row.restore===0)){stopped=true;break;}
      await delay(200);
    }
    assert.equal(stopped,true,"Unattended restore must stop at a fresh interactive challenge");
    assert.equal(accepted,before+selected.length*(jumped?2:1));
    assert.equal(await cdp.evaluate(visible(".terminal-auth-dialog")),false);
    await openConnection(context.size,"forwards");
    await capture(stage+"-unattended-restore-stopped");
  }else if(forwardGroup)await touch(trigger);
  else await touch(rowButton);
  assert.ok((await read()).every(row=>row.status==="stopped"&&row.restore===0));
  await touch(trigger);await wait(visible("#terminalAuthCancel"));
  const clientId=await cdp.evaluate("Number(document.querySelector('.terminal-auth-dialog strong').textContent.split('#')[1])");
  await hideKeyboard();await capture(stage+"-forward-cancel");await touch("#terminalAuthCancel");
  await wait("!"+visible(".terminal-auth-dialog"));await delay(2000);
  assert.ok(closedClients.has(clientId));
  assert.ok((await read()).every(row=>row.status==="stopped"&&row.restore===0));
  assert.equal(accepted,before+selected.length*(jumped?2:1));
  assert.equal(await cdp.evaluate(visible("#connectionCredentialRepairPassword")),false);
  const close=await cdp.evaluate(visible(".mobile-workspace-tab.active .mobile-workspace-tab-close"))
    ?".mobile-workspace-tab.active .mobile-workspace-tab-close":".tab.active .tab-close";
  const owned=await cdp.evaluate(`(()=>{const button=document.querySelector(${JSON.stringify(close)});
    return {key:button?.dataset.tabKey,title:button?.closest('.mobile-workspace-tab,.tab')?.textContent};})()`);
  assert.ok(owned.key&&owned.title.includes(prefix));await touch(close);
  if(await cdp.evaluate(visible("#workspaceCloseTabsConfirm")))await touch("#workspaceCloseTabsConfirm");
  console.log("PASS APK "+(forwardGroup?"group local/remote/SOCKS":rule.mode)+" forwarding "+(jumped?"jump and target ":"")
    +"MFA, real traffic"+(forwardRestart?", unattended cold restore":"")+" and cancel "+context.stage);
  return cdp;
}
async function main() {
  fixture=await createRuntimeFixture({authenticate,execute:(source,channel)=>{
    if(!batch||source!==batchSource)return false;
    batchExecutions++;channel.write(prefix+" 中文\n");channel.exit(0);channel.end();return true;
  }});
  try {
    stage="setup runtime preferences";
    cdp=await openDevTools();
    storage=await cdp.evaluate("Object.fromEntries(Object.entries(localStorage))");
    language=(await api("/api/runtime-settings")).data.language;
    if(batch)for(const log of (await api("/api/logs")).data.batch)originalBatchLogs.add(log.path);
    if(jumped){
      jumpFixture=await createRuntimeFixture({authenticate,forwardTargets:[fixture.sshPort]});
      const savedJump=await api("/api/connections","POST",{name:prefix+"_JUMP",group_name:"Android checks",
        ssh_host:"10.0.2.2",ssh_port:jumpFixture.sshPort,ssh_user:"tester",auth_type:"password",
        ssh_password:password,x11_mode:"off",ssh_agent_mode:"off",connect_timeout_seconds:5});
      assert.equal(savedJump.status,201);jumpConnection=savedJump.data;
    }
    const connectionInput={name:prefix,group_name:"Android checks",
      ssh_host:jumped?"127.0.0.1":"10.0.2.2",ssh_port:fixture.sshPort,ssh_user:"tester",auth_type:"password",
      ...(jumped?{jump_connection_id:jumpConnection.id}:{}),
      ssh_password:password,x11_mode:"off",ssh_agent_mode:"off",connect_timeout_seconds:5};
    stage="setup target connection";
    const saved=await api("/api/connections","POST",connectionInput);
    assert.equal(saved.status,201); connection={...connectionInput,...saved.data};
    if(forwarding)for(const mode of ["local","remote","socks"]){
      stage="setup "+mode+" forwarding rule";
      const bindPort=mode==="remote"?await unusedPort():mode==="local"?27359:27360;
      const row={mode,bind_host:"127.0.0.1",bind_port:bindPort,target_host:mode==="remote"?"10.0.2.2":"127.0.0.1",
        target_port:fixture.echoPort,service_name:mode};
      const savedRule=await api(`/api/connections/${connection.id}/forwards`,"POST",row);
      assert.equal(savedRule.status,201);forwardRules.push({...row,id:savedRule.data.id});
    }
    if(batch){
      const second=await api("/api/connections","POST",{...connectionInput,name:prefix+"_SECOND"});
      assert.equal(second.status,201);secondConnection={...connectionInput,name:prefix+"_SECOND",...second.data};
    }
    stage="setup host trust";
    const preflight=await api("/api/ssh/preflight","POST",{connection_id:connection.id,terminal:true});
    const trustedFixture=jumped?jumpFixture:fixture;
    assert.equal(preflight.status,409); assert.equal(preflight.data.challenge.fingerprint,trustedFixture.fingerprint);
    assert.equal((await api("/api/ssh/host-trust","POST",{token:preflight.data.challenge.token,mode:"persist"})).status,200);
    trustId=(await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts
      .find(item=>item.host==="10.0.2.2"&&item.port===trustedFixture.sshPort)?.id;
    assert.ok(trustId);
    stage="setup display matrix";
    cdp=await runWebUiMatrix(cdp,forwarding?checkForward:batch?checkBatch:check);
  } catch(error) {
    try{await capture("failure");}catch{}
    console.error("Authentication steps (no response values):",JSON.stringify(authenticationTrace));
    throw new Error((stage||"setup")+": "+error.message,{cause:error});
  } finally {
    try {
      fixture.disconnect();jumpFixture?.disconnect(); await delay(400);
      cdp?.close(); cdp=await openDevTools();
      if(batch){
        for(const log of (await api("/api/logs")).data.batch.filter(log=>!originalBatchLogs.has(log.path))){
          const read=await api("/api/logs/read?path="+encodeURIComponent(log.path));
          if(read.status===200&&JSON.stringify(read.data).includes(prefix))batchLogs.add(log.path);
        }
        // Only log paths received from this check's own batch owner are removed.
        for(const path of batchLogs){
          const read=await api("/api/logs/read?path="+encodeURIComponent(path));
          assert.equal(read.status,200);
          assert.ok(JSON.stringify(read.data).includes(prefix));
          assert.ok(!JSON.stringify(read.data).includes(otp)&&!JSON.stringify(read.data).includes(recovery));
        }
        if(batchLogs.size)assert.deepEqual((await api("/api/logs/delete","POST",{paths:[...batchLogs]})).data.errors,[]);
        if(secondConnection)assert.equal((await api("/api/connections/"+secondConnection.id,"DELETE")).status,200);
      }
      if(connection) {
        const logs=(await api("/api/logs")).data.connections.find(item=>item.id===connection.id)?.logs||[];
        for(const log of logs){
          const read=await api("/api/logs/read?path="+encodeURIComponent(log.path));
          assert.equal(read.status,200);
          const text=JSON.stringify(read.data);
          assert.ok(!text.includes(otp)&&!text.includes(recovery),"Authentication response leaked into a terminal log");
        }
        if(logs.length)assert.deepEqual((await api("/api/logs/delete","POST",{paths:logs.map(item=>item.path)})).data.errors,[]);
        assert.equal((await api("/api/connections/"+connection.id,"DELETE")).status,200);
      }
      if(jumpConnection)assert.equal((await api("/api/connections/"+jumpConnection.id,"DELETE")).status,200);
      if(trustId)assert.equal((await api("/api/ssh/trusted-hosts","DELETE",{id:trustId})).status,200);
      if(language)await api("/api/runtime-settings","PUT",{language});
      cdp.close();
      device("shell","wm","size",size.match(/Override size: (\d+x\d+)/)?.[1]||"reset");
      device("shell","cmd","uimode","night",night.match(/Night mode: (\w+)/)?.[1]||"auto");
      device("shell","cmd","locale","set-app-locales","com.zmide.terma","--user","0","--locales",
        locales.match(/\[([^\]]*)\]/)?.[1]||"");
      await delay(1000); cdp=await openDevTools();
      if(storage){await cdp.evaluate(`localStorage.clear();Object.entries(${JSON.stringify(storage)}).forEach(([k,v])=>localStorage.setItem(k,v));true`);await cdp.command("Page.reload");}
      console.log("PASS APK interactive authentication fixture, logs, trust and preferences cleaned");
    } finally {
      cdp?.close();fixture.close();jumpFixture?.close();
      if(device("forward","--list").includes("tcp:18125"))device("forward","--remove","tcp:18125");
      if(forwarding&&device("forward","--list").includes("tcp:18126"))device("forward","--remove","tcp:18126");
    }
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
