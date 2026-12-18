"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const {randomUUID, randomBytes} = require("node:crypto");
const source = fs.readFileSync(path.join(__dirname, "../dist/infrastructure/android-x11-authorization.js"), "utf8");
const cache = "/data/user/0/com.zmide.terma/cache";
const session = cache + "/x11-" + randomUUID();
const root = session + "/run";
let socket = root + "/client.sock";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let warnings = [], failRelease = false, failActive = false;
let released = [], active = true, invalidStat = false, wrongOwner = false, symlink = "", publicPermissions = false, android = true;
let transform = x => x, reply, lastCookie, canonicalAlias = false;
const native = {
  available:() => active,
  authorize(mode) {
    const endpoint = Buffer.from(socket), id = Buffer.from(randomUUID()); lastCookie = randomBytes(16);
    reply = transform(Buffer.concat([id, Buffer.from([mode === "trusted" ? 1 : 0, endpoint.length]), endpoint, lastCookie]));
    return reply;
  },
  active:() => { if (failActive) throw Error("Native process is gone"); return active; },
  release:id => { released.push(id); if (failRelease) throw Error("Native process is gone"); }
};
const checked = {};
vm.runInNewContext(source, {exports:checked, Buffer, AbortController, setInterval, clearInterval,
  process:{emitWarning:(message, options) => warnings.push({message, options}), env:{HOME:"/data/user/0/com.zmide.terma/files"}, getuid:() => 1000, _linkedBinding:() => native},
  require(name) {
    if (name === "node:path") return path.posix;
    if (name === "node:fs") return {
      realpathSync:value => symlink && value === symlink ? "/elsewhere"
        : canonicalAlias ? value.replace("/data/user/0/", "/data/data/") : value,
      lstatSync:value => ({isDirectory:() => value !== socket, isSocket:() => !invalidStat, uid:wrongOwner ? 1001 : 1000, mode:publicPermissions ? 0o777 : 0o700})
    };
    if (name === "./distribution-policy") return {isAndroidDistribution:() => android};
    throw Error("Unexpected import " + name);
  }
}, {filename:"android-x11-authorization.js"});
// Exercise the compiled capability decision with its real local-origin predicate.
const localRequest = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../dist/infrastructure/android-local-request.js"), "utf8"),
  {exports:localRequest, URL, require:name => name === "./distribution-policy" ? {isAndroidDistribution:() => android} : {}});
const security = fs.readFileSync(path.join(__dirname, "../dist/security.js"), "utf8");
const decision = security.slice(security.indexOf("function isDesktopCapabilityRequest("),
  security.indexOf("function createDesktopBrowserGrant("));
let authenticated = true;
const gates = {android_local_request_1:localRequest, android_x11_authorization_1:checked,
  hasAuthenticatedWebSession:() => authenticated, hasDesktopToken:() => false,
  desktopBrowserGrantFromRequest:() => null, localDirectDesktopIntegrationStatus:() => ({authorized:false})};
