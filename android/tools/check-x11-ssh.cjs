"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {spawn, execFile} = require("node:child_process");
const execute = require("node:util").promisify(execFile);
const viewport = process.argv.includes("--viewport");
const workspace = process.argv.includes("--workspace");
const dimensions = process.argv.find(value => value.startsWith("--size="))?.slice(7) || "1280x1024";
assert.match(dimensions, /^\d+x\d+$/);
const [width, height] = dimensions.split("x").map(Number);
assert.ok(width >= 640 && width <= 8192 && height >= 480 && height <= 8192 &&
  width * height <= 16_777_216);
assert.ok(!workspace || dimensions === "1280x1024",
  "Ordinary X11 workspace uses its default dimensions");
const halfWidth = Math.floor(width / 2), halfHeight = Math.floor(height / 2);
const ui = require("./x11-ui-driver.cjs");
const {generateKeyPairSync, randomUUID} = require("node:crypto");
const {Server} = require("ssh2");
const {openDevTools, device, delay} = require("./check-runtime.cjs");
const {receiveRemotePosixCommand} = require("../../scripts/remote-posix-test-helper");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL;
const output = process.env.TERMA_ANDROID_CHECK_DIR;
assert.match(serial || "", /^emulator-\d+$/);
assert.ok(output, "An owned output directory is required");
function reader(stream) {
  let bytes = Buffer.alloc(0), resolve, failure;
  stream.on("data", data => { bytes = Buffer.concat([bytes, data]); if (bytes.length > 131072) stream.destroy(); resolve?.(); });
  stream.on("close", () => { failure = Error("X11 channel closed"); resolve?.(); });
  stream.on("error", error => { failure = error; resolve?.(); });
  return async (length, timeout = 8000) => {
    const end = Date.now() + timeout;
    while (bytes.length < length) {
      if (failure) throw failure;
      assert.ok(Date.now() < end, "Native X11 response timeout");
      await Promise.race([new Promise(done => { resolve = done; }), delay(50)]);
      resolve = null;
    }
    const value = bytes.subarray(0, length); bytes = bytes.subarray(length); return value;
  };
}
async function nativeClient(peer, cookie, valid, mode, onPainted = () => {}) {
  const channel = await new Promise((resolve, reject) => peer.x11("127.0.0.1", 6010,
    (error, stream) => error ? reject(error) : resolve(stream)));
  channel.on("error", () => {});
  const read = reader(channel), hello = Buffer.alloc(48);
  hello[0] = 108; hello.writeUInt16LE(11, 2); hello.writeUInt16LE(18, 6); hello.writeUInt16LE(16, 8);
  hello.write("MIT-MAGIC-COOKIE-1", 12); cookie.copy(hello, 32);
  if (!valid) hello[32] ^= 1;
  const closed = new Promise(resolve => channel.once("close", resolve));
  channel.write(hello.subarray(0, 13)); channel.write(hello.subarray(13)); hello.fill(0);
  if (!valid) { await Promise.race([closed, delay(5000).then(() => { throw Error("Substitute cookie was accepted"); })]); return; }
  const prefix = await read(8);
  assert.equal(prefix[0], 1, "Native X11 must accept the rewritten grant");
  const setup = await read(prefix.readUInt16LE(6) * 4);
  const root = 32 + ((setup.readUInt16LE(16) + 3) & ~3) + setup[21] * 8;
  assert.equal(setup.readUInt16LE(root + 20), width);
  assert.equal(setup.readUInt16LE(root + 22), height);
  const base = setup.readUInt32LE(4), window = (base | 1) >>> 0, gc = (base | 2) >>> 0;
  const create = Buffer.alloc(32);
  create[0] = 1; create[1] = 24; create.writeUInt16LE(8, 2); create.writeUInt32LE(window, 4);
  create.writeUInt32LE(setup.readUInt32LE(root), 8); create.writeUInt16LE(width, 16); create.writeUInt16LE(height, 18);
  create.writeUInt16LE(1, 22); create.writeUInt32LE(setup.readUInt32LE(root + 32), 24); channel.write(create);
  const map = Buffer.alloc(8); map[0] = 8; map.writeUInt16LE(2, 2); map.writeUInt32LE(window, 4); channel.write(map);
  if (process.argv.includes("--input") || workspace || viewport) {
    const select = Buffer.alloc(16); select[0] = 2; select.writeUInt16LE(4, 2);
    select.writeUInt32LE(window, 4); select.writeUInt32LE(1 << 11, 8); select.writeUInt32LE(79, 12);
    const focus = Buffer.alloc(12); focus[0] = 42; focus.writeUInt16LE(3, 2); focus.writeUInt32LE(window, 4);
    const sync = Buffer.from([43, 0, 1, 0]); channel.write(select); channel.write(focus); channel.write(sync);
    const focused = await read(32); assert.equal(focused[0], 1);
    // X SECURITY deliberately ignores an untrusted client's focus takeover.
    // PointerRoot still delivers actual user input to its own window beneath the pointer.
    assert.equal(focused.readUInt32LE(8), mode === "untrusted" ? 1 : window);
  }
  const graphics = Buffer.alloc(16); graphics[0] = 55; graphics.writeUInt16LE(4, 2);
  graphics.writeUInt32LE(gc, 4); graphics.writeUInt32LE(window, 8); channel.write(graphics);
  const colors = [0xe53935, 0x43a047, 0x1e88e5, 0xfdd835];
  for (let i = 0; i < 4; i++) {
    const change = Buffer.alloc(16); change[0] = 56; change.writeUInt16LE(4, 2); change.writeUInt32LE(gc, 4);
    change.writeUInt32LE(4, 8); change.writeUInt32LE(colors[i], 12); channel.write(change);
    const fill = Buffer.alloc(20); fill[0] = 70; fill.writeUInt16LE(5, 2); fill.writeUInt32LE(window, 4);
    fill.writeUInt32LE(gc, 8); fill.writeUInt16LE(i % 2 * halfWidth, 12); fill.writeUInt16LE(Math.floor(i / 2) * halfHeight, 14);
    fill.writeUInt16LE(halfWidth, 16); fill.writeUInt16LE(halfHeight, 18); channel.write(fill);
    const image = Buffer.alloc(20); image[0] = 73; image[1] = 2; image.writeUInt16LE(5, 2);
    image.writeUInt32LE(window, 4); image.writeUInt16LE(i % 2 * halfWidth + 32, 8);
    image.writeUInt16LE(Math.floor(i / 2) * halfHeight + 32, 10); image.writeUInt16LE(1, 12); image.writeUInt16LE(1, 14);
    image.writeUInt32LE(0xffffffff, 16); channel.write(image);
    const reply = await read(32); assert.equal(reply[0], 1, `GetImage denied: ${reply[1]}`);
    assert.equal(reply.readUInt32LE(4), 1); assert.equal((await read(4)).readUInt32LE(0) & 0xffffff, colors[i]);
  }
  onPainted();
  if (workspace || viewport) {
    let observed = 0;
    for (let count = 0; count < 20 && observed !== 7; count++) {
      const event = await read(32, 30000), type = event[0] & 127;
      if (type === 34) continue;
      assert.ok(type >= 4 && type <= 6, "Unexpected native touch event " + type);
      const expected = viewport ? device("shell", "run-as", "com.zmide.terma", "cat", "files/x11-viewport-expected")
        .trim().split(",").map(Number) : [192,160];
      assert.equal(expected.length, 2);
      assert.ok(Math.abs(event.readInt16LE(20) - expected[0]) <= 2);
      assert.ok(Math.abs(event.readInt16LE(22) - expected[1]) <= 2);
      if (type === 6) observed |= 1;
      else if (type === 4 && event[1] === 1) observed |= 2;
      else if (type === 5 && event[1] === 1) observed |= 4;
    }
    assert.equal(observed, 7, "Native Surface touch did not reach the SSH client");
    if (process.argv.includes("--keys")) {
      const expected = [38,-38,114,-114,36,-36,37,54,-54,-37];
      const actual = [];
      while (actual.length < expected.length) {
        const event = await read(32, 20000).catch(error => { error.message += " observed keys=" + JSON.stringify(actual); throw error; }), type = event[0] & 127;
        if (type === 34 || type === 6) continue;
        assert.ok(type === 2 || type === 3, "Unexpected key event: " + type);
        actual.push((type === 2 ? 1 : -1) * event[1]);
      }
      assert.deepEqual(actual, expected, "Physical keys and native on-screen commands must reach the SSH X client");
    }
    const change = Buffer.alloc(16); change[0] = 56; change.writeUInt16LE(4, 2);
    change.writeUInt32LE(gc, 4); change.writeUInt32LE(4, 8); change.writeUInt32LE(0xb31ddd, 12);
    const fill = Buffer.alloc(20); fill[0] = 70; fill.writeUInt16LE(5, 2);
    fill.writeUInt32LE(window, 4); fill.writeUInt32LE(gc, 8);
    fill.writeUInt16LE(width, 16); fill.writeUInt16LE(height, 18);
    channel.write(change); channel.write(fill);
  }
  if (process.argv.includes("--input")) {
    let observed = 0, detachEvents = 0;
    const receivedEvents = [];
    for (let count = 0; count < 20 && (observed !== 31 || detachEvents !== 15); count++) {
      const event = await read(32).catch(error => {
        error.message += ` (native input mask=${observed}; events=${JSON.stringify(receivedEvents)})`;
        throw error;
      }), type = event[0] & 127;
      receivedEvents.push([type, event[1], event.readInt16LE(20), event.readInt16LE(22)]);
      if (type === 34) { assert.ok([0, 1].includes(event[4]), "Unexpected mapping notification"); continue; }
      assert.ok(type >= 2 && type <= 6, "Unexpected X input event: " + type);
      assert.equal(event.readUInt32LE(8), setup.readUInt32LE(root));
      assert.equal(event.readUInt32LE(12), window);
      assert.equal(event.readInt16LE(20), 192); assert.equal(event.readInt16LE(22), 160);
      if (type === 4 && event[1] === 2) detachEvents |= 1;
      else if (type === 5 && event[1] === 2) detachEvents |= 2;
      else if (type === 2 && event[1] === 39) detachEvents |= 4;
      else if (type === 3 && event[1] === 39) detachEvents |= 8;
      else if (type === 6 && event.readInt16LE(20) === 192 && event.readInt16LE(22) === 160) observed |= 1;
      else if (type === 4 && event[1] === 1) observed |= 2;
      else if (type === 5 && event[1] === 1) observed |= 4;
      else if (type === 2 && event[1] === 38) observed |= 8;
      else if (type === 3 && event[1] === 38) observed |= 16;
    }
    assert.equal(observed, 31, "Native keyboard/mouse input did not reach the SSH X client");
    const scroll = [], textKeys = [];
    while (scroll.length < 8) {
      const event = await read(32), type = event[0] & 127;
      if (type === 34 || type === 6) continue;
      // X server keyboard work procedures and pointer queues can interleave.
      // Still verify every key and wheel event, including each class's order.
      if (type === 2 || type === 3) {
        textKeys.push({down:type === 2, code:event[1]});
        assert.ok(textKeys.length <= 6, "Extra composed-text events while awaiting wheel delivery");
        continue;
      }
      assert.ok(type === 4 || type === 5, "Unexpected wheel event " + type);
      scroll.push((type === 4 ? 1 : -1) * event[1]);
    }
    assert.deepEqual(scroll, [4,-4,5,-5,6,-6,7,-7], "Wheel axes/direction must reach the SSH X client");
    while (textKeys.length < 6) {
      const event = await read(32), type = event[0] & 127;
      if (type === 34 || type === 6) continue;
      assert.ok(type === 2 || type === 3, "Unexpected composed-text event " + type);
      textKeys.push({down:type === 2, code:event[1]});
    }
    // Independently resolve the core events through the actual server keymap.
    channel.write(Buffer.from([101,0,2,0,8,248,0,0]));
    let mapping;
    for (;;) {
      mapping = await read(32);
      if ((mapping[0] & 127) === 34) continue;
      assert.equal(mapping[0], 1, "GetKeyboardMapping failed");
      break;
    }
    const keysyms = await read(mapping.readUInt32LE(4) * 4), actualText = [];
    for (let i=0;i<textKeys.length;i+=2) {
      assert.equal(textKeys[i].down, true); assert.equal(textKeys[i+1].down, false);
      assert.equal(textKeys[i].code, textKeys[i+1].code);
      actualText.push(keysyms.readUInt32LE((textKeys[i].code - 8) * mapping[1] * 4));
    }
    assert.deepEqual(actualText, [0x61,0x1004e2d,0x101f642], "Composed scalars must reach the real X client");
    assert.equal(detachEvents, 15, "Surface detach did not release the held key and button");
    if (mode === "trusted") {
      channel.write(Buffer.from([44, 0, 1, 0]));
      const keyState = await read(40); assert.equal(keyState[0], 1); assert.equal(keyState.readUInt32LE(4), 2);
      for (const key of [38, 39])
        assert.equal(keyState[8 + Math.floor(key / 8)] & (1 << (key % 8)), 0, "A key remained pressed");
      const pointer = Buffer.alloc(8); pointer[0] = 38; pointer.writeUInt16LE(2, 2); pointer.writeUInt32LE(window, 4);
      channel.write(pointer); const position = await read(32); assert.equal(position[0], 1);
      assert.equal(position.readInt16LE(16), 192); assert.equal(position.readInt16LE(18), 160);
      assert.equal(position.readUInt16LE(24) & 0x700, 0, "A mouse button remained pressed");
    }
    const change = Buffer.alloc(16); change[0] = 56; change.writeUInt16LE(4, 2);
    change.writeUInt32LE(gc, 4); change.writeUInt32LE(4, 8); change.writeUInt32LE(0xb31ddd, 12);
    const fill = Buffer.alloc(20); fill[0] = 70; fill.writeUInt16LE(5, 2); fill.writeUInt32LE(window, 4);
    fill.writeUInt32LE(gc, 8); fill.writeUInt16LE(width, 16); fill.writeUInt16LE(height, 18);
    channel.write(change); channel.write(fill);
  }
  return {closed};
}
async function check(mode) {
  let cdp, id, instrument, outcome, drawn = false, painted = false, checkedBad = false, failure, primary;
  const connectionName = `X11 SSH ${randomUUID()}`;
  const peers = new Set();
  const {privateKey} = generateKeyPairSync("rsa", {modulusLength:2048, privateKeyEncoding:{type:"pkcs1", format:"pem"}});
  const server = new Server({hostKeys:[privateKey]}, peer => {
    peers.add(peer); peer.on("error", error => { failure ||= error; }); peer.on("close", () => peers.delete(peer));
    peer.on("authentication", auth => auth.method === "password" && auth.password === "x11-test" ? auth.accept() : auth.reject());
    peer.on("ready", () => peer.on("session", accept => {
      const session = accept(); let cookie;
      session.on("pty", acceptPty => acceptPty()); session.on("env", acceptEnv => acceptEnv?.());
      session.on("x11", (acceptX11, _reject, request) => {
        cookie = Buffer.from(request.cookie.toString("ascii"), "hex"); assert.equal(cookie.length, 16); acceptX11();
      });
      session.on("exec", (acceptExec, _reject, info) => {
        const channel = acceptExec();
        receiveRemotePosixCommand(info.command === "sh -s" ? "/bin/sh -s" : info.command, channel, command => {
          channel.write(command.includes("TERMA_X11_DISPLAY") ? "TERMA_X11_DISPLAY=localhost:10.0\nTERMA_X11_XAUTH=/usr/bin/xauth\n" : "Linux\n");
          channel.exit(0); channel.end();
        });
      });
      session.on("shell", acceptShell => {
        const terminal = acceptShell(); terminal.write("ANDROID_X11_SSH_READY\r\n");
        (async () => {
          assert.ok(cookie); await nativeClient(peer, cookie, false); checkedBad = true;
          // Do not await channel closure before recording the successful pixel roundtrip.
          const {closed} = await nativeClient(peer, cookie, true, mode, () => { painted = true; });
          drawn = true; cookie.fill(0); await closed;
        })().catch(error => { failure ||= error; console.error("X11 fixture peer:", error.message); });
      });
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},
    {method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'},${body ? `body:JSON.stringify(${JSON.stringify(body)})` : ""}})
    .then(async r=>({status:r.status,data:await r.json()}))`);
  try {
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    if (workspace && require("./check-native.cjs").nodes().some(node => /^(Stop X11|停止 X11)$/.test(node.text)))
      await ui.stopDisplay();
    cdp = await openDevTools();
    const created = await api("/api/connections", "POST", {name:connectionName, ssh_host:"10.0.2.2",
      ssh_port:server.address().port, ssh_user:"fixture", auth_type:"password", ssh_password:"x11-test", x11_mode:mode});
    assert.equal(created.status, 201, JSON.stringify(created)); id = created.data.id;
    const preflight = await api("/api/ssh/preflight", "POST", {connection_id:id});
    assert.equal(preflight.status, 409, JSON.stringify(preflight));
    assert.equal((await api("/api/ssh/host-trust", "POST", {token:preflight.data.challenge.token, mode:"once"})).status, 200);
    if (workspace) {
      cdp.close();
      await ui.openDisplay();
      ui.assertActionsVisible();
      await ui.returnToWorkspace();
      cdp = await openDevTools();
    } else {
    let report = "";
    instrument = spawn(adb, ["-s", serial, "shell", "am", "instrument", "-w", "-e", "class", "com.zmide.terma.NativeX11SshTest",
      "-e", "x11Width", String(width), "-e", "x11Height", String(height),
      "-e", "x11Viewport", String(viewport), "-e", "x11Mode", mode, "-e", "x11Input", String(process.argv.includes("--input")), "-e", "x11Engine", process.argv.includes("--production") ? "production" : "fixture",
      "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner"], {windowsHide:true, env:process.env});
    instrument.stdout.on("data", bytes => { report += bytes; }); instrument.stderr.on("data", bytes => { report += bytes; });
    outcome = new Promise((resolve, reject) => { instrument.once("error", reject); instrument.once("exit", code => resolve({code, report})); });
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      try {
        if (device("shell", "run-as", "com.zmide.terma", "ls", "files").split(/\s+/).includes("x11-ssh-ready"))
          ready = device("shell", "run-as", "com.zmide.terma", "cat", "files/x11-ssh-ready") === mode;
      } catch {}
      if (instrument.exitCode !== null) throw Error("Private X11 test exited before readiness:\n" + report);
      if (!ready) await delay(100);
    }
    assert.ok(ready, "Private X11 host did not become ready");
    // Instrumentation can recreate the Activity/WebView; reconnect the live target.
    cdp.close();
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    }
    const opened = await cdp.evaluate(`(()=>{window.__x11Socket=new WebSocket(location.origin.replace('http:','ws:')+'/ws/terminal?id='+${id}+'&cols=80&rows=24');
      window.__x11Text='';window.__x11Socket.onmessage=async e=>{
        const text=typeof e.data==='string'?e.data:await e.data.text();window.__x11Text+=text;
        if(text.charCodeAt(0)===0&&text.slice(1,7)==='TERMA:'){
          const message=JSON.parse(text.slice(7));
          if(message.type==='terminal-host-trust')window.__x11Socket.send(JSON.stringify({type:'terminal-host-trust-reply',id:message.id,mode:'once'}));
        }
      };return true})()`);
    assert.ok(opened);
    if (workspace) {
      for (let i = 0; i < 200 && !painted && !failure; i++) await delay(100);
      assert.ifError(failure); assert.ok(painted, "SSH client did not paint");
      // Synchronous adb/UI dumps must not block this process's live SSH server.
      await execute(process.execPath, [require.resolve("./x11-ui-driver.cjs"), "--touch", mode,
        ...(process.argv.includes("--keys") ? ["--keys"] : [])],
        {windowsHide:true, env:process.env, timeout:120000, maxBuffer:1024*1024});
      for (let i = 0; i < 400 && !drawn && !failure; i++) await delay(100);
      assert.ifError(failure); assert.ok(drawn, "Native touch acknowledgment did not arrive");
      await ui.pixels("touch-" + mode, Array(4).fill(0xb31ddd));
      await ui.stopDisplay();
      assert.equal((await api("/api/auth/status")).status,200);
      await ui.openDisplay();
      device("shell","input","keyevent","KEYCODE_HOME");
      await delay(1500);
      assert.ok(!device("shell","ps","-A").includes("com.zmide.terma:x11"),"Background display survived");
      device("shell","am","start","-n","com.zmide.terma/.MainActivity");
      cdp.close(); cdp = await openDevTools();
      assert.equal((await api("/api/auth/status")).status,200);
      console.log("PASS Product X11 entry: real SSH pixels, native touch/key acknowledgment, explicit stop/reopen and background revocation");
    } else {
    let timeout;
    const result = await Promise.race([outcome, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error("Instrumentation timed out")), 120000);
    })]).finally(() => clearTimeout(timeout));
    fs.mkdirSync(output, {recursive:true}); fs.writeFileSync(path.join(output, `x11-ssh-${dimensions}-${mode}.txt`), result.report);
    assert.equal(result.code, 0); assert.match(result.report, /OK \(1 test\)/, result.report);
    }
    assert.ifError(failure); assert.ok(checkedBad && drawn);
    if (viewport) console.log("PASS X11 native pinch/pan pixels, matching SSH mouse coordinates, no gesture clicks, zoom controls, Fit and visible chrome");
    if (process.argv.includes("--input")) console.log("PASS Bounded native input reaches real SSH X client and produces an Android pixel acknowledgment");
    console.log(`PASS ${process.argv.includes("--production") ? "Production engine" : "Fixture engine"} ${dimensions}: APK Node/SSH2 -> native ${mode} SECURITY grant -> real X client pixels; bad substitute rejected; native exit leaves Node alive`);
  } catch (error) { primary = error; throw error; }
  finally {
    if (instrument && instrument.exitCode === null) { device("shell", "am", "force-stop", "com.zmide.terma"); await outcome; }
    cdp?.close();
    if (workspace) try {
      if (require("./check-native.cjs").nodes().some(node => /^(Stop X11|停止 X11)$/.test(node.text)))
        await ui.stopDisplay();
    } catch (error) { failure ||= error; }
    for (const peer of peers) peer.end();
    await new Promise(resolve => server.close(resolve));
    if (id) try {
      device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
      cdp = await openDevTools();
      const removed = await api(`/api/connections/${id}`, "DELETE");
      assert.ok([200, 204].includes(removed.status), "Temporary X11 connection cleanup failed");
      const logs = await api("/api/logs");
      assert.equal(logs.status, 200);
      const paths = logs.data.connections.filter(item => item.name === connectionName)
        .flatMap(item => item.logs.map(log => log.path));
      if (paths.length) {
        const cleared = await api("/api/logs/delete", "POST", {paths});
        assert.equal(cleared.status, 200); assert.deepEqual(cleared.data.errors, []);
        assert.equal(cleared.data.deleted.length, paths.length);
      }
    } catch (error) { failure ||= error; }
    finally { cdp?.close(); }
    device("forward", "--remove", `tcp:${process.env.TERMA_ANDROID_DEBUG_PORT || 18125}`);
    if (failure && !primary) throw failure;
  }
}
(async () => { await check("trusted"); await check("untrusted"); })().catch(error => {console.error(error); process.exitCode = 1;});
