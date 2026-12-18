"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const net = require("node:net");
const {EventEmitter} = require("node:events");
const {Duplex} = require("node:stream");
const {Client, Server} = require("ssh2");
const {attachBuiltinX11Forwarding} = require("../dist/infrastructure/x11-forward-channel");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, "X11 fixture timed out");
    await pause(10);
  }
}
function hello(cookie, big = false) {
  const bytes = Buffer.alloc(48);
  bytes[0] = big ? 0x42 : 0x6c;
  const put = (n, p) => big ? bytes.writeUInt16BE(n, p) : bytes.writeUInt16LE(n, p);
  put(11, 2); put(18, 6); put(16, 8);
  bytes.write("MIT-MAGIC-COOKIE-1", 12, "ascii");
  cookie.copy(bytes, 32);
  return bytes;
}
function fakeChannel() {
  const output = [];
  const channel = new Duplex({read() {}, write(bytes, _encoding, done) {
    output.push(Buffer.from(bytes)); done();
  }});
  channel.close = () => channel.destroy();
  channel.on("error", () => {});
  channel.output = () => Buffer.concat(output);
  return channel;
}
async function fixture(action, payload = Buffer.alloc(0)) {
  const sockets = new Set();
  const received = [];
  const localCookie = crypto.randomBytes(16);
  let contacts = 0;
  const server = net.createServer(socket => {
    contacts++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const chunks = [];
    let replied = false;
    socket.on("data", bytes => {
      chunks.push(Buffer.from(bytes));
      const all = Buffer.concat(chunks);
      if (!replied && all.length >= 48 + payload.length) {
        replied = true;
        received.push(all);
        socket.write("X11-local-reply");
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const client = new EventEmitter();
  const auth = {host:"127.0.0.1", port:server.address().port, screen:0, cookie:localCookie};
  const forwarding = attachBuiltinX11Forwarding(client, auth);
  let rejected = 0;
  const open = () => {
    const channel = fakeChannel();
    client.emit("x11", {}, () => channel, () => {rejected++; channel.destroy();});
    return channel;
  };
  try {
    await action({client, auth, forwarding, open, received, contacts:() => contacts,
      rejected:() => rejected, sockets});
  } finally {
    forwarding.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}
async function synthetic() {
  const payload = crypto.randomBytes(256 * 1024);
  for (const big of [false, true]) await fixture(async f => {
    const channel = f.open();
    const bytes = hello(f.forwarding.options.cookie, big);
    assert.notDeepEqual(f.forwarding.options.cookie, f.auth.cookie);
    for (const byte of bytes.subarray(0, 47)) channel.push(Buffer.of(byte));
    channel.push(Buffer.concat([bytes.subarray(47), payload.subarray(0, 3000)]));
    channel.push(payload.subarray(3000));
    await until(() => channel.output().length === 15);
    const actual = f.received[0];
    assert.deepEqual(actual.subarray(32, 48), f.auth.cookie);
    assert.deepEqual(actual.subarray(48), payload);
    assert.equal(channel.output().toString(), "X11-local-reply");
    channel.destroy();
    await until(() => f.sockets.size === 0);
  }, payload);

  await fixture(async f => {
    const changes = [b => b[0] = 0, b => b[2] = 12, b => b[4] = 1,
      b => b[6] = 255, b => b[8] = 0, b => b.fill(0, 12, 30),
      b => b[12] ^= 1, b => b[32] ^= 1];
    for (const change of changes) {
      const channel = f.open();
      const bytes = hello(f.forwarding.options.cookie);
      change(bytes);
      channel.push(bytes);
      await until(() => channel.destroyed);
    }
    const partial = f.open();
    partial.push(Buffer.of(0x6c)); partial.push(null);
    await until(() => partial.destroyed);
    assert.equal(f.contacts(), 0, "Rejected handshakes must not touch the local display");
    const channels = Array.from({length:33}, f.open);
    assert.equal(f.rejected(), 1);
    f.forwarding.close(); f.forwarding.close();
    assert.ok(channels.every(channel => channel.destroyed));
    assert.equal(f.client.listenerCount("x11"), 0);
    assert.equal(f.client.listenerCount("close"), 0);
    assert.ok(f.forwarding.options.cookie.every(byte => byte === 0));
    assert.ok(f.auth.cookie.some(byte => byte !== 0), "Caller still owns its original cookie");
  });
  await fixture(async f => {
    const channel = f.open();
    channel.push(Buffer.of(0x6c));
    await until(() => channel.destroyed, 12000);
    assert.equal(f.contacts(), 0);
    const alive = f.open();
    alive.push(hello(f.forwarding.options.cookie));
    await until(() => alive.output().length === 15);
    f.client.emit("close");
    await until(() => alive.destroyed && f.sockets.size === 0);
  });
  const ended = new AbortController(); ended.abort();
  const expiredClient = new EventEmitter();
  assert.throws(() => attachBuiltinX11Forwarding(expiredClient,
    {screen:0, cookie:crypto.randomBytes(16), signal:ended.signal}), /has ended/);
  assert.equal(expiredClient.listenerCount("x11"), 0);
  await fixture(async f => {
    const controller = new AbortController(); let disposed = 0;
    f.forwarding.close();
    const forwarding = attachBuiltinX11Forwarding(f.client,
      {...f.auth, signal:controller.signal, dispose:() => { disposed++; }});
    const channel = f.open();
    channel.push(hello(forwarding.options.cookie));
    await until(() => channel.output().length === 15);
    controller.abort(); forwarding.close();
    await until(() => channel.destroyed && f.sockets.size === 0);
    assert.equal(disposed, 1);
    assert.equal(f.client.listenerCount("x11"), 0);
    assert.ok(forwarding.options.cookie.every(byte => byte === 0));
  });
  for (const cookie of [Buffer.alloc(0), Buffer.alloc(15), "invalid"]) {
    const client = new EventEmitter();
    assert.throws(() => attachBuiltinX11Forwarding(client, {screen:0, cookie}), /invalid/);
    assert.equal(client.listenerCount("x11"), 0);
  }
}

async function realSsh() {
  const {privateKey} = crypto.generateKeyPairSync("rsa", {modulusLength:2048,
    privateKeyEncoding:{type:"pkcs1", format:"pem"}, publicKeyEncoding:{type:"pkcs1", format:"pem"}});
  for (const valid of [false, true]) await fixture(async f => {
    const peers = new Set();
    let forwarded, request, reply = Buffer.alloc(0), failure;
    const server = new Server({hostKeys:[privateKey]}, peer => {
      peers.add(peer);
      peer.on("error", error => {failure = error;});
      peer.on("authentication", auth => auth.accept());
      peer.on("ready", () => peer.on("session", accept => {
        const session = accept();
        session.on("x11", (acceptX11, _reject, options) => {request = options; acceptX11();});
        session.on("exec", acceptExec => {
          acceptExec();
          peer.x11("127.0.0.1", 1234, (error, stream) => {
            if (error) {failure = error; return;}
            forwarded = stream;
            stream.on("error", error => {failure = error;});
            stream.on("data", bytes => {reply = Buffer.concat([reply, bytes]);});
            const bytes = hello(Buffer.from(request.cookie.toString("ascii"), "hex"));
            if (!valid) bytes[32] ^= 1;
            stream.write(bytes.subarray(0, 13)); stream.write(bytes.subarray(13));
          });
        });
      }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const client = new Client();
    const forwarding = attachBuiltinX11Forwarding(client, f.auth);
    client.on("error", error => {failure = error;});
    try {
      await new Promise((resolve, reject) => {
        client.once("ready", resolve); client.once("error", reject);
        client.connect({host:"127.0.0.1", port:server.address().port, username:"fixture",
          password:"fixture", hostVerifier:() => true, readyTimeout:5000});
      });
      await new Promise((resolve, reject) => client.exec("fixture", {x11:forwarding.options},
        (error, channel) => {if (error) reject(error); else {channel.on("error", reject); resolve();}}));
      await until(() => forwarded);
      if (valid) {
        await until(() => reply.length === 15);
        assert.equal(reply.toString(), "X11-local-reply");
        assert.equal(f.contacts(), 1);
        assert.deepEqual(f.received[0].subarray(32, 48), f.auth.cookie);
      } else {
        await until(() => forwarded.destroyed || forwarded.incoming.state === "closed");
        assert.equal(f.contacts(), 0);
      }
      assert.ifError(failure);
    } finally {
      forwarding.close(); client.destroy();
      for (const peer of peers) peer.end();
      await new Promise(resolve => server.close(resolve));
    }
  });
}
(async () => {
  await synthetic(); await realSsh();
  console.log("PASS X11 substitute-cookie authentication, bounded split handshakes, both byte orders, backpressure, timeouts/capacity/cleanup and real SSH channel roundtrips");
})().catch(error => {console.error(error); process.exitCode = 1;});
