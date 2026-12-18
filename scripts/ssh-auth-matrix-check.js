const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { Server } = require("ssh2");
const servers = new Set(), clients = new Set(), sockets = new Set();
function trackClient(client) {
  clients.add(client);client.once("close",()=>clients.delete(client));
  client.on("error",error=>{
    if(error.code!==3 && error.level!=="client-socket")console.error("Fixture SSH:",error.message);
  });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "terma-auth-matrix-"));
process.env.TERMA_DATA_DIR = root;
const sshRoot = path.join(root, ".ssh");
process.env.TERMA_SSH_DIR = sshRoot;
fs.mkdirSync(sshRoot, {recursive:true});

function listen(server) {
  servers.add(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(server.address().port); });
  });
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function commandServer(hostKey, interactive = false, statistics = {}) {
  return new Server({hostKeys:[hostKey]}, client => {
    trackClient(client);
    let keyAccepted = false;
    client.on("authentication", context => {
      statistics.authentications = (statistics.authentications || 0) + 1;
      if (interactive) {
        if (context.username !== "tester") return context.reject();
        if (context.method === "publickey") {
          if (!context.signature) return context.accept();
          keyAccepted = true;
          return context.reject(["keyboard-interactive"], true);
        }
        if (keyAccepted && context.method === "keyboard-interactive")
          return context.prompt([{prompt:"Verification code",echo:false}], answers =>
            answers.length === 1 && answers[0] === "synthetic-code" ? context.accept() : context.reject());
        return context.reject(["publickey"]);
      }
      if (context.username === "tester" && context.method === "password" && context.password === "test-password") context.accept();
      else if (context.username === "tester" && context.method === "publickey") context.accept();
      else context.reject();
    });
    client.on("ready", () => client.on("session", accept => {
      const session = accept();
      session.on("exec", acceptExec => {
        statistics.executions = (statistics.executions || 0) + 1;
        const stream = acceptExec();
        stream.write("matrix-ok\n");
        stream.exit(0);
        stream.end();
      });
    }));
  });
}

