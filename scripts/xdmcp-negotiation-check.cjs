"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {Duplex, PassThrough} = require("node:stream");
const {mock} = require("node:test");
const {readXdmcpResponse, requireXdmcpCookie, xdmcpQueryPacket, xdmcpLoopbackRequest,
  xdmcpManagePacket, xdmcpKeepAlivePacket} = require("../dist/infrastructure/xdmcp-protocol");
const {XdmcpNegotiation} = require("../dist/services/xdmcp-negotiation");
const {XdmcpSshRelay, xdmcpRelayCommand} = require("../dist/infrastructure/xdmcp-ssh-relay");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function word(number) {const bytes = Buffer.alloc(2); bytes.writeUInt16BE(number); return bytes;}
function cardinal(number) {const bytes = Buffer.alloc(4); bytes.writeUInt32BE(number); return bytes;}
function array(value) {const bytes = Buffer.from(value); return Buffer.concat([word(bytes.length), bytes]);}
function packet(opcode, ...fields) {
  const body = Buffer.concat(fields);
  return Buffer.concat([word(1), word(opcode), word(body.length), body]);
}
const willing = () => packet(5, array(""), array("display-manager"), array("Ready"));
function accept(cookie, id = 27, authorization = "MIT-MAGIC-COOKIE-1") {
  return packet(8, cardinal(id), array(""), array(""), array(authorization), array(cookie));
}
const frame = bytes => Buffer.concat([word(bytes.length), bytes]);
function fixture() {
  const packets = [], authorized = [], ended = [];
  let closes = 0;
  const session = new XdmcpNegotiation(91, {
    send:bytes => packets.push(Buffer.from(bytes)),
    authorize:cookie => authorized.push({borrowed:cookie, copy:Buffer.from(cookie)}),
    close:() => {closes++;}
  }, code => ended.push(code), 15, 50);
  return {session, packets, authorized, ended, closes:() => closes};
}
async function checkXdmcpNegotiation() {
  assert.deepEqual(xdmcpQueryPacket(), Buffer.from([0, 1, 0, 2, 0, 1, 0]));
  const expected = packet(7, word(91), Buffer.from([1]), word(0), Buffer.from([1]),
    array(Buffer.from([127,0,0,1])), array(""), array(""), Buffer.from([1]),
    array("MIT-MAGIC-COOKIE-1"), array("Terma"));
  assert.deepEqual(xdmcpLoopbackRequest(91), expected);
  assert.deepEqual(xdmcpManagePacket(91, 27), packet(10, cardinal(27), word(91), array("Terma")));
  assert.deepEqual(xdmcpKeepAlivePacket(91, 27), packet(13, word(91), cardinal(27)));
  for (const invalid of [-1, 65536, 1.5, NaN]) assert.throws(() => xdmcpLoopbackRequest(invalid));
  for (const invalid of [0, -1, 0x100000000, NaN]) assert.throws(() => xdmcpKeepAlivePacket(91, invalid));
  const cookie = crypto.randomBytes(16);
  const cases = [
    [willing(),"willing"], [packet(6,array("host"),array("No")),"unwilling"],
    [accept(cookie),"accept"], [packet(9,array("No"),array(""),array("")),"decline"],
    [packet(11,cardinal(27)),"refuse"], [packet(12,cardinal(27),array("Failed")),"failed"],
    [packet(14,Buffer.from([1]),cardinal(27)),"alive"]
  ];
  for (const [bytes, kind] of cases) {
    assert.equal(readXdmcpResponse(bytes).kind,kind);
    for(let length=0;length<bytes.length;length++) assert.throws(()=>readXdmcpResponse(bytes.subarray(0,length)));
    assert.throws(()=>readXdmcpResponse(Buffer.concat([bytes,Buffer.from([0])])),/INVALID_PACKET/);
    const trailing=Buffer.concat([bytes,Buffer.from([0])]); trailing.writeUInt16BE(trailing.length-6,4);
    assert.throws(()=>readXdmcpResponse(trailing),/INVALID_PACKET/);
  }
  assert.throws(()=>readXdmcpResponse(packet(14,Buffer.from([2]),cardinal(27))));
  assert.throws(()=>readXdmcpResponse(packet(3)));
  assert.throws(()=>readXdmcpResponse(Buffer.alloc(8193)));
  const copied=readXdmcpResponse(accept(cookie)); const retained=requireXdmcpCookie(copied);
  copied.cookie.fill(0); assert.deepEqual(retained,cookie); retained.fill(0);
  for(const bytes of [accept(Buffer.alloc(0)),accept(cookie,0),accept(cookie,27,"XDM-AUTHORIZATION-1"),
    packet(8,cardinal(27),array("authentication"),array(""),array("MIT-MAGIC-COOKIE-1"),array(cookie))])
    assert.throws(()=>requireXdmcpCookie(readXdmcpResponse(bytes)),/AUTHORIZATION_UNSUPPORTED/);

  mock.timers.enable({apis:["setTimeout"]});
  try {
  const f=fixture();
  try {
    f.session.start(); assert.equal(f.packets.length,1);
    assert.throws(()=>f.session.start(),/ALREADY_STARTED/);
    f.session.receive(willing()); assert.equal(f.session.phase,"request");
    assert.deepEqual(f.packets.at(-1),expected);
    f.session.receive(accept(cookie)); assert.equal(f.session.phase,"manage");
    assert.deepEqual(f.authorized[0].copy,cookie);
    assert.deepEqual(f.authorized[0].borrowed,Buffer.alloc(16),"Borrowed authorization bytes must be cleared");
    f.session.receive(accept(cookie)); assert.equal(f.authorized.length,1);
    f.session.connected(); assert.equal(f.session.phase,"running");
    f.session.receive(accept(cookie)); assert.equal(f.authorized.length,1);
    mock.timers.tick(50);
    assert.equal(f.packets.at(-1).readUInt16BE(2),13);
    f.session.receive(packet(14,Buffer.from([1]),cardinal(27)));
    const count=f.packets.length;
    mock.timers.tick(25); assert.equal(f.packets.length,count,"Alive resets dormancy, not the fast retry interval");
    f.session.close(); f.session.close();
    assert.equal(f.closes(),1); assert.deepEqual(f.ended,["XDMCP_STOPPED"]);
    f.session.receive(willing()); assert.equal(f.session.phase,"closed");
  } finally {f.session.close();}
  for(const failure of ["declined","failed","refuse","changed","malformed","authentication","cookie","ended"]) {
    const next=fixture(); next.session.start();
    try {
      if(failure==="declined") next.session.receive(packet(9,array("No"),array(""),array("")));
      else if(failure==="malformed") next.session.receive(packet(5));
      else if(failure==="authentication") next.session.receive(packet(5,array("XDM"),array("host"),array("")));
      else {
        next.session.receive(willing());
        next.session.receive(accept(failure==="cookie" ? Buffer.alloc(0) : cookie));
        if(failure==="failed")next.session.receive(packet(12,cardinal(27),array("No desktop")));
        if(failure==="refuse")next.session.receive(packet(11,cardinal(27)));
        if(failure==="changed")next.session.receive(accept(crypto.randomBytes(16),28));
        if(failure==="ended"){next.session.connected();mock.timers.tick(50);
          next.session.receive(packet(14,Buffer.from([0]),cardinal(0)));}
      }
      assert.equal(next.session.phase,"closed",failure);
      assert.equal(next.closes(),1); assert.equal(next.ended.length,1);
    }finally{next.session.close();}
  }
  const silent=fixture();
  try {
    silent.session.start();
    for(let retry=0;retry<3;retry++)mock.timers.tick(15);
    assert.equal(silent.packets.length,3); assert.deepEqual(silent.ended,["XDMCP_TIMEOUT"]);
    silent.session.receive(willing());assert.equal(silent.packets.length,3);
  } finally {silent.session.close();}
  const keepalive=fixture();
  try {
    keepalive.session.start();keepalive.session.receive(willing());
    keepalive.session.receive(accept(cookie));keepalive.session.connected();
    mock.timers.tick(50);
    for(let retry=0;retry<3;retry++)mock.timers.tick(15);
    assert.deepEqual(keepalive.ended,["XDMCP_TIMEOUT"]);
  } finally {keepalive.session.close();}
  const stopped=[], cancelled=[];
  let cancelling;
  cancelling=new XdmcpNegotiation(91,{
    send:bytes=>stopped.push(bytes.readUInt16BE(2)),
    authorize:()=>cancelling.close(),
    close:()=>{}
  },code=>cancelled.push(code),15,50);
  cancelling.start();cancelling.receive(willing());cancelling.receive(accept(cookie));
  assert.equal(cancelling.phase,"closed");assert.deepEqual(stopped,[2,7]);
  assert.deepEqual(cancelled,["XDMCP_STOPPED"]);
  } finally {mock.timers.reset();}
  await checkRelay();
  console.log("PASS XDMCP packet boundaries, loopback-only requests, session identity/cookies, bounded retries/keepalive, cancellation and SSH framing/backpressure");
}

