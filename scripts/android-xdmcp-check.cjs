"use strict";
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const path = require("node:path");
const policy = require("../dist/infrastructure/distribution-policy");
const service = require("../dist/services/android-xdmcp-service");
const {createTerminalAuthentication} = require("../dist/services/terminal-authentication-service");
const {handleAndroidXdmcpUpgrade} = require("../dist/android-xdmcp");
const {loadFrontendService} = require("./frontend-service-test-helper");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) {if (check()) return; await pause(10);}
  assert.fail("Android XDMCP owner did not settle");
}
const profile = {id:1, name:"Saved XDMCP", protocol:"xdmcp", host:"127.0.0.1", port:177,
  options:{ssh_connection_id:2, width:1280, height:1024}};
const connection = {id:2, name:"Saved SSH", ssh_host:"127.0.0.1", ssh_port:22, ssh_user:"fixture",
  password:"synthetic-secret"};

function fixture({confirmed = true, connected = true, connect, prepare, sessionStart, request} = {}) {
  const authentication = createTerminalAuthentication(() => {});
  let state = confirmed ? 1 : 0, requests = 0, contacts = 0, disposed = 0, destroyed = 0, ended = 0;
  let nativeClosed = 0, metadata, signal;
  const stages = [], id = "12233445-6677-8899-aabb-ccddeeff0011";
  const client = {end() {ended++;}, destroy() {destroyed++;}};
  const session = new EventEmitter();
  let stopped = false;
  session.start = () => {
    if (sessionStart) return sessionStart(session);
    if (connected) queueMicrotask(() => session.emit("connected"));
  };
  session.close = () => {if (!stopped) {stopped = true; session.emit("ended");}};
  const native = {
    requestXdmcp(value) {requests++; metadata = JSON.parse(value); return request?.() ?? id;},
    xdmcpStatus:() => state,
    prepareXdmcp() {if (prepare) return prepare(); state = 3; return true;},
    connectedXdmcp() {if (state !== 3) return false; state = 4; return true;},
    finishXdmcp(value) {assert.equal(value, id); nativeClosed++; state = 5;}
  };
  const port = {native:() => native, connect:async (saved, options) => {
    contacts++; assert.equal(saved, connection); signal = options.signal;
    assert.equal(options.authenticate, authentication.authenticate);
    assert.equal(options.confirmHost, authentication.confirmHost);
    if (connect) await connect(options);
    return client;
  }, authorize:(value, binding) => {
    assert.equal(value, id); assert.equal(binding, native); assert.equal(state, 3);
    return {dispose() {disposed++;}};
  }, session:(value, udp) => {assert.equal(value, client); assert.equal(udp, 177); return session;}};
  return {authentication, port, native, session, stages, get state() {return state;},
    setState:value => {state = value;},
    run:() => service.launchAndroidXdmcp(profile, connection, authentication, value => stages.push(value), port),
    stats:() => ({requests, contacts, disposed, destroyed, ended, nativeClosed, metadata, signal})};
}
async function checkOwners() {
  for (const change of [{protocol:"rdp"}, {host:"other"}, {port:0},
    {name:"bad\nvalue"}, {id:0}, {options:{...profile.options, ssh_connection_id:3}}]) {
    const value = fixture();
    await assert.rejects(service.launchAndroidXdmcp({...profile, ...change}, connection, value.authentication,
      () => assert.fail(), value.port), {publicCode:"android_xdmcp_invalid"});
    assert.equal(value.stats().requests, 0);
    value.authentication.dispose();
  }
  for (const change of [{mode:"indirect"}, {mode:"broadcast"}, {width:639}, {width:"1280"},
    {height:479}, {width:8192,height:8192}, {width:8193}, {window_mode:"dynamic"}, {local_address:"192.0.2.1"}]) {
    const value = fixture();
    await assert.rejects(service.launchAndroidXdmcp({...profile, options:{...profile.options, ...change}},
      connection, value.authentication, () => assert.fail(), value.port), {publicCode:"android_xdmcp_options"});
    assert.equal(value.stats().requests, 0);
    value.authentication.dispose();
  }
  for (const [width,height,window_mode] of [[640,480,"fixed"],[1440,900,"resizable"],
    [1920,1080,"fullscreen"],[3840,2160,"fixed"],[8192,2048,"resizable"]]) {
    const value = fixture();
    const owner = await service.launchAndroidXdmcp({...profile,options:{...profile.options,width,height,window_mode}},
      connection,value.authentication,()=>{},value.port);
    assert.equal(value.stats().metadata.width,width); assert.equal(value.stats().metadata.height,height);
    assert.equal(value.stats().metadata.windowMode,window_mode);
    owner.close(); value.authentication.dispose();
  }
  for (const [outcome, code] of [["busy","busy"], ["foreground","foreground"], ["invalid","invalid"]]) {
    const value = fixture({request:() => outcome});
    await assert.rejects(value.run(), {publicCode:"android_xdmcp_" + code});
    assert.equal(value.stats().contacts, 0); value.authentication.dispose();
  }
  const before = fixture(); before.authentication.dispose();
  await assert.rejects(before.run(), {publicCode:"android_xdmcp_cancelled"});
  assert.equal(before.stats().requests, 0);

  const confirmation = fixture({confirmed:false});
  const pending = assert.rejects(confirmation.run(), {publicCode:"android_xdmcp_cancelled"});
  await until(() => confirmation.stages.length);
  confirmation.authentication.dispose(); await pending;
  assert.equal(confirmation.stats().contacts, 0); assert.equal(confirmation.stats().nativeClosed, 1);

  for (const cancelFrom of ["page", "native"]) {
    const value = fixture({connect:options => new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(Error("handshake canceled")), {once:true});
    })});
    const pending = assert.rejects(value.run(), /handshake canceled/);
    await until(() => value.stats().contacts);
    if (cancelFrom === "page") value.authentication.dispose(); else value.setState(5);
    await pending;
    assert.equal(value.stats().signal.aborted, true);
    assert.equal(value.stats().nativeClosed, 1);
    value.authentication.dispose();
  }
  const late = fixture({connect:options => new Promise(resolve => {
    options.signal.addEventListener("abort", resolve, {once:true});
  })});
  const latePending = assert.rejects(late.run(), {publicCode:"android_xdmcp_cancelled"});
  await until(() => late.stats().contacts); late.authentication.dispose(); await latePending;
  assert.ok(late.stats().destroyed > 0, "A late SSH ready result must be destroyed");
  const preparing = fixture({prepare:() => false});
  await assert.rejects(preparing.run(), {publicCode:"android_xdmcp_unavailable"});
  assert.ok(preparing.stats().destroyed > 0); preparing.authentication.dispose();
  const waiting = fixture({connected:false});
  const waitingPending = assert.rejects(waiting.run(), {publicCode:"android_xdmcp_ended"});
  await until(() => waiting.stages.includes("display")); waiting.setState(5); await waitingPending;
  assert.equal(waiting.stats().disposed, 1); waiting.authentication.dispose();

  for (const closeFrom of ["native", "session", "rollback"]) {
    const value = fixture(), owner = await value.run();
    assert.deepEqual(value.stages, ["confirmation","authentication","display"]);
    assert.deepEqual(owner.result, {protocol:"xdmcp", client:"Terma Android XDMCP", native_android:true, connected:true});
    assert.ok(!JSON.stringify(value.stats().metadata).includes(connection.password));
    assert.equal(value.state, 4); value.authentication.dispose();
    await pause(150);
    assert.equal(value.stats().destroyed, 0, "Committed session must survive authentication WebSocket closure");
    assert.equal(value.stats().signal.aborted, false);
    if (closeFrom === "native") value.setState(5);
    else if (closeFrom === "session") value.session.emit("ended");
    else owner.close();
    await until(() => value.stats().destroyed);
    assert.equal(value.stats().disposed, 1); assert.equal(value.stats().nativeClosed, 1);
    owner.close(); assert.equal(value.stats().nativeClosed, 1);
  }
}
class Socket extends EventEmitter {
  writableLength = 0; frames = []; destroyed = false;
  setNoDelay() {}
  write(value) {this.frames.push(Buffer.from(value)); return true;}
  end() {this.destroy();}
  destroy() {if (!this.destroyed) {this.destroyed = true; this.emit("close");}}
  message(value) {
    const data = Buffer.from(JSON.stringify(value)), mask = Buffer.from([1,2,3,4]);
    assert.ok(data.length < 126);
    this.emit("data", Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask,
      Buffer.from(data.map((byte,i) => byte ^ mask[i%4]))]));
  }
}
async function checkRoute() {
  const original = service.launchAndroidXdmcp;
  let launches = 0, reads = 0, completed = 0, closed = 0;
  const headers = {upgrade:"websocket", "sec-websocket-version":"13",
    "sec-websocket-key":"dGhlIHNhbXBsZSBub25jZQ==", host:"127.0.0.1:8099"};
  const dependencies = {profile:id => {reads++; assert.equal(id, 1); return profile;},
    connection:id => {reads++; assert.equal(id, 2); return connection;},
    completed:id => {completed++; assert.equal(id, 1);}};
  try {
    service.launchAndroidXdmcp = async (saved, ssh, _authentication, progress) => {
      launches++; assert.equal(saved, profile); assert.equal(ssh, connection);
      progress("confirmation"); return {result:{native_android:true}, close() {closed++;}};
    };
    for (const origin of [undefined, "null", "http://localhost:8099", "http://127.0.0.1:8098",
      "https://127.0.0.1:8099", "http://127.0.0.1:8099/", "https://remote.invalid"]) {
      const socket = new Socket();
      handleAndroidXdmcpUpgrade({headers:{...headers, origin}}, socket, dependencies);
      assert.equal(socket.destroyed, true);
    }
    assert.equal(reads, 0);
    const request = {headers:{...headers, origin:"http://127.0.0.1:8099"}};
    for (const change of [{profileId:"1"}, {profileId:0}, {host:"injected"}, {port:42},
      {cookie:"synthetic"}, {command:"id"}, {type:"other"}]) {
      const socket = new Socket(); handleAndroidXdmcpUpgrade(request, socket, dependencies);
      socket.message({type:"android-xdmcp-start", profileId:1, ...change});
      assert.equal(socket.destroyed, true);
    }
    assert.equal(launches, 0);
    for (const failUsage of [false, true]) {
      const socket = new Socket();
      handleAndroidXdmcpUpgrade(request, socket, {...dependencies, completed:id => {
        dependencies.completed(id); if (failUsage) throw Error("database unavailable");
      }});
      socket.message({type:"android-xdmcp-start", profileId:1});
      await until(() => socket.destroyed);
      assert.equal(closed, failUsage ? 1 : 0);
      assert.ok(!Buffer.concat(socket.frames).toString().includes(connection.password));
    }
    assert.equal(launches, 2); assert.equal(completed, 2);
  } finally {service.launchAndroidXdmcp = original;}
}
async function checkFrontend() {
  const {createRemoteDesktopService} = loadFrontendService("frontend/src/features/remote/remote-desktop-service.ts");
  const {createRemoteDesktopPresentation} = loadFrontendService("frontend/src/features/remote/remote-desktop-presentation.ts");
  const options = {embeddedVnc:false, managedRdp:false, managedVnc:false, vncClientMode:"auto", managementConnectionId:2};
  for (const native of [false, true]) {
    for (const risk of ["", "session_conflict", "root_plasma_risk", "session_needs_repair"]) {
      const desktop = createRemoteDesktopService({tr:key => key,
        clientDiagnostics:async () => ({xdmcp:{available:true, native_android:native}}),
        inspect:async () => ({ready_for_login:false, ...(risk ? {[risk]:true} : {})})});
      const prepared = await desktop.prepare(profile, options);
      assert.equal(prepared.launchReady, false, "Incomplete inspection must not authorize automatic launch");
      const action = createRemoteDesktopPresentation(key => key).status("xdmcp", options, prepared)
        .actions.remoteDesktopLaunchButton;
      assert.equal(action.disabled, !native || Boolean(risk),
        "Only a native manual attempt may proceed; known session risks keep the button disabled");
      if (native && risk) {
        const willing = createRemoteDesktopService({tr:key => key,
          clientDiagnostics:async () => ({xdmcp:{available:true, native_android:true}}),
          inspect:async () => ({ready_for_login:false, [risk]:true, endpoint_probe:{ok:true}})});
        const guarded = await willing.prepare(profile, options);
        assert.equal(guarded.launchReady, false, "A willing port must not override a known native session risk");
        assert.equal(guarded.forceLaunchReady, false);
      }
    }
  }
  const {createRemoteLaunchService} = loadFrontendService("frontend/src/features/remote/launch-service.ts");
  let calls = 0, authorized = 0, notifications = 0;
  const launcher = createRemoteLaunchService({profile:() => profile, nativeAndroid:() => true,
    launchAndroidXdmcp:async saved => {assert.equal(saved, profile); calls++; return {protocol:"xdmcp", native_android:true, connected:true};},
    ensureAuthorized:() => {authorized++; throw Error("desktop capability must not run");},
    api:() => assert.fail(), tr:key => key, setStatus() {}, notify:() => {notifications++;}},
    {diagnostics:() => assert.fail()});
  assert.ok(await launcher.launch(1)); assert.equal(calls, 1); assert.equal(authorized, 0);
  assert.equal(notifications, 1); launcher.dispose(); assert.equal(await launcher.launch(1), null);
  for (const cancelled of [true, false]) {
    let reports = 0, completed = 0;
    const cancel = createRemoteLaunchService({profile:() => profile, nativeAndroid:() => true,
      launchAndroidXdmcp:async () => {throw Object.assign(Error("Synthetic native result"),
        {publicCode:cancelled ? "android_xdmcp_cancelled" : "android_xdmcp_ended"});},
      tr:key => key, setBusy:(_button,busy) => {if (!busy) completed++;},
      setStatus:() => {reports++;}, notify:() => {reports++;}}, {});
    assert.equal(await cancel.launch(1, "", {}), null);
    assert.equal(reports, cancelled ? 0 : 2, "Explicit cancellation is quiet; real failures remain visible");
    assert.equal(completed, 1);
    cancel.dispose();
  }
  const timers = [];
  const cache = new Map([[path.resolve("frontend/src/features/terminal/ssh-authentication-controller.ts"), {
    createSshAuthenticationController:() => ({handle:() => false, dispose() {}})
  }], [path.resolve("frontend/src/shared/api/public-errors.ts"), {
    apiErrorFromPayload:value => Object.assign(Error("Operation rejected"), {code:value.code})
  }]]);
  const {runSshOperation} = loadFrontendService("frontend/src/features/terminal/ssh-operation-transport.ts", {
    setTimeout:(callback, ms) => {const timer = {callback, ms, cleared:false}; timers.push(timer); return timer;},
    clearTimeout:timer => {if (timer) timer.cleared = true;}
  }, cache);
  class WebSocket extends EventTarget {
    closed = false;
    send(value) {assert.equal(JSON.parse(value).profileId, 1);}
    close() {this.closed = true;}
  }
  for (const valid of [true, false]) {
    const socket = new WebSocket();
    const operation = runSshOperation({socket:() => socket, connectionId:2, name:"Saved profile",
      request:{profileId:1}, resultType:"ready", errorType:"failure",
      progress:value => value.type === "pending", result:value => value === true});
    const outcome = valid ? operation : assert.rejects(operation);
    socket.dispatchEvent(new Event("open"));
    assert.equal(timers.at(-1).ms, 20000);
    socket.dispatchEvent(new MessageEvent("message", {data:JSON.stringify({type:valid ? "pending" : "unexpected"})}));
    if (valid) {
      assert.equal(timers.at(-1).ms, 120000, "Native confirmation needs a bounded longer wait");
      socket.dispatchEvent(new MessageEvent("message", {data:JSON.stringify({type:"ready", result:true})}));
    }
    await outcome;
    assert.equal(socket.closed, true);
    assert.ok(timers.every(timer => timer.cleared), "Completed transport must release its deadlines");
  }
}
async function checkAndroidXdmcp() {
  const original = policy.isAndroidDistribution;
  const keepAlive = setInterval(() => {}, 1000);
  policy.isAndroidDistribution = () => true;
  try {await checkOwners(); await checkRoute(); await checkFrontend();}
  finally {clearInterval(keepAlive); policy.isAndroidDistribution = original;}
}
module.exports = {checkAndroidXdmcp};
if (require.main === module) checkAndroidXdmcp().then(() => console.log(
  "PASS Android XDMCP saved metadata, local gate, confirmation, cancellation, late SSH, native ownership and commit rollback"
)).catch(error => {console.error(error); process.exitCode = 1;});
