"use strict";

const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const fs = require("node:fs");
const vm = require("node:vm");
const {randomUUID} = require("node:crypto");
const websocket = require("../dist/websocket");
const stub = {exports:{}};
const context = vm.createContext({
  module:stub, exports:stub.exports, Buffer, console, URL, setTimeout, clearTimeout,
  require:name => name.startsWith("node:") ? require(name)
    : name === "./websocket" ? websocket : name === "iconv-lite" ? require(name)
    : name === "./logs" ? {appendSystemLog() {}, appendTerminalLog() {}} : {}
});
vm.runInContext(fs.readFileSync(require.resolve("../dist/terminal"), "utf8") + `
  globalThis.fixture={bindTerminalSocket,sessions,detachedTerminalSessions,closeAllTerminals,
    bufferDetachedTerminalOutput,terminalSessionConnectionMatches};
`, context);
const f = context.fixture;
function socket() {
  const value = new EventEmitter();
  value.frames = [];
  value.write = chunk => {value.frames.push(chunk); return true;};
  value.destroy = () => {value.destroyed = true; value.emit("close");};
  return value;
}
// Only bind/output lifecycle methods run: no database, SSH or host process opens.
const connection = {id:1,ssh_host:"example.invalid",ssh_port:22,ssh_user:"tester"};
let closed = 0;
const stream = {close:() => closed++, resume() {}, pause() {}};
const session = {
  reconnectToken:randomUUID(), ssh2Stream:stream, outputSources:[stream],
  connectionId:1, connectionHost:connection.ssh_host, connectionPort:22, connectionUser:"tester",
  jumpConnectionId:0, pendingInput:[], logFile:"unused"
};
try {
  const first = socket();
  f.sessions.add(session);
  f.bindTerminalSocket(session, first, connection, 80, 24, "en-US");
  assert.equal(f.detachedTerminalSessions.size, 0);
  first.emit("end");
  assert.equal(first.destroyed, true, "TCP FIN must close the half-open transport");
  assert.equal(session.socket, null, "TCP FIN must detach the terminal");
  assert.equal(f.detachedTerminalSessions.get(session.reconnectToken), session);
  assert.equal(closed, 0, "Transport loss must retain the remote process");
  assert.equal(f.terminalSessionConnectionMatches(session, connection), true);
  for (const override of [{id:2},{ssh_host:"other.invalid"},{ssh_port:23},{ssh_user:"other"},{jump_connection_id:9}]) {
    assert.equal(f.terminalSessionConnectionMatches(session, {...connection,...override}), false);
  }
  f.bufferDetachedTerminalOutput(session, "Buffered 中文\n");
  const restored = socket();
  f.bindTerminalSocket(session, restored, connection, 80, 24, "en-US", {reconnected:true});
  assert.equal(f.detachedTerminalSessions.size, 0);
  assert.equal(session.reconnectTimer, null);
  assert.ok(Buffer.concat(restored.frames).includes(Buffer.from("Buffered 中文")));
  first.emit("end"); first.emit("error", new Error("Late old-socket error"));
  assert.equal(session.socket, restored, "Old socket events must not detach the restored session");
  session.explicitCloseRequested = true;
  restored.emit("end");
  assert.equal(closed, 1, "Explicit close must release the remote process once");
  assert.equal(f.sessions.size, 0);
  assert.equal(f.detachedTerminalSessions.size, 0);
  console.log("PASS terminal TCP FIN detaches, buffers, reconnects with connection binding and releases explicit closes");
} finally {
  f.closeAllTerminals();
}
