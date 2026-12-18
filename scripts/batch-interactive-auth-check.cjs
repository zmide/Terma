"use strict";
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {PassThrough} = require("node:stream");
const fs = require("node:fs"), vm = require("node:vm");
const ts = require("typescript-legacy");
const websocket = require("../dist/websocket");
const {authenticationError} = require("../dist/services/ssh-interactive-auth-service");
const tick = () => new Promise(resolve => setImmediate(resolve));
const until = async predicate => {
  for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}
  assert.fail("Batch authentication did not settle");
};

class Socket extends EventEmitter {
  writableLength=0; frames=[]; destroyed=false;
  setNoDelay(){}
  write(value){this.frames.push(Buffer.from(value));return true;}
  end(value){if(value)this.write(value);this.destroy();}
  destroy(){if(this.destroyed)return;this.destroyed=true;this.emit("close");}
  message(value,opcode=1){
    const data=Buffer.from(JSON.stringify(value)), mask=Buffer.from([1,2,3,4]);
    const header=data.length<126?Buffer.from([0x80|opcode,0x80|data.length])
      :Buffer.from([0x80|opcode,0xfe,data.length>>8,data.length&255]);
    this.emit("data",Buffer.concat([header,mask,Buffer.from(data.map((v,i)=>v^mask[i%4]))]));
  }
  packets(){return this.frames.slice(1).filter(frame=>(frame[0]&15)===1).map(frame=>{
    const offset=(frame[1]&127)===126?4:2;return JSON.parse(frame.subarray(offset).toString());
  });}
}
const request={headers:{upgrade:"websocket","sec-websocket-version":"13",
  "sec-websocket-key":"dGhlIHNhbXBsZSBub25jZQ=="}};
const challenge={name:"Code",instructions:"",prompts:[{prompt:"Code",echo:false}]};
let commands=0,closed=0,logs=[],timers=[],children=[];
function spawnCommand(_connection,_command,options){
  const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
  let ended=false;
  child.kill=()=>{if(ended)return;ended=true;closed++;child.emit("close",null);};
  options.signal.addEventListener("abort",()=>{if(!child.ready)child.kill();});
  children.push(child);
  queueMicrotask(async()=>{
    try{
      const answer=await options.authenticate(challenge);
      if(options.signal.aborted)return;
      if(!answer)throw authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED");
      assert.deepEqual(Array.from(answer),["synthetic-code"]);
      child.ready=true;commands++;child.emit("spawn");
      child.stdout.emit("data",Buffer.from("command-output\n"));
      if(!child.hold)setTimeout(()=>{if(!ended){ended=true;closed++;child.emit("close",0);}},30);
    }catch(error){if(!ended){child.emit("error",error);child.kill();}}
  });
  return child;
}
const loaded={exports:{}};
const stubs={
  "./config":{DATA_DIR:"/isolated",SSH_BIN:"unused"},
  "./db":{getConnection:id=>({id,name:"Fixture "+id})},
  "./ssh":{effectiveExtraArgs:()=>[],securePrivateKeyPermissions(){}},
  "./logs":{appendBatchCommandLog:(_file,text)=>logs.push(text),appendSystemLog(){},
    createBatchCommandLog:()=>({fullPath:"/isolated/logs/batch-owned.log",label:"owned"}),
    flushBatchCommandLog:async()=>{}},
  "./notifications":{notifyEvent(){}},
  "./ssh2-client":{shouldUseBuiltinSsh:()=>true,spawnPasswordCommand:spawnCommand},
  "./ssh-host-trust":{systemHostKeyArgs:()=>[]},
  "./ssh-connection":{}
};
vm.runInNewContext(fs.readFileSync(require.resolve("../dist/commands"),"utf8"),{
  module:loaded,exports:loaded.exports,Buffer,Set,console,
  setTimeout:(callback,ms)=>{
    if(ms===10000||ms===5000){const timer={callback,ms,unref(){}};timers.push(timer);return timer;}
    return setTimeout(callback,ms);
  },clearTimeout:timer=>{
    if(timers.includes(timer))timer.cancelled=true;else clearTimeout(timer);
  },
  require:name=>Object.hasOwn(stubs,name)?stubs[name]
    :name==="./websocket"?websocket:name.startsWith(".")?require("../dist/"+name):require(name)
});
const upgrade=loaded.exports.handleBatchCommandUpgrade;
function open(ids=[1,2]){
  const socket=new Socket();upgrade(request,socket);socket.message({ids,command:"true",timeout_ms:5000});return socket;
}
const prompt=socket=>socket.packets().filter(value=>value.type==="terminal-auth"&&value.state==="challenge").at(-1);
async function reply(socket,expectedId,cancel=false){
  await until(()=>prompt(socket)?.connection_id===expectedId);
  const packet=prompt(socket);
  socket.message({type:"terminal-auth-reply",id:packet.id,connection_id:expectedId,
    ...(cancel?{cancel:true}:{answers:["synthetic-code"]})});
  return packet;
}
async function checkProtocol(){
  const success=open();
  await until(()=>prompt(success));
  assert.equal(commands,0);
  assert.equal(timers.filter(t=>t.ms===5000).length,0,"Command timeout cannot run while awaiting OTP");
  const first=prompt(success);
  success.message({type:"terminal-auth-reply",id:first.id,connection_id:2,answers:["synthetic-code"]});
  await tick();assert.equal(commands,0,"A different target cannot consume this challenge");
  await reply(success,1);
  await until(()=>prompt(success)?.connection_id===2);
  success.message({type:"terminal-auth-reply",id:first.id,connection_id:2,answers:["synthetic-code"]});
  await tick();assert.equal(commands,1,"A completed target's old challenge cannot authenticate the next target");
  await reply(success,2);await until(()=>success.destroyed);
  assert.equal(success.packets().find(v=>v.type==="done").ok,2);
  assert.ok(!JSON.stringify(logs).includes("synthetic-code"),"OTP cannot enter command logs");
  assert.ok(!JSON.stringify(success.packets().filter(v=>v.type==="data")).includes("synthetic-code"));

  const cancel=open([3,4]);await reply(cancel,3,true);await reply(cancel,4);
  await until(()=>cancel.destroyed);
  assert.equal(cancel.packets().find(v=>v.type==="done").failed,1);
  assert.equal(cancel.packets().find(v=>v.type==="done").ok,1,"Cancelling one target must preserve the rest of the batch");

  const stopped=open([5,6,7,8]);await until(()=>prompt(stopped));
  const before=commands,previousChildren=children.length;
  stopped.destroy();await tick();
  assert.equal(commands,before);assert.equal(children.length,previousChildren,
    "Closing a batch must abort its current handshake and discard queued targets");
  assert.ok(closed>=5);
  const timeout=open([9]);await until(()=>prompt(timeout));children.at(-1).hold=true;
  await reply(timeout,9);await until(()=>commands===before+1);
  timers.filter(t=>t.ms===5000&&!t.cancelled).at(-1).callback();
  await until(()=>timeout.destroyed);
  assert.equal(timeout.packets().find(v=>v.type==="exit").error_code,"batch_command_timeout");
  for(const value of [{ids:[0],command:"true"},{ids:["1"],command:"true"},{ids:Array(257).fill(1),command:"true"},
    {ids:[1],command:"bad\0command"},{ids:{},command:"true"}]){
    const invalid=new Socket();upgrade(request,invalid);invalid.message(value);await until(()=>invalid.destroyed);
    assert.equal(invalid.packets().find(v=>v.type==="error").error_code,"batch_websocket_invalid");
  }
  const denied=new Socket();upgrade(request,denied,()=>{throw Object.assign(new Error("denied"),{code:"QUICK_CONNECTION_AUTH_REQUIRED"});});
  denied.message({ids:[10],command:"true"});await until(()=>denied.destroyed);
  assert.equal(denied.packets().find(v=>v.type==="error").error_code,"quick_connection_auth_required");
  const duplicate=open([11]);await until(()=>prompt(duplicate));
  duplicate.message({ids:[11],command:"must-not-run"});await until(()=>duplicate.destroyed);
  const binary=new Socket();upgrade(request,binary);binary.message({ids:[12],command:"true"},2);
  assert.equal(binary.destroyed,true);
  const pending=new Socket();upgrade(request,pending);timers.filter(t=>t.ms===10000&&!t.cancelled).at(-1).callback();
  assert.equal(pending.destroyed,true,"An idle upgraded socket needs a bounded first-packet wait");
  const owners=Array.from({length:33},()=>{const socket=new Socket();upgrade(request,socket);return socket;});
  assert.ok(owners.slice(0,32).every(s=>!s.destroyed));assert.equal(owners[32].destroyed,true);
  owners.forEach(socket=>socket.destroy());
  const recovered=new Socket();upgrade(request,recovered);assert.equal(recovered.destroyed,false);
  recovered.writableLength=1024*1024+1;recovered.message({ids:[13],command:"true"});
  await until(()=>recovered.destroyed);
}