vm.runInNewContext(decision + ";this.decide=isDesktopCapabilityRequest", gates);
const request = {headers:{host:"127.0.0.1:12345", origin:"http://127.0.0.1:12345"}};
assert.equal(gates.decide(request, "xserver"), true);
for (const origin of [undefined, "null", "https://127.0.0.1:12345", "http://localhost:12345",
  "http://127.0.0.1:54321", "http://127.0.0.1:12345/path", "http://remote.example"]) {
  assert.equal(gates.decide({headers:{...request.headers, origin}}, "xserver"), false);
}
for (const scope of ["", "remote-client", "files"]) assert.equal(gates.decide(request, scope), false);
authenticated = false; assert.equal(gates.decide(request, "xserver"), false); authenticated = true;
active = false; assert.equal(gates.decide(request, "xserver"), false); active = true;
android = false; assert.equal(gates.decide(request, "xserver"), false); android = true;
const routes = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../dist/routes/desktop-integration-routes.js"), "utf8"), {
  exports:routes, process:{platform:"linux"},
  require(name) {
    if (name === "../public-error") return require("../dist/public-error");
    if (name === "../infrastructure/distribution-policy") return {isAndroidDistribution:() => android};
    if (name === "../services/android-rdp-service") return {androidRdpAvailable:() => false};
    throw Error("Unexpected route import " + name);
  }
});
let loopback = true, sent;
const routeDependencies = {
  getDesktopIntegration:() => null, isDesktopRequest:() => false,
  desktopBrowserGrantStatus:() => ({authorized:false}),
  localDirectDesktopIntegrationStatus:() => ({authorized:false}),
  isDirectLoopbackRequest:() => loopback, hasAuthenticatedWebSession:() => authenticated,
  isDesktopCapabilityRequest:(req, scope) => gates.decide(req, scope),
  x11RuntimeDiagnostics:() => checked.androidX11Diagnostics(),
  sendJson:(_response, body, status = 200) => { sent = {body, status}; }
};
const ts = require("typescript-legacy");
const local = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname,
  "../frontend/src/features/x11/local-service.ts"), "utf8"), {
  compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022}
}).outputText, {exports:local, require:() => ({})});
(async () => {
  for (const available of [false, true]) {
    active = available;
    assert.equal(await routes.handleDesktopIntegrationRoutes(
      {headers:{host:request.headers.host}, method:"GET"}, {}, "/api/xserver", routeDependencies), true);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.platform, "android");
    assert.equal(sent.body.native_android, true);
    assert.equal(sent.body.integration_available, true);
    assert.equal(sent.body.authorization_required, false);
    assert.equal(sent.body.available, available);
    assert.equal(sent.body.reason_code, available ? "xserver_ready" : "android_x11_open_required");
    for (const field of ["can_start", "can_stop", "can_install", "xdmcp_available"])
      assert.equal(sent.body[field], false);
    for (const field of ["cookie", "socket_path", "authority_file", "display"])
      assert.equal(field in sent.body, false, "No authorization material in capability metadata");
    let prompted = 0, notified = 0, reads = 0;
    const service = local.createXServerService({
      tr:key => key, reason:d => d.reason_code,
      api:async route => { assert.equal(route, "/api/xserver"); reads++; return sent.body; },
      notify:() => {notified++;}, ask:async () => {prompted++; return "yes";}
    });
    assert.equal(await service.ready(), available);
    assert.equal(reads, 1);
    assert.equal(prompted, 0, "Unavailable Android display cannot be bypassed with continue anyway");
    assert.equal(notified, available ? 0 : 1);
  }
  const xdmcpMethods = ["requestXdmcp", "xdmcpStatus", "prepareXdmcp", "connectedXdmcp", "finishXdmcp", "authorizeXdmcp"];
  try {
    active = false;
    for (const [index, name] of xdmcpMethods.entries()) {
      native[name] = () => assert.fail("Discovery must not invoke a native mutation or export an authorization");
      assert.equal(checked.androidX11Diagnostics().xdmcp_available, index === xdmcpMethods.length - 1);
    }
    await routes.handleDesktopIntegrationRoutes({headers:request.headers, method:"GET"},
      {}, "/api/remote-clients/diagnostics", routeDependencies);
    assert.equal(sent.body.xdmcp.native_android, true);
    assert.equal(sent.body.xdmcp.available, true);
    assert.equal(sent.body.xdmcp.launchable, true, "A new XDMCP display does not borrow an ordinary X11 session");
    assert.equal(sent.body.xdmcp.can_install, false);
    assert.equal(sent.body.desktop, false);
    assert.equal(sent.body.integration_available, false, "Native discovery must not grant Electron capabilities");
    for (const missing of xdmcpMethods) {
      const implementation = native[missing];
      delete native[missing];
      assert.equal(checked.androidX11Diagnostics().xdmcp_available, false);
      native[missing] = implementation;
    }
    for (const guard of ["authentication", "loopback", "distribution"]) {
      authenticated = guard !== "authentication"; loopback = guard !== "loopback"; android = guard !== "distribution";
      await routes.handleDesktopIntegrationRoutes({headers:request.headers, method:"GET"},
        {}, "/api/remote-clients/diagnostics", routeDependencies);
      assert.equal(sent.body.xdmcp.native_android, undefined, guard);
      assert.equal(sent.body.xdmcp.available, false, guard);
    }
  } finally {
    for (const name of xdmcpMethods) delete native[name];
    authenticated = loopback = android = true;
  }
  active = true;
  for (const guard of ["authentication", "loopback", "distribution"]) {
    authenticated = guard !== "authentication"; loopback = guard !== "loopback"; android = guard !== "distribution";
    await routes.handleDesktopIntegrationRoutes({headers:request.headers, method:"GET"},
      {}, "/api/xserver", routeDependencies);
    assert.equal(sent.body.integration_available, false, guard);
  }
  authenticated = loopback = android = true;
  for (const [method, route] of [["POST", "/api/xserver"], ["DELETE", "/api/xserver"],
    ["POST", "/api/xserver/install"]]) {
    await routes.handleDesktopIntegrationRoutes({...request, method}, {}, route, routeDependencies);
    assert.equal(sent.status, 403, "Metadata must not grant native process control");
  }
  console.log("PASS Android X11 read-only metadata, authenticated loopback gate, no native mutation and display-required launch");
  for (const mode of ["trusted", "untrusted"]) {
    const start = released.length;
    const auth = checked.androidX11Authorization(mode, native);
    assert.equal(auth.mode, mode); assert.equal(auth.socket_path, socket);
    assert.deepEqual(auth.cookie, lastCookie); assert.ok(reply.every(byte => byte === 0));
    auth.dispose(); auth.dispose();
    assert.equal(released.length, start + 1); assert.ok(auth.signal.aborted); assert.ok(auth.cookie.every(byte => byte === 0));
  }
  canonicalAlias = true;
  const aliased = checked.androidX11Authorization("trusted", native);
  assert.equal(aliased.socket_path, socket); aliased.dispose();
  canonicalAlias = false;
  for (const mutate of [bytes => bytes.subarray(0, 36), bytes => Buffer.concat([bytes, Buffer.alloc(1)]),
    bytes => { bytes[36] ^= 1; return bytes; }, bytes => { bytes[37]--; return bytes; },
    bytes => { bytes[0] = 120; return bytes; }, bytes => { bytes[38] = 120; return bytes; }]) {
    transform = mutate; assert.throws(() => checked.androidX11Authorization("trusted", native));
    assert.ok(reply.every(byte => byte === 0));
  }
  transform = x => x;
  for (const state of ["not-socket", "owner", "permissions"]) {
    invalidStat = state === "not-socket"; wrongOwner = state === "owner"; publicPermissions = state === "permissions";
    assert.throws(() => checked.androidX11Authorization("trusted", native));
    assert.ok(reply.every(byte => byte === 0));
  }
  invalidStat = wrongOwner = publicPermissions = false;
  for (const target of [session, root, socket]) {
    symlink = target;
    assert.throws(() => checked.androidX11Authorization("trusted", native));
    assert.ok(reply.every(byte => byte === 0));
  }
  symlink = "";
  const validSocket = socket;
  for (const target of [cache + "/x11-keymap-fixture/run/client.sock", validSocket + "/",
    validSocket.replace("/run/", "/run//"), validSocket.replace("/run/", "/./run/"),
    validSocket.replace("/cache/", "/files/"), validSocket.replace("client.sock", "other.sock"),
    "relative/run/client.sock", validSocket + "\0", validSocket.replace("x11-", "x11-X")]) {
    socket = target;
    assert.throws(() => checked.androidX11Authorization("trusted", native), target);
    assert.ok(reply.every(byte => byte === 0));
  }
  socket = validSocket;
  const pending = checked.androidX11Authorization("untrusted", native);
  active = false; await wait(450); assert.ok(pending.signal.aborted); assert.ok(pending.cookie.every(byte => byte === 0));
  assert.equal(checked.androidX11Available(), false);
  warnings = [];
  active = true; failRelease = true;
  const closing = checked.androidX11Authorization("trusted", native);
  assert.doesNotThrow(() => closing.dispose());
  assert.ok(closing.signal.aborted && closing.cookie.every(byte => byte === 0));
  assert.equal(warnings.length, 1); assert.equal(warnings[0].options.code, "ANDROID_X11_CLEANUP");
  const lost = checked.androidX11Authorization("untrusted", native);
  failActive = true; await wait(450);
  assert.ok(lost.signal.aborted && lost.cookie.every(byte => byte === 0));
  assert.equal(warnings.length, 2);
  failRelease = failActive = false;
  android = false; assert.throws(() => checked.androidX11Authorization("trusted", native));
  assert.equal(checked.androidX11Available(), false);
  android = true; assert.throws(() => checked.androidX11Authorization("off", native));
  console.log("PASS Android native X11 lease modes, exact private endpoint/ownership, malformed replies, zeroization, idempotent release and native-process death");
})().catch(error => { console.error(error); process.exitCode = 1; });
