"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const net = require("node:net");
const {EventEmitter} = require("node:events");
const {Duplex, PassThrough} = require("node:stream");
const {XdmcpSshSession} = require("../dist/services/xdmcp-ssh-session");
const {packet, array, cardinal, frame} = require("./xdmcp-negotiation-check.cjs");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 3500) {
  const deadline = Date.now() + timeout;
  while (!check()) {assert.ok(Date.now() < deadline, "XDMCP return channel did not settle"); await pause(10);}
}
function channel(write = () => {}) {
  const result = new Duplex({read() {}, write(bytes, _encoding, done) {write(bytes); done();}});
  result.close = () => result.destroy();
  result.stderr = new PassThrough();
  result.on("error", () => {});
  return result;
}
function hello(cookie, big = false) {
  const bytes = Buffer.alloc(48);
  bytes[0] = big ? 0x42 : 0x6c;
  const put = (value, offset) => big ? bytes.writeUInt16BE(value, offset) : bytes.writeUInt16LE(value, offset);
  put(11, 2); put(18, 6); put(16, 8);
  bytes.write("MIT-MAGIC-COOKIE-1", 12); cookie.copy(bytes, 32);
  return bytes;
}
async function fixture(action, {big = false, malformed = false, partial = false} = {}) {
  const cookie = crypto.randomBytes(16), substitute = crypto.randomBytes(16), sockets = new Set();
  const received = [];
  let contacts = 0, disposed = 0, displayPort, forwardCallback, closed = false, execs = 0;
  const server = net.createServer(socket => {
    contacts++; sockets.add(socket); socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let bytes = Buffer.alloc(0);
    socket.on("data", chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length < 48 || received.length) return;
      received.push(bytes);
      assert.deepEqual(bytes.subarray(32, 48), cookie);
      const response = Buffer.alloc(40);
      response[0] = malformed ? 0 : 1;
      (big ? response.writeUInt16BE(11, 2) : response.writeUInt16LE(11, 2));
      (big ? response.writeUInt16BE(8, 6) : response.writeUInt16LE(8, 6));
      socket.write(response.subarray(0, 3));
      if (!partial) setImmediate(() => socket.write(response.subarray(3)));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const client = new EventEmitter();
  const controller = new AbortController();
  const relay = channel(bytes => {
    const request = bytes.subarray(2), opcode = request.readUInt16BE(2);
    assert.equal(bytes.readUInt16BE(0), request.length);
    let response;
    if (opcode === 2) response = packet(5, array(""), array("fixture"), array("Ready"));
    if (opcode === 7) {
      assert.equal(request.readUInt16BE(6), displayPort - 6000);
      response = packet(8, cardinal(27), array(""), array(""), array("MIT-MAGIC-COOKIE-1"), array(substitute));
    }
    if (opcode === 10) assert.equal(request.readUInt16BE(10), displayPort - 6000);
    if (response) setImmediate(() => {if (!relay.destroyed) relay.push(frame(response));});
  });
  client.forwardIn = (host, port, callback) => {
    assert.equal(host, "127.0.0.1"); assert.ok(port >= 6100 && port <= 6199);
    displayPort = port; forwardCallback = callback;
  };
  let unbound = 0;
  client.unforwardIn = (host, port, callback) => {
    assert.equal(host, "127.0.0.1"); assert.equal(port, displayPort); unbound++; callback();
  };
  client.exec = (_command, callback) => {
    execs++; callback(undefined, relay); setImmediate(() => relay.push(Buffer.from("TERMA_XDMCP_V1\n")));
  };
  client.end = () => {};
  client.destroy = () => {closed = true; setImmediate(() => client.emit("close"));};
  const session = new XdmcpSshSession(client, 177, {
    host:"127.0.0.1", port:server.address().port, screen:0, cookie, signal:controller.signal,
    dispose:() => {disposed++;}
  });
  const ended = []; let connected = 0;
  session.on("ended", code => ended.push(code));
  session.on("connected", () => {connected++;});
  const open = (change = {}, bytes = hello(substitute, big)) => {
    const replies = [], result = channel(chunk => replies.push(Buffer.from(chunk)));
    let rejected = false;
    client.emit("tcp connection", {destIP:"127.0.0.1", destPort:displayPort,
      srcIP:"127.0.0.1", srcPort:55123, ...change}, () => result,
    () => {rejected = true; result.destroy();});
    if (!result.destroyed) {result.push(bytes.subarray(0, 17)); result.push(bytes.subarray(17));}
    return {channel:result, rejected:() => rejected, reply:() => Buffer.concat(replies)};
  };
  try {
    await action({client, session, open, controller, ended, substitute, received, sockets,
      release:(error, port = displayPort) => forwardCallback(error, port),
      response:bytes => relay.push(frame(bytes)),
      contacts:() => contacts, connected:() => connected, disposed:() => disposed,
      closed:() => closed, execs:() => execs, unbound:() => unbound});
  } finally {
    session.close(); relay.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    cookie.fill(0); substitute.fill(0);
  }
}
async function checkXdmcpSshSession() {
  for (const big of [false, true]) await fixture(async f => {
    f.session.start();
    assert.throws(() => f.session.start(), /ALREADY_STARTED/);
    assert.ok(f.open().rejected(), "Before forwarding/ACCEPT no connection may open");
    f.release(); await until(() => f.session.phase === "manage");
    assert.equal(f.connected(), 0);
    for (const change of [{destIP:"0.0.0.0"}, {destPort:6000}, {srcIP:"192.168.1.2"},
      {srcPort:0}, {srcPort:65536}, {srcPort:1.5}]) assert.ok(f.open(change).rejected());
    const wrong = Buffer.from(f.substitute); wrong[0] ^= 1;
    const denied = f.open({}, hello(wrong, big));
    await until(() => denied.channel.destroyed); assert.equal(f.contacts(), 0);
    const valid = f.open();
    await until(() => f.connected() === 1 && valid.reply().length === 40);
    assert.equal(f.session.phase, "running"); assert.equal(f.contacts(), 1);
    assert.ok(valid.reply()[0] === 1);
    f.session.close(); f.session.close();
    await until(() => f.sockets.size === 0);
    assert.deepEqual(f.ended, ["XDMCP_STOPPED"]); assert.equal(f.disposed(), 1);
    assert.equal(f.unbound(), 1); assert.ok(f.closed());
    assert.equal(f.client.listenerCount("tcp connection"), 0);
  }, {big});
  for (const options of [{malformed:true}, {partial:true}]) await fixture(async f => {
    f.session.start(); f.release(); await until(() => f.session.phase === "manage");
    const invalid = f.open();
    if (options.partial) {
      await until(() => f.contacts() === 1); f.controller.abort();
    }
    await until(() => invalid.channel.destroyed);
    assert.equal(f.connected(), 0, "A connected socket or incomplete/rejected setup is not a desktop");
    f.session.close(); assert.equal(f.disposed(), 1);
  }, options);
  await fixture(async f => {
    f.session.start(); f.release(); await until(() => f.session.phase === "manage");
    const primary = f.open(); await until(() => f.connected() === 1);
    primary.channel.destroy();
    await until(() => f.closed());
    assert.deepEqual(f.ended, ["XDMCP_SESSION_ENDED"]); assert.equal(f.disposed(), 1);
  });
  await fixture(async f => {
    f.session.start();
    for (let count = 0; count < 8; count++) f.release(Error("collision"));
    assert.equal(f.session.phase, "closed"); assert.equal(f.execs(), 0);
    assert.deepEqual(f.ended, ["XDMCP_DISPLAY_UNAVAILABLE"]);
    assert.equal(f.disposed(), 1);
  });
  await fixture(async f => {
    f.session.start(); f.controller.abort(); f.release();
    assert.equal(f.execs(), 0); assert.deepEqual(f.ended, ["XDMCP_DISPLAY_ENDED"]);
    f.client.emit("error", Error("late failure before close")); assert.equal(f.disposed(), 1);
  });
  await fixture(async f => {
    f.session.start(); f.release(undefined, 1);
    assert.equal(f.execs(), 0); assert.equal(f.unbound(), 1);
    assert.deepEqual(f.ended, ["XDMCP_DISPLAY_UNAVAILABLE"]);
  });
  await fixture(async f => {
    f.controller.abort(); f.session.start();
    assert.equal(f.execs(), 0); assert.equal(f.disposed(), 1);
    assert.deepEqual(f.ended, ["XDMCP_DISPLAY_ENDED"]);
  });
  await fixture(async f => {
    f.session.start(); f.release(); await until(() => f.session.phase === "manage");
    f.response(packet(9, array("No"), array(""), array("")));
    await until(() => f.closed());
    assert.deepEqual(f.ended, ["XDMCP_DECLINED"], "Negotiation failures must retain their reason");
    assert.equal(f.disposed(), 1);
  });
  await fixture(async f => {
    f.session.once("connected", () => {throw Error("consumer failure");});
    f.session.start(); f.release(); await until(() => f.session.phase === "manage");
    const primary = f.open(); await until(() => f.closed() && primary.channel.destroyed);
    assert.deepEqual(f.ended, ["XDMCP_CONSUMER_FAILED"]); assert.equal(f.disposed(), 1);
  });
  console.log("PASS XDMCP SSH display ownership, both setup byte orders, Cookie/endpoint rejection, real local socket acceptance, cancellation, collisions and cleanup");
}
module.exports = {checkXdmcpSshSession};
if (require.main === module) checkXdmcpSshSession().catch(error => {console.error(error); process.exitCode = 1;});
