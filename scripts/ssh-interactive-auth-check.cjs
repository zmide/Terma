"use strict";
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript-legacy");
const {bindSshInteractiveAuthentication} = require("../dist/services/ssh-interactive-auth-service");
const {createTerminalAuthentication} = require("../dist/services/terminal-authentication-service");
const tick = () => new Promise(resolve => setImmediate(resolve));

async function checkHostDialog() {
  const loaded={exports:{}};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(
    "frontend/src/features/settings/ssh-host-trust-dialog-service.ts","utf8"),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
  }).outputText,{exports:loaded.exports});
  let current,closed=0;
  const service=loaded.exports.createSshHostTrustDialogService({
    mount(values){current?.dismiss();current=values;},
    close(){closed++;current?.dismiss();current=undefined;}
  });
  const first=new AbortController(),second=new AbortController();
  const old=service.open({},first.signal);
  const live=service.open({host_label:"current"},second.signal);
  assert.equal(await old,null);first.abort();assert.equal(closed,0);
  current.finish("once");assert.equal(await live,"once");assert.equal(closed,1);
  const cancelled=service.open({},second.signal);second.abort();
  assert.equal(await cancelled,null);assert.equal(closed,2);
  assert.equal(await service.open({},second.signal),null);
  assert.equal(current,undefined,"An already cancelled socket must not mount a host dialog");
}

async function checkTransport() {
  const source = fs.readFileSync("frontend/src/features/terminal/terminal-transport-service.ts","utf8");
  for (const scenario of ["answer","cancel","password-failure","replaced",
    "host-answer","host-cancel","host-close","host-replaced"]) {
    let resolvePrompt, hostSignal, input, tracked=0, broadcast=0, reconnected=0, repaired=0;
    const loaded={exports:{}};
    const promptModule = {promptTerminalAuthentication:() => ({
      promise:new Promise(resolve=>{resolvePrompt=resolve;}),dispose:()=>resolvePrompt(null)
    })};
    const controller = {exports:{}};
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(
      "frontend/src/features/terminal/ssh-authentication-controller.ts","utf8"), {
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    }).outputText,{exports:controller.exports,AbortController,require:()=>promptModule});
    vm.runInNewContext(ts.transpileModule(source,{
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    }).outputText,{
      exports:loaded.exports,queueMicrotask,Uint8Array,ArrayBuffer,AbortController,
      require:name => name.includes("installed-services") ? {terminalServices:{}} : controller.exports
    });
    const listeners={},frames=[],outputs=[];
    const socket={readyState:1,send:value=>frames.push(value),
      addEventListener:(name,callback)=>{listeners[name]=callback;},removeEventListener(){}};
    const session={socket,connectionAttempt:1,term:{
      onData:callback=>{input=callback;return {dispose(){}};},onResize:()=>({dispose(){}})
    }};
    const port=new Proxy({
      openState:1,isCurrent:()=>true,tr:key=>key,
      confirmHost:(_challenge,signal)=>{hostSignal=signal;return new Promise(resolve=>{resolvePrompt=resolve;});},
      queueOutput:(_session,value)=>outputs.push(value),supportsReconnect:()=>true,
      scheduleReconnect:()=>reconnected++,repairCredentials:()=>repaired++,
      takeZmodemInput:(_session,value)=>value,transformInput:(_key,value)=>value,
      trackCommand:()=>tracked++,broadcastInput:()=>{broadcast++;return false;}
    },{get:(target,key)=>target[key]||(()=>{})});
    const service=loaded.exports.createTerminalTransportService(port);
    const binding=service.bind({id:1,name:"Synthetic"},"terminal-1",session,socket,1);
    const control=message=>listeners.message({data:"\0TERMA:"+JSON.stringify(message)});
    if(scenario.startsWith("host-")){
      control({type:"terminal-host-trust",state:"challenge",
        id:"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",challenge:{host_label:"synthetic"}});
      await tick();
      input("blocked-before-trust");
      assert.equal(tracked,0);assert.equal(broadcast,0);assert.equal(frames.length,0);
      if(scenario==="host-replaced"||scenario==="host-close"){
        if(scenario==="host-close")listeners.close();else binding.dispose();
        assert.equal(hostSignal.aborted,true);
        resolvePrompt("persist");await tick();assert.equal(frames.length,0);
        assert.equal(reconnected,0);assert.equal(repaired,0);
      }else{
        resolvePrompt(scenario==="host-answer"?"once":null);await tick();
        const reply=JSON.parse(frames[0]);
        assert.equal(reply.type,"terminal-host-trust-reply");
        assert.equal(reply.id,"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
        if(scenario==="host-answer")assert.equal(reply.mode,"once");
        else{assert.equal(reply.cancel,true);listeners.close();await tick();
          assert.equal(reconnected,0);assert.equal(repaired,0);}
      }
    }else if(scenario==="password-failure"){
      session.authenticationFailed=true;listeners.close();await tick();
      assert.equal(repaired,1,"Ordinary credential failure must retain its repair entry");
    } else {
      control({type:"terminal-auth",state:"challenge",id:"synthetic"});
      input("pre-auth-keystrokes");
      assert.equal(tracked,0);assert.equal(broadcast,0);assert.equal(frames.length,0);
      if(scenario==="replaced"){
        binding.dispose();resolvePrompt(["discarded-secret"]);await tick();
        assert.equal(frames.length,0,"An old terminal must never reply through its replacement");
      } else {
        resolvePrompt(scenario==="answer"?["one-time-secret"]:null);await tick();
        const reply=JSON.parse(frames[0]);
        assert.equal(reply.type,"terminal-auth-reply");
        assert.equal(tracked,0);assert.equal(broadcast,0);
        assert.ok(!outputs.join("").includes("one-time-secret"));
        if(scenario==="cancel"){
          listeners.close();await tick();assert.equal(reconnected,0);assert.equal(repaired,0);
        }
      }
    }
    binding.dispose();
  }
}