async function main() {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {modulusLength:2048});
  const hostKey = privateKey.export({type:"pkcs1", format:"pem"});
  const encryptedKey = path.join(sshRoot, "id_rsa");
  fs.writeFileSync(encryptedKey, privateKey.export({type:"pkcs1", format:"pem", cipher:"aes-256-cbc", passphrase:"key-passphrase"}));

  const targetServer = commandServer(hostKey);
  const targetPort = await listen(targetServer);
  const interactiveStats = {};
  const interactiveServer = commandServer(hostKey, true, interactiveStats);
  const interactivePort = await listen(interactiveServer);
  let jumpConnections = 0, jumpInteractive = false;
  const jumpServer = new Server({hostKeys:[hostKey]}, client => {
    trackClient(client);
    client.on("authentication", context => {
      if (jumpInteractive) {
        if(context.username !== "tester")return context.reject();
        if(context.method === "password" && context.password === "test-password")
          return context.reject(["keyboard-interactive"],true);
        if(context.method === "keyboard-interactive")
          return context.prompt([{prompt:"Jump verification code",echo:false}], answers =>
            answers.length===1 && answers[0]==="synthetic-jump-code" ? context.accept() : context.reject());
        return context.reject(["password","keyboard-interactive"]);
      }
      if (context.username === "tester" && context.method === "password" && context.password === "test-password") context.accept();
      else context.reject();
    });
    client.on("ready", () => {
      jumpConnections += 1;
      client.on("tcpip", (accept, reject, info) => {
        if(info.destIP!=="127.0.0.1" || ![targetPort,interactivePort].includes(info.destPort))return reject();
        const socket = net.connect(Number(info.destPort), String(info.destIP));
        sockets.add(socket);socket.once("close",()=>sockets.delete(socket));
        socket.once("connect", () => {
          const channel = accept();
          channel.on("close",()=>socket.destroy());
          channel.on("error",()=>socket.destroy());
          socket.on("close",()=>channel.destroy());
          socket.pipe(channel).pipe(socket);
        });
        socket.once("error", () => reject());
      });
    });
  });
  const jumpPort = await listen(jumpServer);

  const { closeDatabase, getConnection, insertConnection } = require("../dist/db");
  const { builtinSshCompatibility, closeJumpConnectionPool, connectSsh, ensureConnectionHostTrusted, runPasswordCommand, spawnPasswordCommand } = require("../dist/ssh2-client");
  const { trustTestHost } = require("./ssh-host-trust-test-helper");
  const base = {name:"", group_name:"测试", ssh_host:"127.0.0.1", ssh_user:"tester", ssh_agent_mode:"off"};
  const jumpId = insertConnection({...base, name:"jump", ssh_port:jumpPort, auth_type:"password", ssh_password:"test-password"}, "");
  const keyId = insertConnection({...base, name:"key-target", ssh_port:targetPort, auth_type:"key", identity_file:encryptedKey, private_key_passphrase:"key-passphrase", jump_connection_id:jumpId}, "");
  const passwordId = insertConnection({...base, name:"password-target", ssh_port:targetPort, auth_type:"password", ssh_password:"test-password"}, "");
  const interactiveId = insertConnection({...base, name:"key-interactive", ssh_port:interactivePort,
    auth_type:"key", identity_file:encryptedKey, private_key_passphrase:"key-passphrase"}, "");
  const jump = getConnection(jumpId);
  const keyTarget = getConnection(keyId);
  const passwordTarget = getConnection(passwordId);
  const interactiveTarget = getConnection(interactiveId);

  await trustTestHost(jump, "persist");
  await trustTestHost(keyTarget, "persist");
  await ensureConnectionHostTrusted(keyTarget);
  await trustTestHost(passwordTarget, "persist");
  await trustTestHost(interactiveTarget, "persist");
  let challenges = 0;
  const interactiveClient = await connectSsh(interactiveTarget, {authenticate: async challenge => {
    challenges++;
    assert.deepEqual(challenge.prompts,[{prompt:"Verification code",echo:false}]);
    return ["synthetic-code"];
  }});
  interactiveClient.end();
  assert.equal(challenges,1,"Encrypted private key plus keyboard-interactive must complete both methods");
  const completedCommand=await runPasswordCommand(interactiveTarget,"true",null,4000,null,{
    authenticate:async()=>["synthetic-code"]
  });
  assert.equal(completedCommand.status,0,completedCommand.error?.message);
  let reachedCommandPrompt,lateCommandReply;
  const commandPrompt=new Promise(resolve=>{reachedCommandPrompt=resolve;});
  const executionsBeforeCancel=interactiveStats.executions;
  const pendingCommand=spawnPasswordCommand(interactiveTarget,"must-not-run",{
    authenticate:()=>new Promise(resolve=>{lateCommandReply=resolve;reachedCommandPrompt();})
  });
  const commandClosed=new Promise(resolve=>pendingCommand.once("close",resolve));
  await commandPrompt;pendingCommand.kill("SIGKILL");await commandClosed;
  lateCommandReply(["synthetic-code"]);
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(interactiveStats.executions,executionsBeforeCancel,
    "Stopping a command during authentication must close its pending SSH login");

  const passwordResult = await runPasswordCommand(passwordTarget, "true", null, 4000);
  const firstJumpResult = await runPasswordCommand(keyTarget, "true", null, 4000);
  const secondJumpResult = await runPasswordCommand(keyTarget, "true", null, 4000);
  assert.equal(passwordResult.status, 0, passwordResult.error?.message || passwordResult.stderr);
  assert.equal(firstJumpResult.status, 0, firstJumpResult.error?.message || firstJumpResult.stderr);
  assert.equal(secondJumpResult.status, 0, secondJumpResult.error?.message || secondJumpResult.stderr);
  assert.equal(jumpConnections, 2, "主机信任预检使用独立连接，后续两个目标会话应复用同一个跳板连接");
  closeJumpConnectionPool();
  jumpInteractive = true;
  const jumpedInteractive = {...interactiveTarget,jump_connection_id:jumpId};
  const {acceptHostTrust,verifyHostKey,removeTrustedHost,listTrustedHosts} = require("../dist/ssh-host-trust");
  const remembered = listTrustedHosts().find(item=>item.host==="127.0.0.1" && item.port===interactivePort);
  assert.ok(remembered);removeTrustedHost(remembered.id);
  const beforePreflight=jumpConnections;
  await ensureConnectionHostTrusted(jumpedInteractive,{terminal:true});
  assert.equal(jumpConnections,beforePreflight,"Terminal preflight must not authenticate its MFA jump");
  // Ordinary SFTP/commands retain their existing preflight and cannot bypass OTP.
  await assert.rejects(ensureConnectionHostTrusted(jumpedInteractive),
    error=>error.code==="SSH_INTERACTIVE_AUTH_CANCELLED");
  const verifyLogin=async expectedState=>{
    const roles=[], trust=[];
    const client=await connectSsh(jumpedInteractive,{
      authenticate:async challenge=>{
        roles.push(challenge.peer.role);
        assert.equal(challenge.peer.host,"127.0.0.1");
        assert.equal(challenge.peer.port,challenge.peer.role==="jump"?jumpPort:interactivePort);
        return [challenge.peer.role==="jump"?"synthetic-jump-code":"synthetic-code"];
      },
      confirmHost:async challenge=>{
        assert.equal(challenge.state,expectedState);trust.push(challenge);
        return "once";
      }
    });
    client.end();
    assert.deepEqual(roles,["jump","target"]);
    assert.equal(trust.length,1);
  };
  const beforeIndependent=jumpConnections;
  await verifyLogin("unknown");
  await verifyLogin("unknown");
  assert.equal(jumpConnections,beforeIndependent+2,"Interactive terminals must not share an authenticated jump");
  // Install a different known key for this fixture endpoint, then verify the
  // real handshake stops before any target credentials and reports the change.
  const otherKey=crypto.generateKeyPairSync("rsa",{modulusLength:2048}).privateKey
    .export({type:"pkcs1",format:"pem"});
  let changed;
  try{verifyHostKey(jumpedInteractive,require("ssh2").utils.parseKey(otherKey).getPublicSSH());}
  catch(error){changed=error.challenge;}
  assert.ok(changed);acceptHostTrust(changed.token,"persist");
  const beforeRejected=interactiveStats.authentications;
  await assert.rejects(connectSsh(jumpedInteractive,{
    authenticate:async challenge=>{
      assert.equal(challenge.peer.role,"jump");return ["synthetic-jump-code"];
    },
    confirmHost:async challenge=>{assert.equal(challenge.state,"changed");return null;}
  }),error=>error.code==="SSH_INTERACTIVE_AUTH_CANCELLED");
  assert.equal(interactiveStats.authentications,beforeRejected,"Never send target credentials to an unconfirmed changed key");
  await verifyLogin("changed");
  // Cancellation during host confirmation must discard a late approval.
  let confirmLate, hostPending;
  const reachedHost=new Promise(resolve=>{hostPending=resolve;});
  const controller=new AbortController();
  const connecting=connectSsh(jumpedInteractive,{
    signal:controller.signal,authenticate:async()=>["synthetic-jump-code"],
    confirmHost:()=>new Promise(resolve=>{confirmLate=resolve;hostPending();})
  });
  const aborted=assert.rejects(connecting,error=>error.code==="SSH_INTERACTIVE_AUTH_CANCELLED");
  await reachedHost;controller.abort();await aborted;confirmLate("persist");
  await new Promise(resolve=>setTimeout(resolve,50));
  await assert.rejects(connectSsh(jumpedInteractive,{
    authenticate:async()=>["synthetic-jump-code"]
  }),error=>error.code==="SSH_HOST_KEY_CHANGED");
  const {connectSftpSession,disconnectSftpSession,sftpSessionStatus,closeAllSftpSessions} = require("../dist/sftp-session");
  const sftpId=insertConnection({...base,name:"interactive-sftp",ssh_port:interactivePort,
    auth_type:"key",identity_file:encryptedKey,private_key_passphrase:"key-passphrase",jump_connection_id:jumpId},"");
  const sftpRoles=[];
  const sftpOptions={authenticate:async challenge=>{
    sftpRoles.push(challenge.peer.role);
    return [challenge.peer.role==="jump"?"synthetic-jump-code":"synthetic-code"];
  },confirmHost:async()=>"once"};
  const readyController=new AbortController();
  assert.equal((await connectSftpSession(sftpId,{...sftpOptions,signal:readyController.signal})).connected,true);
  readyController.abort();
  assert.equal(sftpSessionStatus(sftpId).connected,true,"Closing a completed auth socket must retain its SFTP session");
  await connectSftpSession(sftpId,sftpOptions);
  assert.deepEqual(sftpRoles,["jump","target"],"Existing SFTP transport may be reused without storing answers");
  disconnectSftpSession(sftpId,{remember:false});
  assert.equal((await connectSftpSession(sftpId,sftpOptions)).connected,true);
  assert.deepEqual(sftpRoles,["jump","target","jump","target"],"A new SFTP login needs its own jump and target answers");
  disconnectSftpSession(sftpId,{remember:false});
  let reachedPrompt,lateAnswer;
  const promptReady=new Promise(resolve=>{reachedPrompt=resolve;});
  const pendingSftp=connectSftpSession(sftpId,{
    authenticate:()=>new Promise(resolve=>{lateAnswer=resolve;reachedPrompt();}),confirmHost:async()=>"once"
  });
  const cancelledSftp=assert.rejects(pendingSftp,error=>error.code==="SSH_INTERACTIVE_AUTH_CANCELLED");
  await promptReady;disconnectSftpSession(sftpId,{remember:false});await cancelledSftp;
  lateAnswer(["discarded-answer"]);
  assert.equal(sftpSessionStatus(sftpId).connected,false,"Disconnect must abort an in-flight SFTP handshake");
  assert.equal(sftpSessionStatus(sftpId).error,"","A cancelled generation cannot replace the explicit disconnect state");
  closeAllSftpSessions();
  const previousDisplay = process.env.DISPLAY;
  process.env.DISPLAY = "127.0.0.1:0.0";
  assert.equal(builtinSshCompatibility({...passwordTarget, x11_mode:"untrusted"}).supported, true, "密码 X11 应由内置 SSH 处理");
  if (previousDisplay === undefined) delete process.env.DISPLAY;
  else process.env.DISPLAY = previousDisplay;
  assert.equal(builtinSshCompatibility({...passwordTarget, x11_mode:"untrusted"}).supported, true, "没有 DISPLAY 时仍应使用内置 SSH，并在会话内降级为普通终端");

  closeJumpConnectionPool();
  await new Promise(resolve => setTimeout(resolve, 100));
  closeDatabase();
  await Promise.all([close(targetServer), close(jumpServer), close(interactiveServer)]);
  console.log("SSH 认证矩阵检查通过：密码、加密私钥与验证码、内置 X11、单级跳板、双端主机信任与跳板空闲复用正常");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  try { require("../dist/ssh2-client").closeJumpConnectionPool(); } catch {}
  try { require("../dist/sftp-session").closeAllSftpSessions(); } catch {}
  for(const socket of sockets)socket.destroy();
  for(const client of clients)client.end();
  for(const server of servers)if(server.listening)server.close();
  try { require("../dist/db").closeDatabase(); } catch {}
  try { fs.rmSync(root, {recursive:true, force:true}); } catch {}
});