async function checkFrontend(){
  let resolvePrompt,hostSignal,active=true,valid=true,frames=[];
  const promptModule={promptTerminalAuthentication:()=>({
    promise:new Promise(resolve=>{resolvePrompt=resolve;}),dispose:()=>resolvePrompt(null)
  })};
  function frontend(file,require){
    const loaded={exports:{}};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,"utf8"),{
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    }).outputText,{exports:loaded.exports,require,AbortController});return loaded.exports;
  }
  const shared=frontend("frontend/src/features/terminal/ssh-authentication-controller.ts",()=>promptModule);
  const {createBatchAuthentication}=frontend("frontend/src/features/batch/batch-authentication.ts",()=>shared);
  const run={running:true,results:{1:{name:"one",ok:null},2:{name:"two",ok:null}}};
  const owner=createBatchAuthentication({confirmHost:(_challenge,signal)=>{
    hostSignal=signal;return new Promise(resolve=>{resolvePrompt=resolve;});
  }},{valid:()=>valid,active:()=>active},()=>run,value=>frames.push(value));
  const packet={type:"terminal-auth",state:"challenge",id:"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"};
  assert.equal(owner.handle({...packet,connection_id:99}),true);assert.equal(resolvePrompt,undefined);
  owner.handle({...packet,connection_id:1});resolvePrompt(["synthetic-code"]);await tick();
  assert.equal(frames[0].connection_id,1);assert.deepEqual(frames[0].answers,["synthetic-code"]);
  owner.handle({...packet,connection_id:1});const stale=resolvePrompt;
  owner.clear(1);stale(["discard"]);await tick();assert.equal(frames.length,1);
  owner.handle({...packet,type:"terminal-host-trust",challenge:{},connection_id:2});
  await tick();owner.clear();assert.equal(hostSignal.aborted,true);
  resolvePrompt("persist");await tick();assert.equal(frames.length,1);
  active=false;owner.handle({...packet,connection_id:2});assert.equal(frames.at(-1).cancel,true);
  active=true;valid=false;owner.handle({...packet,connection_id:1});assert.equal(frames.at(-1).cancel,true);
  assert.equal(owner.handle({type:"data",id:1,data:"command output"}),false);
}
(async()=>{
  await checkProtocol();await checkFrontend();
  console.log("PASS batch MFA ownership, serial prompts with parallel commands, replay, cancellation, timeout, quota, packet bounds and secret isolation");
})().catch(error=>{console.error(error);process.exitCode=1;});
