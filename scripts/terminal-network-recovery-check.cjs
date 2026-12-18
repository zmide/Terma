"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript-legacy");

const source = fs.readFileSync("frontend/src/features/terminal/terminal-session-core-service.ts", "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: {module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}
}).outputText;
const loadedModule = {exports:{}};
const context = vm.createContext({
  module:loadedModule, exports:loadedModule.exports, setTimeout, clearTimeout,
  require(name) {
    assert.equal(name, "@/features/terminal/installed-services");
    return {terminalServices:{}};
  }
});
vm.runInContext(compiled, context);

const attempts = [];
const core = loadedModule.exports.createTerminalSessionCoreService({
  openState:1,
  connectingState:0,
  connect(_connection, key, options) { attempts.push({key, options}); }
});
const connection = {id:1, terminal_session_mode:"none"};
const session = {
  everConnected:true,
  reconnectToken:"reconnect-token",
  autoReconnectAttempts:6,
  socket:{readyState:3}
};

assert.equal(core.resumeAutoReconnect(connection, "terminal-1-1", session), true);
assert.equal(session.autoReconnectAttempts, 1);
assert.equal(session.autoReconnectPending, true);
assert.equal(core.resumeAutoReconnect(connection, "terminal-1-1", session), false,
  "Repeated network availability must not postpone an already scheduled attempt");

const open = {...session, socket:{readyState:1}, autoReconnectTimer:null};
assert.equal(core.resumeAutoReconnect(connection, "terminal-open", open), false);
const connecting = {...session, socket:{readyState:0}, autoReconnectTimer:null};
assert.equal(core.resumeAutoReconnect(connection, "terminal-connecting", connecting), false);
assert.equal(core.resumeAutoReconnect({...connection, quick_connection:true}, "quick", {...session, autoReconnectTimer:null}), false);
assert.equal(core.resumeAutoReconnect({...connection, terminal_session_mode:"persistent"}, "persistent", {...session, autoReconnectTimer:null}), false);
assert.equal(core.resumeAutoReconnect(connection, "manual", {...session, manualDisconnecting:true, autoReconnectTimer:null}), false);
assert.equal(core.resumeAutoReconnect(connection, "auth", {...session, authenticationFailed:true, autoReconnectTimer:null}), false);
assert.equal(core.resumeAutoReconnect(connection, "ended", {...session, remoteSessionEnded:true, autoReconnectTimer:null}), false);

setTimeout(() => {
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].key, "terminal-1-1");
  assert.equal(attempts[0].options.auto, true);
  core.cancelAutoReconnect(session);
  console.log("PASS Android network recovery resets exhausted retry budget for eligible disconnected sessions only");
}, 1150);

const lifecycleSource = fs.readFileSync("frontend/src/shared/application-lifecycle-service.ts", "utf8");
const lifecycleModule = {exports:{}};
vm.runInNewContext(ts.transpileModule(lifecycleSource, {
  compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}
}).outputText, {
  module:lifecycleModule, exports:lifecycleModule.exports, setTimeout, clearTimeout,
  require(name) {
    assert.equal(name, "@/shared/installed-services");
    return {sharedServices:{}};
  }
});
const windowEvents = new EventTarget();
let resumed = 0;
const lifecycle = lifecycleModule.exports.createApplicationLifecycleService({
  window:windowEvents, document:new EventTarget(), desktop:() => undefined,
  refreshTerminals() {}, syncVncClipboard() {}, openRemoteProfile:() => false,
  notifyDragError() {}, resumeDisconnectedTerminals() { resumed++; }
});
lifecycle.start();
windowEvents.dispatchEvent(new Event("terma:android-network-available"));
assert.equal(resumed, 1);
lifecycle.suspend();
windowEvents.dispatchEvent(new Event("terma:android-network-available"));
assert.equal(resumed, 1, "Suspended pages must not reconnect hidden sessions");
lifecycle.dispose();
windowEvents.dispatchEvent(new Event("terma:android-network-available"));
assert.equal(resumed, 1, "Disposed pages must remove the network listener");
console.log("PASS Network availability dispatch respects application lifecycle");