async function checkRelay() {
  for(const invalid of [0,-1,65536,1.1,"177","177;id"])assert.throws(()=>xdmcpRelayCommand(invalid));
  function peer(block=false) {
    const writes=[];
    const channel=new Duplex({read(){},write(bytes,_encoding,done){writes.push(Buffer.from(bytes));if(!block)done();}});
    channel.stderr=new PassThrough(); channel.close=()=>channel.destroy(); channel.on("error",()=>{});
    let pending;
    const client={exec(command,callback){assert.match(command,/^\/bin\/sh -c /);pending=()=>callback(null,channel);}};
    return {client,channel,writes,release:()=>pending()};
  }
  const p=peer(), received=[], borrowed=[], ended=[];const relay=new XdmcpSshRelay(p.client,177);
  relay.on("ended",value=>ended.push(value));relay.on("packet",bytes=>{
    received.push(Buffer.from(bytes));borrowed.push(bytes);
  });
  relay.start();assert.throws(()=>relay.start());assert.throws(()=>relay.send(xdmcpQueryPacket()));
  p.release();
  const ready = new Promise(resolve=>relay.once("ready",resolve));
  for(const byte of Buffer.from("TERMA_XDMCP_V1\n"))p.channel.push(Buffer.from([byte]));
  await ready;
  relay.send(xdmcpQueryPacket());
  for(const byte of frame(willing()))p.channel.push(Buffer.from([byte]));
  await sleep(5);assert.deepEqual(p.writes,[frame(xdmcpQueryPacket())]);assert.deepEqual(received,[willing()]);
  assert.ok(borrowed.every(bytes=>bytes.every(value=>value===0)),"Delivered frames must be cleared");
  assert.throws(()=>relay.send(packet(8)),/INVALID_PACKET/);
  relay.close();relay.close();assert.deepEqual(ended,["XDMCP_STOPPED"]);
  const late=peer(), stopped=new XdmcpSshRelay(late.client,177);stopped.start();stopped.close();
  late.release();assert.equal(late.channel.destroyed,true);
  late.channel.emit("error",Error("Late shutdown error"));
  for(const bytes of [Buffer.from("NO_TERMA_XDMCP\n"),Buffer.concat([Buffer.from("TERMA_XDMCP_V1\n"),word(8193)]),
    Buffer.concat([Buffer.from("TERMA_XDMCP_V1\n"),word(0)])]) {
    const f=peer(), reasons=[], r=new XdmcpSshRelay(f.client,177);r.on("ended",code=>reasons.push(code));
    r.start();f.release();f.channel.push(bytes);await sleep(5);
    assert.deepEqual(reasons,["XDMCP_RELAY_FRAME"]);assert.equal(f.channel.destroyed,true);
  }
  const blocked=peer(true), reasons=[], r=new XdmcpSshRelay(blocked.client,177);
  r.on("ended",code=>reasons.push(code));r.start();blocked.release();
  blocked.channel.push(Buffer.from("TERMA_XDMCP_V1\n"));await sleep(5);
  for(let index=0;index<10000&&!reasons.length;index++)r.send(xdmcpQueryPacket());
  assert.deepEqual(reasons,["XDMCP_RELAY_BACKPRESSURE"]);
  const consumer=peer(), rejected=[], broken=new XdmcpSshRelay(consumer.client,177);
  broken.on("ended",code=>rejected.push(code));broken.on("packet",()=>{throw Error("Consumer failed");});
  broken.start();consumer.release();
  consumer.channel.push(Buffer.concat([Buffer.from("TERMA_XDMCP_V1\n"),frame(willing())]));
  await sleep(5);assert.deepEqual(rejected,["XDMCP_RELAY_CONSUMER_FAILED"]);
}
module.exports={checkXdmcpNegotiation, packet, array, cardinal, word, frame};
if(require.main===module)checkXdmcpNegotiation().catch(error=>{console.error(error);process.exitCode=1;});