async function checkSftpTransport() {
  const source=fs.readFileSync("frontend/src/features/files/sftp/connection-transport.ts","utf8");
  for(const scenario of ["success","cancel","abort","closed","timeout","server-error","invalid"]) {
    let reply,disposed=0;
    class Socket extends EventTarget {
      frames=[];closed=false;
      send(value){this.frames.push(JSON.parse(value));}
      close(){this.closed=true;this.dispatchEvent(new Event("close"));}
      emit(value){this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(value)}));}
    }
    const socket=new Socket(),loaded={exports:{}},timers=new Map();
    const errorFromPayload=value=>Object.assign(new Error("localized fixture error"),{code:value.code});
    const transport={exports:{}};
    const context={DOMException,AbortController,
      setTimeout(callback,ms){const key={};timers.set(key,{callback,ms});return key;},
      clearTimeout:key=>timers.delete(key),
      require:name=>name.includes("public-errors")?{apiErrorFromPayload:errorFromPayload}:{
        createSshAuthenticationController:port=>({
          cancelled:false,dispose(){disposed++;},
          handle(value){if(value.type!=="terminal-auth")return false;port.waiting();
            reply=answers=>port.send(answers===null?{cancel:true}:{answers});return true;}
        })
      }
    };
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(
      "frontend/src/features/terminal/ssh-operation-transport.ts","utf8"),{
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    }).outputText,{...context,exports:transport.exports});
    vm.runInNewContext(ts.transpileModule(source,{
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    }).outputText,{exports:loaded.exports,require:()=>transport.exports
    });
    const controller=new AbortController();
    const connect=loaded.exports.createSftpConnectTransport({
      socket:()=>socket,name:()=>"fixture",quickToken:()=>"owned-quick-token",confirmHost:async()=>"once"
    });
    const promise=connect(-7,controller.signal);
    const expected={cancel:"SSH_INTERACTIVE_AUTH_CANCELLED",abort:"AbortError",closed:"SSH_CONNECTION_CLOSED",
      timeout:"SSH_INTERACTIVE_AUTH_TIMEOUT","server-error":"SSH_AUTHENTICATION_FAILED",invalid:"SSH_CONNECTION_CLOSED"};
    const result=scenario==="success"?promise:assert.rejects(promise,error=>
      (scenario==="abort"?error.name:error.code)===expected[scenario]);
    socket.dispatchEvent(new Event("open"));
    assert.equal(socket.frames[0].quickToken,"owned-quick-token");
    socket.emit({type:"terminal-auth"});
    assert.ok([...timers.values()].some(timer=>timer.ms===120000),"Prompt must replace the short connection timer");
    if(scenario==="success"){
      reply(["one-use-response"]);socket.emit({type:"sftp-connected",result:{connected:true}});
      assert.equal((await result).connected,true);
    }else{
      if(scenario==="cancel")reply(null);
      if(scenario==="abort")controller.abort();
      if(scenario==="closed")socket.close();
      if(scenario==="timeout")[...timers.values()][0].callback();
      if(scenario==="server-error")socket.emit({type:"sftp-error",code:"SSH_AUTHENTICATION_FAILED"});
      if(scenario==="invalid")socket.emit([]);
      await result;
    }
    assert.equal(socket.closed,true);assert.equal(disposed,1);assert.equal(timers.size,0);
    const count=socket.frames.length;
    reply(["late-response"]);socket.emit({type:"sftp-connected",result:{connected:true}});
    assert.equal(socket.frames.length,count,"Closed SFTP login must discard late replies");
  }
}

