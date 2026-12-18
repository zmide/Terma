"use strict";
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {createAndroidSerialPort} = require("../dist/services/android-serial-service");
const policy = require("../dist/infrastructure/distribution-policy");
const original = policy.isAndroidDistribution;
const {isAndroidLocalRequest, requireAndroidLocalHardwareRequest} = require("../dist/infrastructure/android-local-request");
const {handleSystemRoutes} = require("../dist/routes/system-routes");
const {handleRemoteProfileRoutes} = require("../dist/routes/remote-profile-routes");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const device = randomUUID(), path = `usb:${device}:0`;
const options = {path, baudRate:115200, dataBits:8, stopBits:1, parity:"none", autoOpen:false};
function fixture() {
  let next = 0;
  const records = new Map(), closed = [], opens = [];
  const native = {
    request(text) {
      const value = JSON.parse(text);
      if (value.action === "list") return JSON.stringify({ports:[{path, friendlyName:"中文 USB", manufacturer:"Fixture"}]});
      if (value.action === "open") {
        const id = ++next;
        opens.push(value); records.set(id, {state:"OPENING", reads:[], writes:[]});
        return JSON.stringify({id});
      }
      if (value.action === "close") {closed.push(value.id); records.delete(value.id); return "{}";}
      if (value.action === "status") return JSON.stringify(records.get(value.id) || {error:"USB_SERIAL_NOT_FOUND"});
      throw new Error("Unexpected fixture call");
    },
    read(id) {return records.get(id).reads.shift() || Buffer.alloc(0);},
    write(id, bytes) {records.get(id).writes.push(Buffer.from(bytes));}
  };
  return {Port:createAndroidSerialPort(native), native, records, closed, opens};
}
async function eventually(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await delay(15);
  assert.ok(predicate(), "Asynchronous state did not settle");
}
async function main() {
  policy.isAndroidDistribution = () => true;
  try {
    const req = (origin, host = "127.0.0.1:8099") => ({headers:{origin,host}});
    assert.equal(isAndroidLocalRequest(req("http://127.0.0.1:8099")), true);
    for (const source of [undefined, "", "null", "https://127.0.0.1:8099", "http://localhost:8099",
      "http://127.0.0.1:8099/", "http://127.0.0.1:8099/path", "http://user@127.0.0.1:8099",
      "http://127.0.0.1:8098", "https://office.app.5ddd.com:44989", ["http://127.0.0.1:8099"]]) {
      assert.equal(isAndroidLocalRequest(req(source)), false);
      assert.throws(() => requireAndroidLocalHardwareRequest(req(source)), error => error.statusCode === 403);
    }
    let calls = 0;
    for (const method of ["GET", "POST"]) {
      await assert.rejects(handleSystemRoutes({...req(undefined), method}, {}, "/api/serial/ports",
        {listSerialPorts() {calls++;}, sendJson() {}}), error => error.statusCode === 403);
    }
    await assert.rejects(handleRemoteProfileRoutes({...req("https://relay.invalid"), method:"POST"}, {},
      "/api/remote-profiles/1/test", {getRemoteProfile:() => ({protocol:"serial"}), testRemoteTerminalProfile() {calls++;}}),
      error => error.statusCode === 403);
    assert.equal(calls, 0, "Denied requests must not touch the driver");
    policy.isAndroidDistribution = () => false;
    assert.doesNotThrow(() => requireAndroidLocalHardwareRequest(req(undefined)));
  } finally {policy.isAndroidDistribution = original;}
  {
    const f = fixture(), port = new f.Port({...options, parity:"even", xon:true, xoff:true}), data = [], errors = [];
    port.on("data", bytes => data.push(bytes)); port.on("error", error => errors.push(error));
    let opened = 0, ended = 0; port.on("close", () => ended++);
    port.open(error => {assert.ifError(error); opened++;});
    f.records.get(1).state = "OPEN";
    const bytes = Buffer.from("中文\u0000data");
    f.records.get(1).reads.push(bytes.subarray(0, 1), bytes.subarray(1));
    await eventually(() => Buffer.concat(data).equals(bytes));
    assert.equal(opened, 1); assert.equal(f.opens[0].parity, 2); assert.equal(f.opens[0].flow, 2);
    port.write(Buffer.alloc(100000, 0xa5));
    assert.deepEqual(f.records.get(1).writes.map(value => value.length), [65536,34464]);
    f.records.get(1).state = "FAILED"; f.records.get(1).failure = "USB_SERIAL_ACCESS";
    await eventually(() => errors.length === 1);
    assert.equal(errors[0].message, "USB_SERIAL_ACCESS"); assert.deepEqual(f.closed, [1]); assert.equal(ended, 1);
    port.destroy(); port.close(); assert.deepEqual(f.closed, [1]);
    assert.equal((await f.Port.list())[0].friendlyName, "中文 USB");
  }
  for (const invalid of [{path:"/dev/bus/usb/1"}, {path:`usb:${device}:16`}, {parity:"arbitrary"},
    {xon:true}, {xoff:true}, {xon:true,xoff:true,rtscts:true}]) {
    const f = fixture(), port = new f.Port({...options,...invalid});
    const error = await new Promise(resolve => port.open(resolve));
    assert.match(error.message, /INVALID/); assert.equal(f.opens.length, 0);
  }
  {
    const f = fixture(), port = new f.Port(options);
    let callbacks = 0, closes = 0;
    port.on("close", () => closes++);
    port.open(error => {assert.match(error.message, /CLOSED/); callbacks++;});
    port.close(); await delay(100);
    assert.equal(callbacks, 1); assert.equal(closes, 1); assert.deepEqual(f.closed, [1]);
  }
  for (const mode of ["write", "read", "status"]) {
    const f = fixture(), port = new f.Port(options), errors = [];
    port.on("error", error => errors.push(error));
    port.open(error => assert.ifError(error)); f.records.get(1).state = "OPEN";
    await delay(30);
    if (mode === "write") {f.native.write = () => {throw new Error("sensitive driver text");}; port.write(Buffer.from("do not retry"));}
    if (mode === "read") f.native.read = () => Buffer.alloc(32769);
    if (mode === "status") f.records.get(1).state = "CORRUPT";
    await eventually(() => errors.length === 1);
    assert.equal(errors[0].message, "USB_SERIAL_IO"); assert.deepEqual(f.closed, [1]);
  }
  console.log("PASS Android serial adapter: local request gates, route rejection, raw bytes, options, bounded IO, ownership, cancellation and failures");
}
module.exports = {checkAndroidSerial:main};
if (require.main === module) main().catch(error => {console.error(error); process.exitCode = 1;});
