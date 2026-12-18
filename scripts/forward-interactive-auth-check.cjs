"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), vm = require("node:vm"), path = require("node:path");
const {EventEmitter} = require("node:events");
const {loadFrontendService} = require("./frontend-service-test-helper");
const owners = require("../dist/services/forward-start-service");
const {authenticationError} = require("../dist/services/ssh-interactive-auth-service");
const tick = () => new Promise(resolve => setImmediate(resolve));
const challenge = {name:"Verification", instructions:"", prompts:[{prompt:"Code",echo:false}]};

function functionSource(file, name) {
  const source=fs.readFileSync(file,"utf8");
  const start=source.search(new RegExp(`^(?:async )?function ${name}\\(`,"m"));
  assert.ok(start>=0,name);
  const next=source.slice(start+1).search(/^(?:async )?function \w+\(/m);
  return source.slice(start,next<0?source.length:start+1+next);
}

async function checkStartStop() {
  for(const scenario of ["queued","auth","committing","group","stop-all","success","declined","wrong-credentials"]) {
    const rows=[1,2].map(id=>({id,connection_id:10,mode:"remote",restore:0,status:"stopped"}));
    const managed=new Map(),events=[],attempts=[];
    let resume,signal,closes=0;
    const context=vm.createContext({
      ...owners,authenticationError,forwardOperations:new Map(),ssh2Forwards:managed,
      getForward:id=>({...rows.find(row=>row.id===Number(id))}),getConnection:id=>({id,name:"Fixture"}),
      connectionForwards:id=>rows.filter(row=>row.connection_id===Number(id)).map(row=>({...row})),
      all:()=>rows.filter(row=>row.restore||row.status!=="stopped").map(row=>({connection_id:row.connection_id})),
      run(sql,values) {
        const row=rows.find(row=>row.id===Number(values.at(-1)));assert.ok(row);
        if(sql.includes("status='stopped'"))Object.assign(row,{status:"stopped",restore:values[0]});
        else if(sql.includes("status='running'"))Object.assign(row,{status:"running",restore:1});
        else if(sql.includes("status='failed'"))Object.assign(row,{status:"failed"});
        else assert.fail(sql);
      },
      setRestoreConnection(){},clearIssue(){},now:()=>1,shouldUseBuiltinSsh:()=>true,
      isHostTrustError:()=>false,forwardNotifyLabel:()=>"Fixture",
      notifyIssue:value=>events.push(value),notifyRecovery:value=>events.push(value),
      diagnoseSshError:message=>({display:message}),
      async startPasswordForward(_connection,forward,options) {
        signal=options.signal;attempts.push(forward.id);
        if(scenario==="declined")throw authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED");
        if(scenario==="wrong-credentials")throw Object.assign(new Error("SSH authentication failed"),{code:"SSH_AUTHENTICATION_FAILED"});
        if(scenario!=="success"){
          await new Promise((resolve,reject)=>{
            resume=resolve;
            signal.addEventListener("abort",()=>{
              if(scenario==="committing")resolve();
              else reject(authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED"));
            },{once:true});
          });
        }
        return {close:async()=>{closes++;}};
      },
      stopPid:()=>assert.fail(),pidRunning:()=>false
    });
    const functions=["startForward","startForwardInternal","performStartForwardInternal","startConnectionForwards",
      "enqueueForwardOperation","stopForwardRuntime","stopForward","stopConnectionForwards","stopAllForwards"];
    vm.runInContext(functions.map(name=>functionSource("dist/ssh.js",name)).join("\n"),context);
    let queued;
    if(scenario==="queued"){
      queued=context.enqueueForwardOperation(1,()=>new Promise(resolve=>{resume=resolve;}));await tick();
    }
    const start=scenario==="group"?context.startConnectionForwards(10):context.startForward(1);
    const result=scenario==="success"?start:assert.rejects(start,{
      code:scenario==="wrong-credentials"?"SSH_AUTHENTICATION_FAILED":"SSH_INTERACTIVE_AUTH_CANCELLED"});
    await tick();
    if(scenario==="queued"){
      const stop=context.stopForward(1);resume();await queued;await stop;
    }else if(!["success","declined","wrong-credentials"].includes(scenario)){
      assert.equal(signal.aborted,false);
      if(scenario==="stop-all")await context.stopAllForwards();
      else await context.stopForward(1);
      assert.equal(signal.aborted,true);
    }
    await result;
    if(scenario==="success"){
      assert.equal(rows[0].status,"running");assert.equal(managed.size,1);
      owners.cancelForwardStarts();
      assert.equal(signal.aborted,false,"Committed listeners must no longer belong to login cancellation");
      await context.stopForward(1);assert.equal(closes,1);
    }else if(scenario==="wrong-credentials"){
      assert.equal(rows[0].status,"failed");assert.equal(events.length,1);
      await context.stopForward(1);
    }else{
      assert.ok(rows.every(row=>row.status==="stopped"&&row.restore===0));
      assert.equal(managed.size,0);assert.equal(events.length,0,"Cancel must neither notify an outage nor enable recovery");
      assert.equal(attempts.length,scenario==="queued"?0:1,"A cancelled group must not start its next rule");
      assert.equal(closes,scenario==="committing"?1:0);
    }
  }
}

async function checkRemotePendingClose() {
  const client=new EventEmitter();
  let answer;
  client.forwardIn=(_host,_port,callback)=>{answer=callback;};
  const loaded=vm.createContext({net:{},Error});
  vm.runInContext(functionSource("dist/ssh2-client.js","startRemoteForward"),loaded);
  const pending=loaded.startRemoteForward(client,{bind_host:"127.0.0.1",bind_port:12345},()=>{});
  const rejected=assert.rejects(pending,/connection closed while requesting/);
  client.emit("close");await rejected;
  answer(null);
  assert.equal(client.listenerCount("close"),0,"Pending remote-forward close listener must be released");
}

class Socket extends EventEmitter {
  writableLength=0;frames=[];destroyed=false;
  setNoDelay(){}
  write(value){this.frames.push(Buffer.from(value));return true;}
  end(value){if(value)this.write(value);this.destroy();}
  destroy(){if(this.destroyed)return;this.destroyed=true;this.emit("close");}
  message(value,opcode=1) {
    const text=Buffer.from(JSON.stringify(value)),mask=Buffer.from([1,2,3,4]);
    const header=text.length<126?Buffer.from([0x80|opcode,0x80|text.length])
      :Buffer.from([0x80|opcode,0xfe,text.length>>8,text.length&255]);
    this.emit("data",Buffer.concat([header,mask,Buffer.from(text.map((v,i)=>v^mask[i%4]))]));
  }
  packets(){return this.frames.slice(1).filter(frame=>(frame[0]&15)===1).map(frame=>{
    const offset=(frame[1]&127)===126?4:2;return JSON.parse(frame.subarray(offset).toString());
  });}
}

async function checkOwnerProtocol() {
  const loaded={exports:{}},request={headers:{upgrade:"websocket","sec-websocket-version":"13",
    "sec-websocket-key":"dGhlIHNhbXBsZSBub25jZQ=="}};
  let start,calls,signal,completed,failed;
  vm.runInNewContext(fs.readFileSync("dist/forward-start.js","utf8"),{
    exports:loaded.exports,
    require:name=>name==="./db"?{getForward:id=>({id,connection_id:10})}
      :name==="./ssh"?{startForward:(...args)=>start(...args),startConnectionForwards:(...args)=>start(...args)}
        :require(path.resolve("dist",name))
  });
  const open=(message,denied=false)=>{
    const socket=new Socket();
    loaded.exports.handleForwardStartUpgrade(request,socket,{
      authorize:id=>{if(denied)throw Object.assign(new Error("private diagnostic"),{code:"QUICK_CONNECTION_AUTH_REQUIRED"});
        assert.equal(id,10);return {id:10,name:"Fixture"};},
      completed:()=>completed++,failed:()=>failed++
    });
    socket.message(message);return socket;
  };
  for(const scenario of ["success","group","cancel","close","denied","duplicate","binary","backpressure"]) {
    calls=completed=failed=0;
    start=async(_id,options)=>{
      calls++;signal=options.signal;
      const answers=await options.authenticate(challenge);
      if(!answers)throw authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED");
      assert.equal(answers[0],"one-time");
    };
    const socket=open({type:"forward-start",...(scenario==="group"?{connectionId:10}:{forwardId:1})},scenario==="denied");
    await tick();
    if(scenario==="denied"){
      assert.equal(calls,0);assert.equal(socket.destroyed,true);
      assert.ok(!JSON.stringify(socket.packets()).includes("private diagnostic"));continue;
    }
    const prompt=socket.packets().find(value=>value.type==="terminal-auth");
    assert.ok(prompt);assert.equal(signal.aborted,false);
    socket.message({type:"terminal-auth-reply",id:"other-owner",answers:["ignored"]});
    await tick();assert.equal(completed,0);assert.equal(signal.aborted,false);
    if(["success","group","cancel"].includes(scenario)){
      socket.message({type:"terminal-auth-reply",id:prompt.id,
        ...(scenario==="cancel"?{cancel:true}:{answers:["one-time"]})});
    }else if(scenario==="close")socket.destroy();
    else if(scenario==="backpressure"){
      socket.writableLength=1024*1024+1;
      socket.message({type:"terminal-auth-reply",id:prompt.id,answers:["one-time"]});
    }else socket.message({type:"forward-start",forwardId:1},scenario==="binary"?2:1);
    await tick();
    assert.equal(socket.destroyed,true);assert.equal(calls,1);
    if(["success","group"].includes(scenario)){
      assert.equal(completed,1);assert.equal(failed,0);
      assert.ok(socket.packets().some(value=>value.type==="forward-started"&&value.result.ok));
      socket.message({type:"terminal-auth-reply",id:prompt.id,answers:["replay"]});
      assert.equal(completed,1);
    }else if(scenario!=="backpressure")assert.equal(failed,1);
  }
  for(const message of [
    {type:"forward-start",forwardId:0},{type:"forward-start",forwardId:-1},
    {type:"forward-start",forwardId:"1"},{type:"forward-start",forwardId:1,connectionId:10},
    {type:"forward-start",connectionId:10,bind_port:22},{type:"forward-start",forwardId:1,command:"injected"},
    {type:"forward-start",connectionId:10,quickToken:"not-supported"}
  ]){
    calls=0;const socket=open(message);await tick();assert.equal(calls,0);assert.equal(socket.destroyed,true);
  }
}

async function checkFrontendOwnership() {
  const cache=new Map(),operations=[];
  const transportPath=path.resolve("frontend/src/features/terminal/ssh-operation-transport.ts");
  cache.set(transportPath,{runSshOperation:(port,signal)=>new Promise((resolve,reject)=>{
    if(signal.aborted)return reject(new DOMException("closed","AbortError"));
    const attempt={port,signal,resolve,reject};operations.push(attempt);
    signal.addEventListener("abort",()=>reject(new DOMException("closed","AbortError")),{once:true});
  })});
  const {createForwardStartTransport}=loadFrontendService(
    "frontend/src/features/forwards/forward-start-transport.ts",{},cache);
  const events=new EventTarget(),delegated=[];
  let current={key:"owned"},live=true;
  const transport=createForwardStartTransport({
    api:async(...args)=>{delegated.push(args);return {ok:true};},
    owner:()=>current,alive:owner=>live&&owner===current,events,
    connections:()=>[{id:10,name:"Fixture",forwards:[{id:1}]}],socket:()=>assert.fail(),
    confirmHost:()=>assert.fail()
  });
  const first=transport.api("/api/forwards/1/start",{method:"POST"});
  const rejection=assert.rejects(first,{name:"AbortError"});
  assert.deepEqual(JSON.parse(JSON.stringify(operations[0].port.request)),{type:"forward-start",forwardId:1});
  transport.cancelOwner("other");assert.equal(operations[0].signal.aborted,false);
  transport.cancelOwner("owned");await rejection;
  operations[0].resolve({ok:true});await tick();
  const second=transport.api("/api/connections/10/start-forwards",{method:"POST"});
  const leaving=assert.rejects(second,{name:"AbortError"});events.dispatchEvent(new Event("pagehide"));await leaving;
  live=false;
  await assert.rejects(transport.api("/api/forwards/1/start",{method:"POST"}),{name:"AbortError"});
  live=true;
  const controller=new AbortController();controller.abort();
  await assert.rejects(transport.api("/api/forwards/1/start",{method:"POST",signal:controller.signal}),{name:"AbortError"});
  assert.equal(operations.length,2,"Closed owners must not open a socket");
  await transport.api("/api/forwards/1/stop",{method:"POST"});
  await transport.api("/api/forwards/1/start?unexpected=true",{method:"POST"});
  await transport.api("/api/forwards/1/start",{method:"GET"});
  assert.equal(delegated.length,3);
  await assert.rejects(transport.api("/api/forwards/999/start",{method:"POST"}));
  const {createWorkspaceTabRuntime}=loadFrontendService(
    "frontend/src/features/workspace/workspace-tab-runtime.ts",{window:{}});
  const released=[],tabs=[{key:"owned",kind:"forwards"},{key:"pinned",pinned:true}];
  const runtime=createWorkspaceTabRuntime(new Proxy({
    tabs:()=>tabs,releaseForward:key=>released.push(key),rememberClosed(){}
  },{get:(target,key)=>target[key]||(()=>{})}));
  const closing=runtime.closing(["owned","pinned","unrelated"]);
  assert.deepEqual([...closing.keys()],["owned"]);
  assert.deepEqual(released,["owned"],"Tab closure must invalidate only its own pending login");
}

(async()=>{
  await checkStartStop();await checkRemotePendingClose();await checkOwnerProtocol();await checkFrontendOwnership();
  console.log("PASS interactive forward ownership, queued/group/commit cancellation, stop-all, remote pending close, strict protocol and frontend lifetime");
})().catch(error=>{owners.cancelForwardStarts();console.error(error);process.exitCode=1;});