async function checkSftpOwner() {
  const websocket=require("../dist/websocket"),loaded={exports:{}};
  let connect;
  vm.runInNewContext(fs.readFileSync(require.resolve("../dist/sftp-connect"),"utf8"),{
    exports:loaded.exports,Buffer,setTimeout,clearTimeout,
    require:name=>name==="./sftp-session"?{connectSftpSession:(...args)=>connect(...args)}
      :name==="./websocket"?websocket:require("../dist/"+name)
  });
  class Socket extends EventEmitter {
    writableLength=0;frames=[];destroyed=false;
    setNoDelay(){}
    write(value){this.frames.push(Buffer.from(value));return true;}
    end(value){if(value)this.write(value);this.destroy();}
    destroy(){if(this.destroyed)return;this.destroyed=true;this.emit("close");}
    message(value){
      const text=Buffer.from(JSON.stringify(value)),mask=Buffer.from([1,2,3,4]);
      assert.ok(text.length<126);
      this.emit("data",Buffer.concat([Buffer.from([0x81,0x80|text.length]),mask,
        Buffer.from(text.map((byte,index)=>byte^mask[index%4]))]));
    }
    packets(){return this.frames.slice(1).filter(frame=>(frame[0]&15)===1).map(frame=>{
      const offset=(frame[1]&127)===126?4:2;return JSON.parse(frame.subarray(offset).toString());
    });}
  }
  const request={method:"GET",headers:{upgrade:"websocket",connection:"Upgrade",
    "sec-websocket-version":"13","sec-websocket-key":"dGhlIHNhbXBsZSBub25jZQ=="}};
  for(const scenario of ["success","invalid","denied","cancel","duplicate"]) {
    let signal,connectionId,calls=0;
    connect=async(id,options)=>{
      connectionId=id;signal=options.signal;calls++;
      if(scenario==="success")return {connected:true};
      return options.authenticate({name:"fixture",instructions:"",prompts:[{prompt:"Code",echo:false}]});
    };
    const socket=new Socket();
    loaded.exports.handleSftpConnectUpgrade(request,socket,(id,token)=>{
      if(scenario==="denied")throw Object.assign(new Error("private server diagnostic"),{code:"QUICK_CONNECTION_AUTH_REQUIRED"});
      assert.equal(token,"owned-token");return {id};
    });
    socket.message(scenario==="invalid"?{type:"sftp-connect",connectionId:0}
      :{type:"sftp-connect",connectionId:-8,quickToken:"owned-token"});
    await tick();
    if(scenario==="cancel"||scenario==="duplicate"){
      assert.equal(calls,1);assert.equal(signal.aborted,false);
      const prompt=socket.packets().find(value=>value.type==="terminal-auth");
      assert.ok(prompt);
      socket.message({type:"terminal-auth-reply",id:"wrong-owner",answers:["discard"]});
      await tick();assert.equal(signal.aborted,false);
      if(scenario==="duplicate")socket.message({type:"sftp-connect",connectionId:-8,quickToken:"owned-token"});
      else socket.destroy();
      await tick();assert.equal(signal.aborted,true);
    }else if(scenario==="success"){
      assert.equal(connectionId,-8);assert.equal(socket.packets()[0].result.connected,true);
    }else if(scenario==="denied"){
      assert.equal(calls,0);
      const packet=socket.packets()[0];
      assert.equal(packet.type,"sftp-error");assert.equal(packet.code,"QUICK_CONNECTION_AUTH_REQUIRED");
      assert.ok(!JSON.stringify(packet).includes("private server diagnostic"));
    }else assert.equal(calls,0);
    assert.equal(socket.destroyed,true);
  }
  const owners=Array.from({length:33},()=>{
    const socket=new Socket();
    loaded.exports.handleSftpConnectUpgrade(request,socket,()=>assert.fail("No connection was requested"));
    return socket;
  });
  assert.ok(owners.slice(0,32).every(socket=>!socket.destroyed));
  assert.equal(owners[32].destroyed,true,"Pending SFTP authentication owners must be bounded");
  owners.forEach(socket=>socket.destroy());
  const recovered=new Socket();
  loaded.exports.handleSftpConnectUpgrade(request,recovered,()=>assert.fail());
  assert.equal(recovered.destroyed,false,"Closing an owner must release its quota");recovered.destroy();
}

