"use strict";

const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {createAndroidLocalTerminals} = require("../dist/services/android-local-terminal-service");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  let next = 0, partial = true;
  const children = new Map(), events = [];
  const binding = {
    spawn(cols, rows) {children.set(++next, {cols, rows, output:[], writes:[], exited:false}); return next;},
    read(id) {return children.get(id).output.shift();},
    write(id, data) {const size = partial ? Math.min(2, data.length) : data.length; children.get(id).writes.push(data.subarray(0, size)); return size;},
    resize(id, cols, rows) {Object.assign(children.get(id), {cols, rows});},
    exited:id => children.get(id).exited,
    close:id => children.delete(id)
  };
  const service = createAndroidLocalTerminals(binding, event => events.push(event));
  const other = createAndroidLocalTerminals(binding, () => {});
  const options = () => ({id:randomUUID(), profile:"shell", elevated:false, cols:80, rows:24});
  try {
    for (const input of [{profile:"sh;id"}, {elevated:true}, {cols:Infinity}, {rows:0}, {id:"../file"}]) {
      assert.throws(() => service.request("start", {...options(), ...input}), /INVALID/);
    }
    const first = options(); service.request("start", first);
    assert.throws(() => other.request("write", {id:first.id, data:"id"}), /NOT_FOUND/);
    assert.throws(() => other.request("close", {id:first.id}), /NOT_FOUND/);
    assert.throws(() => service.request("start", first), /INVALID/);
    assert.throws(() => service.request("write", {id:first.id, data:"界".repeat(22000)}), /INVALID/);
    service.request("write", {id:first.id, data:"中文abcdef"});
    const record = children.get(1);
    // Split a UTF-8 codepoint across native read boundaries, then exceed the per
    // tick output budget before exit. All final bytes still precede exit.
    const bytes = Buffer.from("你好");
    record.output.push(bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4),
      ...Array.from({length:8}, () => Buffer.from("trailing")));
    for (let i = 0; i < 50 && Buffer.concat(record.writes).length < Buffer.byteLength("中文abcdef"); i++) await delay(20);
    assert.equal(Buffer.concat(record.writes).toString(), "中文abcdef", "Short native writes are retried without loss");
    partial = false; record.exited = true;
    for (let i = 0; i < 50 && !events.some(event => event.type === "exit"); i++) await delay(20);
    assert.equal(events.filter(event => event.type === "data").map(event => event.data).join(""), "你好" + "trailing".repeat(8));
    assert.equal(events.at(-1).type, "exit");
    assert.equal(children.size, 0);
    for (let index = 0; index < 12; index++) service.request("start", options());
    assert.throws(() => service.request("start", options()), /INVALID/);
    service.dispose();
    assert.equal(children.size, 0, "Owner disposal closes every native handle");
    assert.throws(() => service.request("profiles"), /NOT_FOUND/);
    console.log("Android terminal boundaries passed: validation, ownership, UTF-8, bounded output, short writes, exit and cleanup");
  } finally {service.dispose(); other.dispose();}
}
module.exports = {checkAndroidLocalTerminals:main};
if (require.main === module) main().catch(error => {console.error(error); process.exitCode = 1;});
