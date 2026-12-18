"use strict";

// Dedicated emulator only. All connections and payloads belong to this check;
// no credentials or topology from the user's workspace are read.
const assert = require("node:assert/strict");
const net = require("node:net");
const {randomUUID} = require("node:crypto");
const {device, delay, createRuntimeFixture} = require("./check-runtime.cjs");

async function openNetworkServices(cdp) {
  const fixture = await createRuntimeFixture();
  const key = "__termaNetworkServices";
  const marker = "NETWORK_" + randomUUID();
  let connectionId, forwardId, forwardedPort, ownsShellState = false;
  const trustIds = new Set();
  const api = (route, method = "GET", body) => cdp.evaluate(`fetch(${JSON.stringify(route)},{
    method:${JSON.stringify(method)},headers:{'Content-Type':'application/json'},
    signal:AbortSignal.timeout(15000)${body === undefined ? "" : ",body:" + JSON.stringify(JSON.stringify(body))}
  }).then(async r=>({status:r.status,data:await r.json()}))`);
  const wait = async (check, message) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return;
      await delay(100);
    }
    throw new Error(message);
  };
  const echo = () => new Promise((resolve, reject) => {
    const socket = net.connect(forwardedPort, "127.0.0.1", () => socket.write(marker));
    let value = "";
    const timer = setTimeout(() => socket.destroy(new Error("Forward did not respond")), 3000);
    socket.once("error", reject);
    socket.on("data", data => {
      value += data.toString();
      if (value.length >= marker.length) {
        try { assert.equal(value, marker); resolve(); }
        catch (error) { reject(error); }
        finally { socket.destroy(); }
      }
    });
    socket.once("close", () => {
      clearTimeout(timer);
      if (value !== marker) reject(new Error("Forward closed before its echo"));
    });
  });
  const sftp = async () => {
    const route = `/api/connections/${connectionId}/sftp/download?path=/hello.txt`;
    const result = await cdp.evaluate(`fetch(${JSON.stringify(route)},{signal:AbortSignal.timeout(15000)})
      .then(async r=>({status:r.status,text:await r.text()}))`);
    assert.equal(result.status, 200);
    assert.equal(result.text, fixture.files.get("/hello.txt").toString());
  };
  const shell = async () => {
    ownsShellState = true;
    assert.equal(await cdp.evaluate(`new Promise(resolve=>{
      const state=window.${key}={text:'',closed:false};
      const ws=state.socket=new WebSocket(location.origin.replace('http:','ws:')+
        '/ws/terminal?id='+${connectionId}+'&cols=80&rows=24');
      const timer=setTimeout(()=>{ws.close();resolve(false)},15000);
      ws.onclose=()=>{state.closed=true;clearTimeout(timer);resolve(false)};
      ws.onerror=()=>{clearTimeout(timer);resolve(false)};
      ws.onmessage=async e=>{
        state.text+=typeof e.data==='string'?e.data:await e.data.text();
        if(state.text.includes('TERMA_ANDROID_SSH_READY')){clearTimeout(timer);resolve(true);}
      };
    })`), true, "The APK did not open its synthetic SSH shell");
  };
  async function close() {
    const failures = [];
    const cleanup = async action => { try { await action(); } catch (error) { failures.push(error); } };
    if (ownsShellState)
      await cleanup(() => cdp.evaluate(`window.${key}?.socket?.close();delete window.${key};true`));
    if (forwardId) await cleanup(async () =>
      assert.equal((await api(`/api/forwards/${forwardId}/stop`, "POST", {})).status, 200));
    if (connectionId) await cleanup(async () =>
      assert.equal((await api(`/api/connections/${connectionId}`, "DELETE")).status, 200));
    for (const id of trustIds) await cleanup(async () =>
      assert.equal((await api("/api/ssh/trusted-hosts", "DELETE", {id})).status, 200));
    if (forwardedPort) await cleanup(async () => device("forward", "--remove", `tcp:${forwardedPort}`));
    fixture.close();
    if (failures.length) throw new AggregateError(failures, "Network service cleanup failed");
  }
  try {
    assert.equal(await cdp.evaluate(`typeof window.${key}`), "undefined");
    const created = await api("/api/connections", "POST", {
      name:marker, ssh_host:"10.0.2.2", ssh_port:fixture.sshPort, ssh_user:"tester",
      auth_type:"password", ssh_password:"android-fixture-password", x11_mode:"off"
    });
    assert.equal(created.status, 201);
    connectionId = created.data.id;
    const preflight = await api("/api/ssh/preflight", "POST", {connection_id:connectionId});
    assert.equal(preflight.status, 409);
    assert.equal(preflight.data.challenge.fingerprint, fixture.fingerprint);
    assert.equal((await api("/api/ssh/host-trust", "POST",
      {token:preflight.data.challenge.token, mode:"persist"})).status, 200);
    const trusted = await api("/api/ssh/trusted-hosts");
    assert.equal(trusted.status, 200);
    for (const row of trusted.data.hosts || trusted.data) {
      if (row.port === fixture.sshPort && row.fingerprint === fixture.fingerprint) trustIds.add(row.id);
    }
    assert.equal(trustIds.size, 1, "The synthetic host trust record was not identified");
    await sftp();
    await shell();
    const forward = await api(`/api/connections/${connectionId}/forwards`, "POST", {
      mode:"local", bind_host:"127.0.0.1", bind_port:27353, target_host:"127.0.0.1",
      target_port:fixture.echoPort, service_name:marker
    });
    assert.equal(forward.status, 201);
    forwardId = forward.data.id;
    assert.equal((await api(`/api/forwards/${forwardId}/start`, "POST", {})).status, 200);
    forwardedPort = Number(device("forward", "tcp:0", "tcp:27353"));
    assert.ok(Number.isInteger(forwardedPort) && forwardedPort > 0);
    await echo().catch(error => { throw new Error("Initial forward: " + error.message, {cause:error}); });
    console.log("PASS APK initial synthetic SSH, SFTP and TCP forward");
    return {
      async verify(networkObservedAt = Date.now()) {
        await sftp();
        const recoveryStart = networkObservedAt;
        const recoveryLimit = process.argv.includes("--fast") ? 10000 : 45000;
        let recoveryError;
        do {
          try { await echo(); recoveryError = null; break; }
          catch (error) { recoveryError = error; }
          await delay(1000);
        } while (Date.now() - recoveryStart < recoveryLimit);
        if (recoveryError) {
          const health = await api(`/api/forwards/${forwardId}/health`, "POST", {});
          throw new Error(`Forward failed to recover within ${recoveryLimit}ms: ${JSON.stringify(health.data)}`,
            {cause:recoveryError});
        }
        assert.ok(Date.now() - recoveryStart <= recoveryLimit, "Recovery exceeded its network-event deadline");
        console.log(`PASS TCP forward ready ${Date.now() - recoveryStart}ms after observing the native network event`);
        const active = (await api('/api/connections')).data.find(row => row.id === connectionId).forwards.find(row => row.id === forwardId);
        await cdp.evaluate(`for(let i=0;i<3;i++)window.dispatchEvent(new Event('terma:android-network-available'));true`);
        await delay(1500);
        const preserved = (await api('/api/connections')).data.find(row => row.id === connectionId).forwards.find(row => row.id === forwardId);
        assert.equal(preserved.started_at, active.started_at, 'Network events must preserve an already running listener');
        assert.equal(preserved.status, 'running');
        await echo();
        const retained = await cdp.evaluate(`window.${key}.socket.readyState===WebSocket.OPEN`);
        // Emulator fallback routing can preserve sockets. Record that outcome
        // instead of calling a network callback proof of disconnected recovery.
        if (!retained) await shell();
        const offset = fixture.stats.inputs.length;
        await cdp.evaluate(`window.${key}.socket.send(${JSON.stringify(marker)});true`);
        await wait(() => fixture.stats.inputs.slice(offset).join("").includes(marker), "SSH input did not reach its peer");
        fixture.disconnect();
        await wait(() => cdp.evaluate(`window.${key}.closed`), "Upstream SSH termination did not reach the APK");
        await wait(() => fixture.stats.channels.size === 0, "The terminated peer retained an SSH shell");
        // New bytes distinguish a fresh SFTP session from cached metadata/data.
        fixture.files.set("/hello.txt", Buffer.from(marker + "_AFTER_PEER_LOSS"));
        await sftp();
        await shell();
        assert.equal(fixture.stats.channels.size, 1, "Explicit reconnect created duplicate shells");
        assert.equal((await api(`/api/forwards/${forwardId}/stop`, "POST", {})).status, 200);
        await assert.rejects(echo(), /Forward|ECONN/);
        await cdp.evaluate(`window.dispatchEvent(new Event('terma:android-network-available'));true`);
        await delay(1500);
        await assert.rejects(echo(), /Forward|ECONN/);
        const stopped = (await api("/api/connections")).data
          .find(connection => connection.id === connectionId).forwards.find(forward => forward.id === forwardId);
        assert.equal(stopped.restore, 0, "A network event must preserve manual stop intent");
        assert.equal(stopped.status, "stopped");
        console.log(`PASS APK Wi-Fi event with SSH/SFTP/TCP forwarding (live SSH retained=${retained}); upstream termination, fresh SFTP, explicit SSH reopen and forward stop`);
      },
      close
    };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Network service setup and cleanup failed"); }
    throw error;
  }
}

module.exports = {openNetworkServices};