async function main() {
  const client = new EventEmitter(), secret = "synthetic-password";
  let error, responses, challenge;
  let dispose = bindSshInteractiveAuthentication(client, {ssh_password:secret}, {},
    value => {error = value;});
  client.emit("keyboard-interactive", "", "", "", [{prompt:"Password:", echo:false}], value => {responses = value;});
  await tick(); assert.deepEqual(responses, [secret]);
  responses = undefined;
  client.emit("keyboard-interactive", "", "", "", [{prompt:"Verification code:", echo:false}],
    value => {responses = value;});
  await tick();
  assert.equal(responses, undefined, "Never leak the saved password into an OTP prompt");
  assert.equal(error.code, "SSH_INTERACTIVE_AUTH_CANCELLED"); dispose();

  const frames = [], first = createTerminalAuthentication(value => frames.push(value));
  const second = createTerminalAuthentication(() => {});
  dispose = bindSshInteractiveAuthentication(client, {}, {authenticate: first.authenticate},
    value => {error = value;});
  error = undefined;
  client.emit("keyboard-interactive", "<img src=x onerror=alert(1)>", "Two steps\u0000", "",
    [{prompt:"Account",echo:true},{prompt:"Code",echo:false}], value => {responses = value;});
  assert.equal(first.waiting, true);
  challenge = frames[0]; assert.equal(challenge.instructions, "Two steps");
  first.reply({id:"wrong-session", answers:["alice","123456"]});
  second.reply({id:challenge.id, answers:["alice","123456"]});
  assert.equal(first.waiting, true);
  first.reply({id:challenge.id, answers:["alice","123456"]});
  await tick(); assert.deepEqual(responses, ["alice","123456"]);
  responses = undefined;
  first.reply({id:challenge.id, answers:["replay","replay"]});
  assert.equal(responses, undefined);
  client.emit("keyboard-interactive", "", "", "", [{prompt:"Recovery code",echo:false}], value => {responses=value;});
  first.reply({id:frames[1].id, answers:["x".repeat(4097)]});
  await tick(); assert.equal(error.code, "SSH_INTERACTIVE_AUTH_INVALID_REPLY");
  assert.equal(responses, undefined);
  dispose(); first.dispose(); second.dispose();

  const cancelled = createTerminalAuthentication(() => {});
  const pending = cancelled.authenticate({name:"",instructions:"",prompts:[{prompt:"code",echo:false}]});
  cancelled.dispose(); assert.equal(await pending, null); assert.equal(cancelled.signal.aborted, true);
  assert.equal(cancelled.waiting, false);
  const hostFrames=[], hostOwner=createTerminalAuthentication(value=>hostFrames.push(value));
  const confirmation=hostOwner.confirmHost({fingerprint:"synthetic"});
  const hostId=hostFrames[0].id;
  hostOwner.reply({type:"terminal-auth-reply",id:hostId,answers:["persist"]});
  assert.equal(hostOwner.waiting,true,"An OTP reply cannot confirm a host key");
  hostOwner.reply({type:"terminal-host-trust-reply",id:"wrong",mode:"persist"});
  assert.equal(hostOwner.waiting,true);
  hostOwner.reply({type:"terminal-host-trust-reply",id:hostId,mode:"once"});
  assert.equal(await confirmation,"once");
  const invalidHost=hostOwner.confirmHost({});
  const invalidRejection=assert.rejects(invalidHost,{code:"SSH_INTERACTIVE_AUTH_INVALID_REPLY"});
  hostOwner.reply({type:"terminal-host-trust-reply",id:hostFrames[1].id,mode:"anything"});
  await invalidRejection;
  const lostHost=hostOwner.confirmHost({});
  hostOwner.dispose();assert.equal(await lostHost,null);
  const oversized = new EventEmitter();
  bindSshInteractiveAuthentication(oversized, {}, {}, value => {error = value;});
  oversized.emit("keyboard-interactive", "", "", "", Array(9).fill({prompt:"x"}), () => assert.fail());
  assert.equal(error.code, "SSH_INTERACTIVE_AUTH_INVALID_CHALLENGE");

  for (const scenario of ["rounds", "total", "concurrent"]) {
    const bounded = new EventEmitter(), errors = [];
    let answers = 0;
    const detach = bindSshInteractiveAuthentication(bounded, {}, {
      authenticate: scenario === "concurrent" ? () => new Promise(() => {})
        : async challenge => challenge.prompts.map(() => "synthetic")
    }, value => errors.push(value.code));
    const count = scenario === "total" ? 8 : 1;
    const emit = () => bounded.emit("keyboard-interactive", "", "", "",
      Array.from({length:count}, () => ({prompt:"Code",echo:false})), () => answers++);
    const allowed = scenario === "rounds" ? 8 : scenario === "total" ? 4 : 1;
    for (let round = 0; round < allowed; round++) {emit(); await tick();}
    assert.equal(answers, scenario === "concurrent" ? 0 : allowed);
    emit(); await tick();
    assert.deepEqual(errors, ["SSH_INTERACTIVE_AUTH_INVALID_CHALLENGE"]);
    assert.equal(answers, scenario === "concurrent" ? 0 : allowed);
    detach();
  }

  // Exercise the production timeout without waiting two minutes, including
  // disposal and a late response; no production clock setting is exposed.
  let expire, cleared = 0, sent;
  const sandbox = {exports:{}, AbortController, Buffer,
    require:name => name.startsWith("node:") ? require(name)
      : require("../dist/services/ssh-interactive-auth-service"),
    setTimeout(callback, ms) {assert.equal(ms,120000);expire=callback;return {unref(){}};},
    clearTimeout() {cleared++;}
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../dist/services/terminal-authentication-service"),"utf8"),sandbox);
  const timed = sandbox.exports.createTerminalAuthentication(value => {sent=value;});
  const result = timed.authenticate({name:"",instructions:"",prompts:[{prompt:"code",echo:false}]});
  const rejection = assert.rejects(result,{code:"SSH_INTERACTIVE_AUTH_TIMEOUT"});
  expire(); await rejection;
  timed.reply({id:sent.id,answers:["late-secret"]});
  assert.equal(timed.waiting,false); assert.equal(cleared,1); timed.dispose();
  const broken = createTerminalAuthentication(() => {throw new Error("transport closed");});
  await assert.rejects(broken.authenticate({name:"",instructions:"",prompts:[{prompt:"code",echo:false}]}),
    {code:"SSH_INTERACTIVE_AUTH_CANCELLED"});
  assert.equal(broken.waiting,false); broken.dispose();
  await checkTransport();
  await checkSftpTransport();
  await checkSftpOwner();
  await checkHostDialog();
  console.log("PASS SSH/SFTP interactive limits, ownership quota, password compatibility, OTP privacy, session identity, replay, cancellation and timeout");
}
main().catch(error => {console.error(error); process.exitCode=1;});