async function checkNetworkForwards() {
  const timers = new Map();
  let timerId = 0, calls = 0, finish, fail = false;
  const loaded = {exports:{}};
  vm.runInNewContext(ts.transpileModule(lifecycleSource, {
    compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}
  }).outputText, {
    module:loaded, exports:loaded.exports,
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    require() { return {sharedServices:{}}; }
  });
  const events = new EventTarget();
  events.requestAnimationFrame = callback => {const id = ++timerId; timers.set(id, callback); return id;};
  events.cancelAnimationFrame = id => timers.delete(id);
  const service = loaded.exports.createApplicationLifecycleService({
    window:events, document:new EventTarget(), desktop:() => undefined,
    refreshTerminals() {}, syncVncClipboard() {}, openRemoteProfile:() => false,
    notifyDragError() {},
    resumeDisconnectedForwards() {
      calls++;
      return fail ? Promise.reject(new Error("Fixture offline")) : new Promise(resolve => {finish = resolve;});
    }
  });
  const network = () => events.dispatchEvent(new Event("terma:android-network-available"));
  const flush = () => {
    for (const [id, callback] of [...timers]) {timers.delete(id); callback();}
  };
  service.start();
  network(); network(); network();
  assert.equal(timers.size, 1, "Network events coalesce before restoring forwards");
  assert.equal(calls, 0, "Allow closed SSH clients to release listeners first");
  service.suspend();
  flush();
  assert.equal(calls, 0, "Suspending cancels queued forward recovery");
  service.resume();
  flush();
  network();
  events.dispatchEvent(new Event("focus"));
  flush();
  assert.equal(calls, 1, "Focus refresh must not cancel network recovery");
  network(); flush();
  assert.equal(calls, 1, "A slow restore request must not overlap another");
  finish();
  await new Promise(setImmediate);
  network(); flush();
  assert.equal(calls, 2, "A later network event may retry after completion");
  finish();
  await new Promise(setImmediate);
  fail = true;
  network(); flush();
  await new Promise(setImmediate);
  assert.equal(calls, 3);
  assert.equal(service.status().lastFailure, "forward-network-recovery");
  fail = false;
  network(); flush();
  assert.equal(calls, 4, "Failure must release the in-flight gate for a later event");
  finish();
  await new Promise(setImmediate);
  service.dispose();
  network(); flush();
  assert.equal(calls, 4, "Disposed workspaces must not restore forwards");
  const bootstrap = fs.readFileSync("frontend/src/shared/workspace-bootstrap.ts", "utf8");
  assert.match(bootstrap, /resumeDisconnectedForwards:\s*document\.documentElement\.dataset\.termaDistribution === 'android'/);
  assert.match(bootstrap, /termaApi\.request\('\/api\/forwards\/restore', \{method:'POST', body:\{\}\}\)/);
  console.log("PASS Android forward network recovery coalesces, cancels, prevents overlap and preserves desktop behavior");
}
checkNetworkForwards().catch(error => {console.error(error); process.exitCode = 1;});

const manifest = fs.readFileSync("android/app/src/main/AndroidManifest.xml", "utf8");
const activity = fs.readFileSync("android/app/src/main/java/com/zmide/terma/MainActivity.kt", "utf8");
assert.match(manifest, /android\.permission\.ACCESS_NETWORK_STATE/);
assert.match(activity, /registerDefaultNetworkCallback\(callback\)/);
assert.match(activity, /networkCallback !== this/,
  "An already queued callback from an old Activity start must be ignored");
assert.match(activity, /unregisterNetworkCallback\(callback\)/);
assert.match(activity, /session\.owns\(Uri\.parse\(view\.url \?: ""\)\)/,
  "Network callbacks must target only the app-owned authenticated WebView");
assert.match(activity, /window\.dispatchEvent\(new Event\(['"]terma:android-network-available['"]\)\)/);
assert.doesNotMatch(activity, /dispatchEvent\([^)]*(?:network\.toString|linkProperties|capabilities)/i,
  "Do not expose network identifiers or topology to JavaScript");
console.log("PASS Android network callback permission and authenticated WebView boundary");
