"use strict";
const assert = require("node:assert/strict");
const {EventEmitter} = require("node:events");
const {createHostPerformanceService, parseHostPerformance, HOST_PERFORMANCE_COMMAND} = require("../dist/services/host-performance-service");
const {handleHostPerformanceRoutes} = require("../dist/routes/host-performance-routes");
const {createSshCommandLimits} = require("../dist/infrastructure/ssh-command-limits");
const {detectMacShellIntegration,MACOS_SHELL_INTEGRATION} = require("../dist/terminal-shell-integration");
const output = cpu => `TERMA_PERF_V1
CPU
cpu ${cpu} 0 20 100 10 0 0 0 0 0
MEM
MemTotal: 4096 kB
MemAvailable: 1024 kB
LOAD
0.1 0.2 0.3 2/100 55
PROC
11 2.5 300 worker
22 1.0 100 service
11 2.5 300 worker
END
`;
const extended = ({cpu=100, rx=1000000, tx=500000, read=1000, write=2000, used=1000, dfUsed=1024}={}) => `TERMA_PERF_V2
CPU
cpu ${cpu} 0 20 100 10 0 0 0 0 0
MEM
MemTotal: 8192 kB
MemAvailable: 2048 kB
LOAD
0.1 0.2 0.3 2/100 55
NETDEV
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999999 1 0 0 0 0 0 0 999999 1 0 0 0 0 0 0
  eth0: ${rx} 10 0 0 0 0 0 0 ${tx} 10 0 0 0 0 0 0
 docker0: 5000 1 0 0 0 0 0 0 5000 1 0 0 0 0 0 0
DISKIO
   8       0 sda ${read} 0 ${read} 5 ${write} 0 ${write} 7 0 10 12
   8       1 sda1 ${read} 0 ${read} 5 ${write} 0 ${write} 7 0 10 12
   7       0 loop0 999 0 999 5 999 0 999 7 0 10 12
 253       0 dm-0 999 0 999 5 999 0 999 7 0 10 12
FILESYSTEMS
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sda1 40960 ${dfUsed} 20480 5% /
tmpfs 1024 ${used} 0 100% /run
/dev/sda1 40960 ${dfUsed} 20480 5% /snap/core
overlay 9999 ${used} 1 100% /var/lib/docker/overlay2/ignored
UPTIME
86400.00 100.00
PROC
11 2.5 300 worker
22 1.0 100 service
END
`;
const tick = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  for(const [value,expected] of [["Darwin\n",MACOS_SHELL_INTEGRATION],["Linux\n",""],["x".repeat(257),""]]){
    const stream=Object.assign(new EventEmitter(),{close(){this.emit("close");}});
    const result=detectMacShellIntegration({exec(command,callback){assert.equal(command,"uname -s");callback(null,stream);queueMicrotask(()=>{stream.emit("data",value);stream.emit("close");});}});
    assert.equal(await result,expected);
  }
  assert.equal(await detectMacShellIntegration({exec(_command,callback){callback(Error("denied"));}}),"");
  assert.equal(await detectMacShellIntegration({exec(){throw Error("closed");}}),"");
  const first = parseHostPerformance(output(100), 10000);
  assert.equal(first.snapshot.cpuPercent, null);
  assert.equal(first.snapshot.processes.length, 2);
  assert.equal(first.snapshot.memory.usedBytes, 3072 * 1024);
  assert.equal(parseHostPerformance(output(120), 12000, first.cpu).snapshot.cpuPercent, 100);
  assert.equal(parseHostPerformance("TERMA_PERF_V1\nUNSUPPORTED\n", 1).snapshot.supported, false);
  const legacy = parseHostPerformance(output(100), 1000);
  assert.equal(legacy.snapshot.network, null, "V1 peers remain readable"); assert.equal(legacy.snapshot.disks, null); assert.deepEqual(legacy.snapshot.filesystems, []);
  const firstExtended = parseHostPerformance(extended(), 10000);
  const firstSnapshot = firstExtended.snapshot;
  assert.equal(firstSnapshot.cpuPercent, null);
  assert.equal(firstSnapshot.network.rxBytesPerSec, null);
  assert.equal(firstSnapshot.network.txBytesPerSec, null);
  assert.equal(firstSnapshot.network.interfaces.length, 2, "loopback excluded but container interfaces included");
  assert.deepEqual(firstSnapshot.network.interfaces.map(item => item.name), ["eth0", "docker0"]);
  assert.equal(firstSnapshot.network.rxBytes, 1005000); assert.equal(firstSnapshot.network.txBytes, 505000);
  assert.equal(firstSnapshot.disks.devices.length, 1, "partition, loop and device-mapper counters do not double count");
  assert.equal(firstSnapshot.disks.devices[0].name, "sda");
  assert.equal(firstSnapshot.disks.readBytes, 1000 * 512); assert.equal(firstSnapshot.disks.writeBytes, 2000 * 512);
  assert.equal(firstSnapshot.disks.readBytesPerSec, null);
  assert.equal(firstSnapshot.filesystems.length, 1, "root and device-backed filesystems only, deduplicated by mount");
  assert.deepEqual(firstSnapshot.filesystems[0], {mount:"/", totalBytes:40960 * 1024, usedBytes:1048576, availableBytes:20480 * 1024, usedPercent:2.5});
  assert.equal(firstSnapshot.uptimeSeconds, 86400);
  const secondExtended = parseHostPerformance(extended({cpu:120, rx:1001000, tx:500500, read:1002, write:2004}), 11000, firstExtended.counters);
  assert.equal(secondExtended.snapshot.cpuPercent, 100);
  assert.equal(secondExtended.snapshot.network.rxBytesPerSec, 1000, "aggregate receive rate excludes the unchanged bridge");
  assert.equal(secondExtended.snapshot.network.txBytesPerSec, 500);
  assert.equal(secondExtended.snapshot.network.interfaces.find(item => item.name === "eth0").rxBytesPerSec, 1000);
  assert.equal(secondExtended.snapshot.network.interfaces.find(item => item.name === "docker0").rxBytesPerSec, 0);
  assert.equal(secondExtended.snapshot.disks.readBytesPerSec, 1024); assert.equal(secondExtended.snapshot.disks.writeBytesPerSec, 2048);
  assert.equal(parseHostPerformance(extended({rx:100}), 11000, firstExtended.counters).snapshot.network.interfaces.find(item => item.name === "eth0").rxBytesPerSec, null, "counter reset cannot produce a negative speed");
  assert.equal(parseHostPerformance(extended({rx:100}).replace("NETDEV\n", "NETDEV\n  eth0: bad\n").replace("    lo: 999999 1 0 0 0 0 0 0 999999 1 0 0 0 0 0 0\n", ""), 11000).snapshot.network.rxBytesPerSec, null);
  assert.equal(parseHostPerformance(extended().replace(/docker0:.*\n/, ""), 11000).snapshot.network.interfaces.length, 1);
  assert.equal(parseHostPerformance(extended().replace("/dev/sda1 40960", "overlay 40960"), 11000).snapshot.filesystems.length, 1, "an overlay root remains visible");
  const mac = `TERMA_PERF_V1
DARWIN
CPU
CPU usage: 10.00% user, 5.00% sys, 85.00% idle
MEM
12884901888
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 10000.
Pages inactive: 20000.
Pages speculative: 30000.
LOAD
{ 1.25 2.50 3.75 }
PROC
42 12.5 300 zsh
42 12.5 300 zsh
END`;
  const darwin = parseHostPerformance(mac, 12345);
  assert.equal(darwin.snapshot.cpuPercent, 15);
  assert.equal(darwin.snapshot.memory.usedBytes, 12884901888 - 60000 * 16384);
  assert.deepEqual(darwin.snapshot.load, [1.25, 2.5, 3.75]);
  assert.equal(darwin.snapshot.network, null); assert.equal(darwin.snapshot.disks, null);
  const macExtended = `${mac}
NETDEV
Name       Mtu   Network       Address            Ipkts Ierrs    Ibytes    Opkts Oerrs     Obytes  Coll
lo0   16384 <Link#1>                        10 0 1234 10 0 5678 0
en0   1500  <Link#5>     aa:bb:cc:dd:ee:ff   100 0 100000 50 0 50000 0
en0   1500  aa:bb::1                       100 0 100000 50 0 50000 0
FILESYSTEMS
Filesystem 1024-blocks      Used Available Capacity iused ifree %iused Mounted on
/dev/disk3s1s1 409600 104857 204800 34% 0 0 0 /
/dev/disk3s1s1 409600 2048 204800 1% 0 0 0 /System/Volumes/VM
UPTIME
{ sec = 100, usec = 0 } Tue Jan  1 00:00:00 2026
END`;
  const macParsed = parseHostPerformance(macExtended, 160000);
  assert.equal(macParsed.snapshot.network.interfaces.length, 1, "only link-layer netstat rows are counted");
  assert.equal(macParsed.snapshot.network.interfaces[0].name, "en0");
  assert.equal(macParsed.snapshot.network.rxBytes, 100000); assert.equal(macParsed.snapshot.uptimeSeconds, 60);
  assert.equal(macParsed.snapshot.filesystems.length, 2, "macOS device-backed volumes and root remain readable");
  assert.equal(darwin.snapshot.processes.length, 1);
  assert.equal(darwin.cpu, undefined, "macOS samples do not inherit Linux CPU counters");
  for (const invalid of [mac.replace("85.00%", "185.00%"), mac.replace("16384 bytes", "0 bytes"), mac.replace("Pages free: 10000.", "Pages free: NaN.")])
    assert.throws(() => parseHostPerformance(invalid, 1));
  for (const text of ["bad", output(1).replace("4096", "-1"), output(1).replace("0.1 0.2 0.3", "NaN 0 0"), "x".repeat(65537)])
    assert.throws(() => parseHostPerformance(text, 1));
  assert.doesNotMatch(HOST_PERFORMANCE_COMMAND, /kill|cmdline|args=|sudo/);
  let stopped;
  const controller = new AbortController(), guard = createSshCommandLimits({signal:controller.signal, maxOutputBytes:4}, error => {stopped = error;});
  assert.equal(guard.accept("中"), true);
  assert.equal(guard.accept("ab"), false);
  assert.equal(stopped.code, "SSH_OUTPUT_LIMIT");
  guard.dispose(); controller.abort();
  assert.equal(stopped.code, "SSH_OUTPUT_LIMIT");
  let time = 10000, calls = 0, pending, signal, rejectCommand;
  const service = createHostPerformanceService({now:() => time, run:(_connection, command, timeout, options) => {
    calls++; signal = options.signal;
    assert.equal(command, HOST_PERFORMANCE_COMMAND); assert.equal(timeout, 8000); assert.equal(options.maxOutputBytes, 65536);
    return new Promise((resolve, reject) => {pending = resolve; rejectCommand = reject;});
  }});
  const connection = {id:1, ssh_host:"review.test"};
  const a = new AbortController(), b = new AbortController();
  const one = service.sample(connection, a.signal), two = service.sample(connection, b.signal);
  assert.equal(calls, 1);
  a.abort(); await assert.rejects(one, {name:"AbortError"});
  assert.equal(signal.aborted, false);
  pending({status:0, stdout:extended({cpu:100})});
  await two;
  await service.sample(connection); assert.equal(calls, 1, "samples within one second share cached snapshot");
  time += 999; await service.sample(connection); assert.equal(calls, 1);
  time += 1;
  const refreshed = service.sample(connection); assert.equal(calls, 2, "one-second refresh can fetch a fresh sample");
  pending({status:0, stdout:extended({cpu:120, rx:1001000, tx:500500, read:1002, write:2004})});
  const fresh = await refreshed;
  assert.equal(fresh.network.rxBytesPerSec, 1000, "real service keeps the previous interface counters");
  assert.equal(fresh.disks.writeBytesPerSec, 2048);
  time += 1000;
  const failed = service.sample(connection); rejectCommand(Error("private command details"));
  await assert.rejects(failed);
  await assert.rejects(service.sample(connection)); assert.equal(calls, 3, "failed samples keep backoff without presenting stale success");
  time += 1000;
  const c = new AbortController(), canceled = service.sample(connection, c.signal);
  c.abort(); await assert.rejects(canceled, {name:"AbortError"}); assert.equal(signal.aborted, true);
  await tick();
  const changed = service.sample({...connection, ssh_host:"changed.test"});
  pending({status:0, stdout:extended({cpu:140, rx:999999999})}); const changedSnapshot = await changed;
  assert.equal(changedSnapshot.cpuPercent, null, "changed host cannot inherit previous CPU baseline");
  assert.equal(changedSnapshot.network.rxBytesPerSec, null, "changed host cannot inherit previous network counters");
  assert.equal(changedSnapshot.disks.readBytesPerSec, null, "changed host cannot inherit previous disk counters");
  service.dispose();

  let active = 0;
  const busy = createHostPerformanceService({run:(_c, _command, _t, options) => {
    active++;
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(Object.assign(Error(), {name:"AbortError"})), {once:true}));
  }});
  const jobs = Array.from({length:8}, (_, index) => busy.sample({id:index + 1}).catch(() => {}));
  assert.equal(active, 8); await assert.rejects(busy.sample({id:9}), {code:"PERFORMANCE_BUSY"});
  busy.dispose(); await Promise.all(jobs);

  const req = Object.assign(new EventEmitter(), {method:"GET"});
  const res = Object.assign(new EventEmitter(), {destroyed:false});
  let authorized = false, unlocked = false, sampled = false, reply;
  const port = {
    requireEncryptionUnlocked:() => {unlocked = true;},
    authorizeConnection:(_request, id) => {authorized = true; assert.equal(unlocked, true); return {id};},
    sample:async c => {sampled = true; assert.equal(authorized, true); return {id:c.id};},
    sendJson:(_response, value, status = 200) => {reply = {value, status};}
  };
  assert.equal(await handleHostPerformanceRoutes(req, res, "/api/connections/1/host-performance", port), true);
  assert.deepEqual(reply, {value:{id:1}, status:200}); assert.equal(sampled, true);
  assert.equal(req.listenerCount("aborted"), 0); assert.equal(res.listenerCount("close"), 0);
  await assert.rejects(handleHostPerformanceRoutes(req, res, "/api/connections/1/host-performance",
    {...port, requireEncryptionUnlocked:() => {throw Error("locked");}}), /locked/);
  await assert.rejects(handleHostPerformanceRoutes(req, res, "/api/connections/1/host-performance",
    {...port, authorizeConnection:() => {throw Error("forbidden");}}), /forbidden/);
  await handleHostPerformanceRoutes(req, res, "/api/connections/1/host-performance",
    {...port, sample:async () => {throw Error("secret remote stderr");}});
  assert.deepEqual(reply, {value:{code:"PERFORMANCE_UNAVAILABLE"}, status:502});
  for (const path of ["/api/connections/0/host-performance", "/api/connections/-1/host-performance", "/api/connections/1/host-performance/evil"])
    assert.equal(await handleHostPerformanceRoutes(req, res, path, port), false);
  console.log("Host performance parsing, bounded shared sampling, cancellation and authorized route checks passed.");
})().catch(error => {console.error(error); process.exitCode = 1;});
