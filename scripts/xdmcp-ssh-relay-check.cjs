"use strict";

// Authorized Linux host; temporary loopback UDP peer and SSH channels only. No files or system settings.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {Client} = require("ssh2");
const net = require("node:net");
const {randomBytes} = require("node:crypto");
const {XdmcpSshSession} = require("../dist/services/xdmcp-ssh-session");
const {XdmcpSshRelay} = require("../dist/infrastructure/xdmcp-ssh-relay");
const {XdmcpNegotiation} = require("../dist/services/xdmcp-negotiation");
const {buildRemotePosixCommand} = require("../dist/remote-posix");
const {shellQuote} = require("../dist/sftp-encoding");
const host = process.env.TERMA_TEST_SSH_HOST || "192.168.31.76";
assert.ok(["192.168.31.76", "192.168.31.77"].includes(host));
const knownKeys = fs.readFileSync(path.join(os.homedir(), ".ssh", "known_hosts"), "utf8")
  .split(/\r?\n/).map(line=>line.split(/\s+/))
  .filter(fields=>fields[0]?.split(",").includes(host)).map(fields=>fields[2]);
assert.ok(knownKeys.length, "Requires a previously verified SSH host key");
const peer = String.raw`import json, os, selectors, socket, struct, sys
display_check = len(sys.argv) == 2 and sys.argv[1] == "display"
display = 91
display_socket = None
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(("127.0.0.1", 0))
poll = selectors.DefaultSelector()
poll.register(s, selectors.EVENT_READ)
poll.register(0, selectors.EVENT_READ)
def arr(value):
    return struct.pack("!H", len(value)) + value
def packet(code, body):
    return struct.pack("!HHH", 1, code, len(body)) + body
cookie = os.urandom(16)
counts = [0, 0, 0, 0]
print(s.getsockname()[1], flush=True)
try:
    running = True
    while running:
        for key, _ in poll.select(15):
            if key.fileobj == 0:
                os.read(0, 1)
                running = False
                break
            data, address = s.recvfrom(8193)
            version, code, length = struct.unpack_from("!HHH", data)
            assert address[0] == "127.0.0.1" and version == 1 and length == len(data) - 6
            body = data[6:]
            if code == 2:
                assert body == b"\x00"
                counts[0] += 1
                reply = packet(5, arr(b"") + arr(b"fixture") + arr(b"Ready"))
            elif code == 7:
                display = struct.unpack_from("!H", body)[0]
                assert (100 <= display <= 199) if display_check else display == 91
                assert body == struct.pack("!HBHBH", display, 1, 0, 1, 4) + b"\x7f\x00\x00\x01" + arr(b"") + arr(b"") + b"\x01" + arr(b"MIT-MAGIC-COOKIE-1") + arr(b"Terma")
                counts[1] += 1
                reply = packet(8, struct.pack("!I", 27) + arr(b"") + arr(b"") + arr(b"MIT-MAGIC-COOKIE-1") + arr(cookie))
            elif code == 10:
                assert body == struct.pack("!IH", 27, display) + arr(b"Terma")
                counts[2] += 1
                if display_check and display_socket is None:
                    hello = struct.pack("<BBHHHHH", 108, 0, 11, 0, 18, 16, 0) + b"MIT-MAGIC-COOKIE-1\x00\x00" + cookie
                    invalid = socket.create_connection(("127.0.0.1", 6000 + display), timeout=4)
                    invalid.sendall(hello[:-1] + bytes([hello[-1] ^ 1]))
                    assert invalid.recv(1) == b""
                    invalid.close()
                    display_socket = socket.create_connection(("127.0.0.1", 6000 + display), timeout=4)
                    display_socket.sendall(hello[:7])
                    display_socket.sendall(hello[7:])
                    def receive(length):
                        result = bytearray()
                        while len(result) < length:
                            part = display_socket.recv(length - len(result))
                            assert part
                            result.extend(part)
                        return bytes(result)
                    prefix = receive(8)
                    assert prefix[0] == 1 and struct.unpack_from("<H", prefix, 2)[0] == 11
                    receive(struct.unpack_from("<H", prefix, 6)[0] * 4)
                    payload = bytes(range(256)) * 1024
                    display_socket.sendall(payload)
                    assert receive(len(payload)) == payload
                    print("DISPLAY_READY", flush=True)
                continue
            elif code == 13:
                assert counts[2] and body == struct.pack("!HI", display, 27)
                counts[3] += 1
                reply = packet(14, b"\x01" + struct.pack("!I", 27))
            else:
                raise ValueError("opcode")
            s.sendto(reply, address)
    print(json.dumps(counts), flush=True)
finally:
    if display_socket is not None:
        display_socket.close()
    poll.close()
    s.close()
`;
const pause = ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check, timeout=10000) {
  const deadline=Date.now()+timeout;
  while(!check()) {assert.ok(Date.now()<deadline,"Remote relay did not settle");await pause(10);}
}
async function connect() {
  const ssh = new Client();
  try {
    await new Promise((resolve,reject)=>ssh.once("ready",resolve).once("error",reject).connect({
      host,port:22,username:"root",privateKey:fs.readFileSync(path.join(os.homedir(),".ssh","id_rsa_junruo")),
      readyTimeout:10000,hostVerifier:key=>knownKeys.includes(key.toString("base64"))
    }));
    return ssh;
  } catch (error) {ssh.destroy(); throw error;}
}
async function assertRemoteProcessExited(ssh, pid) {
  assert.ok(Number.isSafeInteger(pid)&&pid>1);
  let gone=false;
  const deadline=Date.now()+3000;
  while(!gone&&Date.now()<deadline) {
    const code=await new Promise((resolve,reject)=>ssh.exec(`/bin/kill -0 ${pid} 2>/dev/null`,
      (error,channel)=>{
        if(error)return reject(error);
        channel.on("data",()=>{});channel.stderr.on("data",()=>{});
        channel.on("error",reject);channel.on("close",resolve);
      }));
    gone=code===1;if(!gone)await pause(50);
  }
  assert.ok(gone,"The owned remote relay process survived session closure");
}
async function displaySession(control) {
  const sockets = new Set(), cookie = randomBytes(16);
  let contacts = 0, disposed = 0, displayPort, session, manager, output = "", diagnostic = "", exited, relayPid;
  const server = net.createServer(socket => {
    contacts++; sockets.add(socket); socket.once("close",()=>sockets.delete(socket));socket.on("error",()=>{});
    let header = Buffer.alloc(0), accepted = false;
    socket.on("data", bytes => {
      if (accepted) {socket.write(bytes);return;}
      header = Buffer.concat([header,bytes]);
      if(header.length<48)return;
      assert.deepEqual(header.subarray(32,48),cookie);
      const setup = Buffer.alloc(40);setup[0]=1;setup.writeUInt16LE(11,2);setup.writeUInt16LE(8,6);
      accepted=true;socket.write(setup);
      if(header.length>48)socket.write(header.subarray(48));
      header.fill(0);
    });
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const ssh = await connect();
  try {
    manager = await new Promise((resolve,reject)=>control.exec(
      buildRemotePosixCommand("exec python3 -I -u -c "+shellQuote(peer)+" display"),
      (error,channel)=>error?reject(error):resolve(channel)));
    manager.on("data",bytes=>{output+=bytes.toString();assert.ok(output.length<512);});
    manager.stderr.on("data",bytes=>{diagnostic+=bytes.toString();assert.ok(diagnostic.length<4096);});
    manager.on("error",error=>{throw error;});manager.once("close",code=>{exited=code;});
    await until(()=>output.includes("\n"));
    const forward = ssh.forwardIn.bind(ssh);
    ssh.forwardIn = (address,port,callback) => {displayPort=port;return forward(address,port,callback);};
    const execute = ssh.exec.bind(ssh);
    ssh.exec = (command,callback) => execute(buildRemotePosixCommand(
      `printf 'TERMA_RELAY_PID:%s\\n' "$$" >&2; exec ${command}`),(error,channel)=>{
      if(!error) {
        let report="";
        channel.stderr.on("data",bytes=>{
          report+=bytes.toString();assert.ok(report.length<4096);
          const match=/^TERMA_RELAY_PID:(\d+)\n/.exec(report);
          if(match)relayPid=Number(match[1]);
        });
      }
      callback(error,channel);
    });
    session = new XdmcpSshSession(ssh,Number(output.split("\n")[0]),{
      host:"127.0.0.1",port:server.address().port,screen:0,cookie,dispose:()=>{disposed++;}
    });
    const ended=[];let connected=0;
    session.on("ended",code=>ended.push(code));session.on("connected",()=>{connected++;});
    session.start();
    await until(()=>output.includes("DISPLAY_READY")||ended.length,15000);
    assert.deepEqual(ended,[],diagnostic);
    assert.equal(session.phase,"running");assert.equal(connected,1);assert.equal(contacts,1);
    session.close();await until(()=>sockets.size===0);
    assert.equal(disposed,1);assert.deepEqual(ended,["XDMCP_STOPPED"]);
    // The remote listener belongs to the destroyed SSH connection, not the control connection.
    const check=String.raw`import socket,sys
s=socket.socket()
s.settimeout(1)
sys.exit(0 if s.connect_ex(("127.0.0.1",int(sys.argv[1]))) != 0 else 1)`;
    let removed=false;
    for(let attempt=0;attempt<30&&!removed;attempt++) {
      const code=await new Promise((resolve,reject)=>control.exec(buildRemotePosixCommand(
        "exec python3 -I -c "+shellQuote(check)+" "+displayPort),(error,channel)=>{
        if(error)return reject(error);
        channel.on("data",()=>{});channel.stderr.on("data",()=>{});channel.on("error",reject);channel.on("close",resolve);
      }));
      removed=code===0;if(!removed)await pause(50);
    }
    assert.ok(removed,"The dedicated SSH display listener survived closure");
    await assertRemoteProcessExited(control,relayPid);
    manager.end();await until(()=>exited!==undefined);
    assert.equal(exited,0,diagnostic);assert.equal(diagnostic,"");
    const counts=JSON.parse(output.trim().split("\n").at(-1));
    assert.ok(counts.slice(0,3).every(count=>count>=1));
    console.log("PASS real Linux XDMCP SSH return: manager-owned Cookie, rejected forgery before local contact, X11-setup gate, 256 KiB duplex and remote listener removal; protocol fixture, not desktop login");
  } finally {
    session?.close();ssh.destroy();manager?.end();manager?.close();cookie.fill(0);
    for(const socket of sockets)socket.destroy();
    await new Promise(resolve=>server.close(resolve));
  }
}
async function loopbackGuardCheck(ssh) {
  const program=String.raw`import json,os,selectors,socket
tcp=socket.socket()
for port in range(6100,6200):
    try:
        tcp.bind(("127.0.0.2",port))
        break
    except OSError:
        continue
else:
    raise ValueError("fixture port unavailable")
tcp.listen(1)
udp=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
udp.bind(("127.0.0.1",0))
poll=selectors.DefaultSelector()
poll.register(0,selectors.EVENT_READ)
poll.register(udp,selectors.EVENT_READ)
print(json.dumps([udp.getsockname()[1],port]),flush=True)
received=0
try:
    waiting=True
    while waiting:
        for key,_ in poll.select(8):
            if key.fileobj==0:
                os.read(0,1)
                waiting=False
            else:
                udp.recvfrom(8193)
                received+=1
    print(received,flush=True)
finally:
    tcp.close()
    udp.close()
    poll.close()
`;
  let peerChannel,relay,output="",diagnostic="",exited,ready=false;
  try {
    peerChannel=await new Promise((resolve,reject)=>ssh.exec(buildRemotePosixCommand(
      "exec python3 -I -u -c "+shellQuote(program)),(error,channel)=>error?reject(error):resolve(channel)));
    peerChannel.on("data",bytes=>{output+=bytes;assert.ok(output.length<128);});
    peerChannel.stderr.on("data",bytes=>{diagnostic+=bytes;assert.ok(diagnostic.length<4096);});
    peerChannel.on("error",error=>{diagnostic=error.message;});
    peerChannel.once("close",code=>{exited=code;});
    await until(()=>output.includes("\n"));
    const [udp,display]=JSON.parse(output.split("\n")[0]),ended=[];
    relay=new XdmcpSshRelay(ssh,udp,display);
    relay.once("ready",()=>{ready=true;});relay.once("ended",reason=>ended.push(reason));
    relay.start();await until(()=>ended.length,10000);
    assert.equal(ready,false,"A nonmatching listener must fail before sending any XDMCP requests");
    assert.deepEqual(ended,["XDMCP_RELAY_ENDED"]);
    peerChannel.end();await until(()=>exited!==undefined);
    assert.equal(exited,0,diagnostic);assert.equal(diagnostic,"");
    assert.equal(Number(output.trim().split("\n")[1]),0);
    console.log("PASS real Linux return-listener guard: rejects a different loopback binding before relay readiness/UDP traffic");
  } finally {relay?.close();peerChannel?.end();peerChannel?.close();}
}
async function main() {
  const ssh=await connect();let manager, relay, negotiation;
  let managerOutput="", managerError="", managerExit, managerClosed=false, ready=false, failure, relayPid;
  try {
    manager=await new Promise((resolve,reject)=>ssh.exec(
      buildRemotePosixCommand("exec python3 -I -u -c "+shellQuote(peer)),
      (error,channel)=>error?reject(error):resolve(channel)));
    manager.on("data",bytes=>{managerOutput+=bytes.toString();assert.ok(managerOutput.length<512);});
    manager.stderr.on("data",bytes=>{managerError+=bytes.toString();assert.ok(managerError.length<4096);});
    manager.on("error",error=>{failure=error;});
    manager.once("exit",code=>{managerExit=code;});
    manager.once("close",()=>{managerClosed=true;});
    await until(()=>managerOutput.includes("\n")||managerClosed);
    const port=Number(managerOutput.split("\n")[0]);assert.ok(port>1024&&port<=65535);
    const observedClient={exec(command,callback) {
      const observed=buildRemotePosixCommand(`printf 'TERMA_RELAY_PID:%s\\n' "$$" >&2; exec ${command}`);
      ssh.exec(observed,(error,channel)=>{
        if(!error) {
          let diagnostic="";
          channel.stderr.on("data",bytes=>{
            diagnostic+=bytes.toString();
            assert.ok(diagnostic.length<4096);
            const match=/^TERMA_RELAY_PID:(\d+)\n/.exec(diagnostic);
            if(match)relayPid=Number(match[1]);
          });
        }
        callback(error,channel);
      });
    }};
    relay=new XdmcpSshRelay(observedClient,port);
    let authorizations=0, alive=0;
    negotiation=new XdmcpNegotiation(91,{
      send:bytes=>{if(bytes.readUInt16BE(2)===13)alive++;relay.send(bytes);},
      authorize:cookie=>{assert.equal(cookie.length,16);authorizations++;
        // This test exercises protocol negotiation, not an X11 display/login.
        setTimeout(()=>negotiation.connected(),100);},
      close:()=>relay.close()
    },code=>{if(code!=="XDMCP_STOPPED")failure=Error(code);},1000,1100);
    relay.on("ready",()=>{ready=true;negotiation.start();});
    relay.on("packet",bytes=>negotiation.receive(bytes));
    relay.on("ended",code=>{if(code!=="XDMCP_STOPPED")failure=Error(code);});
    relay.start();
    await until(()=>failure||alive>=2,10000);
    if(failure)throw failure;
    assert.ok(ready);assert.equal(authorizations,1);assert.equal(negotiation.phase,"running");
    negotiation.close();
    await assertRemoteProcessExited(ssh,relayPid);
    manager.end();
    await until(()=>managerClosed);
    assert.equal(managerExit,0);assert.equal(managerError,"");
    const counts=JSON.parse(managerOutput.trim().split("\n")[1]);
    assert.ok(counts.every(value=>value>=1));assert.ok(counts[3]>=2);
    assert.equal(relay.listenerCount("packet"),1);
    console.log("PASS real Linux SSH exec relay: loopback UDP Query/Request/Accept/Manage/KeepAlive, exact bytes, cookie negotiation and remote peer exit; no desktop-login claim");
    await displaySession(ssh);
    await loopbackGuardCheck(ssh);
  } finally {
    negotiation?.close();relay?.close();manager?.end();manager?.close();ssh.end();
    await pause(100);
    ssh.destroy();
  }
}
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
