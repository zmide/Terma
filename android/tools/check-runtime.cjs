"use strict";

// Runs against the installed debug APK, through its authenticated WebView.
// All SSH credentials and files below are synthetic and removed after the check.
const assert = require("node:assert/strict");
const {createHash, generateKeyPairSync, randomUUID} = require("node:crypto");
const {execFileSync} = require("node:child_process");
const net = require("node:net");
const {Agent, fetch:undiciFetch} = require("undici");
const {Server, utils} = require("ssh2");
const {receiveRemotePosixCommand} = require("../../scripts/remote-posix-test-helper");

const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL || "emulator-5554";
const debugPort = Number(process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
assert.ok(Number.isInteger(debugPort) && debugPort >= 1024 && debugPort <= 65535);
assert.notEqual(debugPort, 18126, "The TCP forwarding fixture owns port 18126");
// The complete packaged license export exceeds Node's default 1 MiB stdout cap.
const device = (...args) => execFileSync(adb, ["-s", serial, ...args],
  {encoding:"utf8", windowsHide:true, maxBuffer:4 * 1024 * 1024}).trim();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

function sftpFixture(stream, files, directories, hooks) {
  const handles = new Map();
  const status = utils.sftp.STATUS_CODE;
  let nextHandle = 0;
  const attrs = (directory, size = 0) => ({mode:directory ? 0o40700 : 0o100600, uid:1000, gid:1000, size, atime:1700000000, mtime:1700000000});
  const stat = (id, file) => {
    if (hooks?.stat?.({file}) === true) return;
    return file === "." || directories.has(file) ? stream.attrs(id, attrs(true))
      : files.has(file) ? stream.attrs(id, attrs(false, files.get(file).length)) : stream.status(id, status.NO_SUCH_FILE);
  };
  stream.on("REALPATH", (id, file) => stream.name(id, [{filename:file === "." ? "/" : file, longname:"", attrs:attrs(true)}]));
  stream.on("STAT", stat).on("LSTAT", stat);
  stream.on("OPENDIR", (id, file) => {
    if (file !== "." && !directories.has(file)) return stream.status(id, status.NO_SUCH_FILE);
    const handle = Buffer.from(String(++nextHandle));
    handles.set(handle.toString(), {directory:true, path:file === "." ? "/" : file, read:false});
    stream.handle(id, handle);
  });
  stream.on("READDIR", (id, handle) => {
    const item = handles.get(handle.toString());
    if (!item?.directory || item.read) return stream.status(id, status.EOF);
    item.read = true;
    const prefix = item.path === "/" ? "/" : item.path + "/";
    const children = [...directories].filter(file => file !== "/").map(file => [file, attrs(true)])
      .concat([...files].map(([file, data]) => [file, attrs(false, data.length)]))
      .filter(([file]) => file.startsWith(prefix) && !file.slice(prefix.length).includes("/"))
      .map(([file, attributes]) => ({filename:file.slice(prefix.length), longname:file.slice(prefix.length), attrs:attributes}));
    if (!children.length) return stream.status(id, status.EOF);
    stream.name(id, children);
  });
  stream.on("OPEN", (id, file, flags) => {
    if (flags & utils.sftp.OPEN_MODE.CREAT) files.set(file, Buffer.alloc(0));
    if (!files.has(file)) return stream.status(id, status.NO_SUCH_FILE);
    const handle = Buffer.from(String(++nextHandle));
    handles.set(handle.toString(), {file});
    stream.handle(id, handle);
  });
  stream.on("FSTAT", (id, handle) => stat(id, handles.get(handle.toString())?.file));
  stream.on("READ", (id, handle, offset, length) => {
    const data = files.get(handles.get(handle.toString())?.file);
    if (!data || offset >= data.length) return stream.status(id, status.EOF);
    stream.data(id, data.subarray(offset, offset + length));
  });
  stream.on("WRITE", (id, handle, offset, chunk) => {
    const file = handles.get(handle.toString())?.file;
    if (!files.has(file)) return stream.status(id, status.FAILURE);
    const previous = files.get(file);
    const data = Buffer.alloc(Math.max(previous.length, offset + chunk.length));
    previous.copy(data);
    chunk.copy(data, offset);
    files.set(file, data);
    stream.status(id, status.OK);
  });
  stream.on("CLOSE", (id, handle) => { handles.delete(handle.toString()); stream.status(id, status.OK); });
  stream.on("REMOVE", (id, file) => stream.status(id, files.delete(file) ? status.OK : status.NO_SUCH_FILE));
  stream.on("MKDIR", (id, file) => {
    if (files.has(file) || directories.has(file)) return stream.status(id, status.FAILURE);
    directories.add(file); stream.status(id, status.OK);
  });
  stream.on("RENAME", (id, from, to) => {
    if (!files.has(from) && !directories.has(from)) return stream.status(id, status.NO_SUCH_FILE);
    if (files.has(to) || directories.has(to) || from === "/" || to.startsWith(from + "/"))
      return stream.status(id, status.FAILURE);
    if (files.has(from)) { files.set(to, files.get(from)); files.delete(from); }
    else {
      for (const name of [...directories].filter(name => name === from || name.startsWith(from + "/"))) {
        directories.delete(name); directories.add(to + name.slice(from.length));
      }
      for (const [name, content] of [...files].filter(([name]) => name.startsWith(from + "/"))) {
        files.delete(name); files.set(to + name.slice(from.length), content);
      }
    }
    if (hooks?.renamed?.({from, to}) === true) return;
    stream.status(id, status.OK);
  });
}

async function openDevTools() {
  let pid;
  for (let attempt = 0; attempt < 50 && !pid; attempt++) {
    try { pid = device("shell", "pidof", "com.zmide.terma").split(/\s+/)[0]; }
    catch (error) { if (error.status !== 1) throw error; }
    if (!pid) await delay(300);
  }
  assert.match(pid, /^\d+$/, "Start the debug APK before checking it");
  device("forward", `tcp:${debugPort}`, `localabstract:webview_devtools_remote_${pid}`);
  let page;
  let lastError;
  for (let attempt = 0; attempt < 240 && !page; attempt++) {
    try {
      const currentPid = device("shell", "pidof", "com.zmide.terma").split(/\s+/)[0];
      if (currentPid !== pid && /^\d+$/.test(currentPid)) {
        pid = currentPid;
        device("forward", `tcp:${debugPort}`, `localabstract:webview_devtools_remote_${pid}`);
      }
      const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {signal:AbortSignal.timeout(1000)})).json();
      page = pages.find(item => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(item.url));
    } catch (error) { lastError = error; }
    if (!page) await delay(300);
  }
  assert.ok(page, `Authenticated local WebView not found${lastError ? `: ${lastError.message}` : ""}`);
  // Activity recreation may publish the old target briefly before its socket closes.
  let ws;
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = new WebSocket(page.webSocketDebuggerUrl);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("DevTools connection timed out")), 3000);
        candidate.addEventListener("open", () => { clearTimeout(timer); resolve(); }, {once:true});
        candidate.addEventListener("error", error => { clearTimeout(timer); reject(error); }, {once:true});
      });
      ws = candidate;
      break;
    } catch (error) {
      candidate.close();
      if (attempt === 9) throw error;
      await delay(400);
      pid = device("shell", "pidof", "com.zmide.terma").split(/\s+/)[0];
      device("forward", `tcp:${debugPort}`, `localabstract:webview_devtools_remote_${pid}`);
      const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`,
        {signal:AbortSignal.timeout(2000)})).json();
      page = pages.find(item => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(item.url)) || page;
    }
  }
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timeout);
    if (message.error) item.reject(new Error(message.error.message));
    else item.resolve(message.result);
  });
  const disconnect = () => {
    for (const [id, item] of pending) {
      pending.delete(id);
      clearTimeout(item.timeout);
      item.reject(new Error(`WebView disconnected during ${item.method}`));
    }
  };
  ws.addEventListener("close", disconnect);
  ws.addEventListener("error", disconnect);
  const client = {
    close:() => ws.close(),
    async command(method, params = {}) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(new Error(`WebView is disconnected before ${method}`));
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`WebView command timed out: ${method}`));
        }, 45000);
        pending.set(id, {resolve, reject, timeout, method});
        try { ws.send(JSON.stringify({id, method, params})); }
        catch (error) {
          pending.delete(id);
          clearTimeout(timeout);
          reject(error);
        }
      });
    },
    async evaluate(expression, userGesture = false) {
      const result = await client.command("Runtime.evaluate", {expression, userGesture, awaitPromise:true, returnByValue:true});
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
  };
  for (let attempt = 0; attempt < 240; attempt++) {
    if (await client.evaluate("document.body !== null && document.readyState === 'complete'")) {
      await delay(1200);
      if (await client.evaluate("document.body !== null && document.readyState === 'complete'")) return client;
    }
    await delay(300);
  }
  client.close();
  throw new Error("Android workspace did not finish loading");
}

async function openRuntimeApi(cdp) {
  const origin = await cdp.evaluate("location.origin");
  const base = new URL(origin);
  assert.equal(base.protocol, "http:", "Runtime API must use its local HTTP origin");
  assert.ok(["127.0.0.1", "[::1]"].includes(base.hostname), "Runtime API must stay on loopback");
  assert.equal(base.pathname, "/");
  const cookies = (await cdp.command("Network.getCookies", {urls:[origin]})).cookies
    .filter(cookie => cookie.name && cookie.value)
    .map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
  assert.ok(cookies, "Authenticated runtime cookie is unavailable");
  const forwardPort = debugPort + 2;
  assert.ok(forwardPort <= 65535 && forwardPort !== 18126,
    "Runtime API forwarding port must be available");
  device("forward", `tcp:${forwardPort}`, `tcp:${base.port}`);
  const transports = new Set();
  const agent = new Agent({connect(options, callback) {
    assert.equal(options.hostname, base.hostname);
    assert.equal(Number(options.port), Number(base.port));
    const onError = error => callback(error, null);
    const socket = net.connect(forwardPort, "127.0.0.1", () => {
      socket.off("error", onError);
      transports.add(socket);
      socket.once("close", () => transports.delete(socket));
      callback(null, socket);
    });
    socket.once("error", onError);
  }});
  let closed = false;
  return {
    async api(route, method = "GET", body, expectedStatuses = []) {
      assert.ok(!closed, "Runtime API client is closed");
      const target = new URL(route, origin);
      assert.equal(target.origin, origin, "Runtime API cannot leave its authenticated loopback origin");
      assert.ok(target.pathname.startsWith("/api/"), "Runtime API accepts only API routes");
      const response = await undiciFetch(target, {
        method,
        headers:{
          Cookie:cookies,
          Origin:origin,
          ...(body === undefined ? {} : {"Content-Type":"application/json"})
        },
        ...(body === undefined ? {} : {body:JSON.stringify(body)}),
        dispatcher:agent,
        signal:AbortSignal.timeout(20000),
        redirect:"manual"
      });
      assert.ok((response.status >= 200 && response.status < 400) || expectedStatuses.includes(response.status),
        `Runtime API returned HTTP ${response.status} for ${method} ${target.pathname}`);
      const text = await response.text();
      assert.ok(Buffer.byteLength(text) <= 16 * 1024 * 1024, "Runtime API response exceeded test limit");
      return {status:response.status, data:text ? JSON.parse(text) : null};
    },
    close() {
      if (closed) return;
      closed = true;
      for (const socket of transports) socket.destroy();
      agent.destroy();
      const forwards = device("forward", "--list");
      if (forwards.includes(`tcp:${forwardPort}`)) device("forward", "--remove", `tcp:${forwardPort}`);
    }
  };
}

async function createRuntimeFixture({authenticate, forwardTargets = [], execute, sftpHooks} = {}) {
  const files = new Map([["/hello.txt", Buffer.from("Terma Android SFTP 中文\n")]]);
  const directories = new Set(["/"]);
  const sockets = new Set();
  const clients = new Set();
  const echo = net.createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.pipe(socket); });
  const echoPort = await listen(echo);
  const listeners = new Set();
  const {privateKey} = generateKeyPairSync("rsa", {modulusLength:2048, privateKeyEncoding:{type:"pkcs1", format:"pem"}});
  const fingerprint = "SHA256:" + createHash("sha256").update(utils.parseKey(privateKey).getPublicSSH())
    .digest("base64").replace(/=+$/, "");
  const stats = {shells:0, windows:[], inputs:[], forwards:[], channels:new Set()};
  const ssh = new Server({hostKeys:[privateKey]}, client => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", error => { if (error.level !== "client-socket") console.error("Fixture SSH:", error.message); });
    client.on("authentication", auth => {
      if (authenticate) return authenticate(auth, client);
      return auth.method === "password" && auth.password === "android-fixture-password" ? auth.accept() : auth.reject();
    });
    client.on("ready", () => {
      const remoteListeners = new Map();
      client.on("close", () => {
        for (const listener of remoteListeners.values()) listener.close();
        remoteListeners.clear();
      });
      client.on("request", (accept, reject, name, info) => {
        if (!["tcpip-forward", "cancel-tcpip-forward"].includes(name)
          || info.bindAddr !== "127.0.0.1" || info.bindPort < 1024) return reject?.();
        if (name === "cancel-tcpip-forward") {
          const listener = remoteListeners.get(info.bindPort);
          if (!listener) return reject?.();
          remoteListeners.delete(info.bindPort);
          listener.close(() => accept?.());
          return;
        }
        if (remoteListeners.has(info.bindPort)) return reject?.();
        const listener = net.createServer(socket => {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
          socket.on("error", () => socket.destroy());
          client.forwardOut(info.bindAddr, info.bindPort, socket.remoteAddress, socket.remotePort, (error, channel) => {
            if (error) return socket.destroy();
            channel.on("error", () => socket.destroy());
            socket.on("close", () => channel.destroy());
            channel.pipe(socket).pipe(channel);
          });
        });
        listeners.add(listener);
        listener.on("close", () => listeners.delete(listener));
        listener.once("error", () => { remoteListeners.delete(info.bindPort); reject?.(); });
        remoteListeners.set(info.bindPort, listener);
        listener.listen(info.bindPort, info.bindAddr, () => accept?.());
      });
      client.on("session", accept => {
        const session = accept();
        session.on("pty", (acceptPty, _reject, info) => {
          stats.windows.push({cols:info.cols, rows:info.rows});
          acceptPty?.();
        });
        session.on("window-change", (acceptWindow, _reject, info) => {
          stats.windows.push({cols:info.cols, rows:info.rows});
          acceptWindow?.();
        });
        session.on("env", acceptEnv => acceptEnv?.());
        session.on("shell", acceptShell => {
          const channel = acceptShell();
          stats.shells++;
          stats.channels.add(channel);
          channel.on("close", () => stats.channels.delete(channel));
          channel.write("TERMA_ANDROID_SSH_READY\r\n");
          channel.on("data", data => { stats.inputs.push(data.toString("utf8")); channel.write(data); });
        });
        session.on("exec", (acceptExec, _reject, info) => {
          const channel = acceptExec();
          receiveRemotePosixCommand(info.command === "sh -s" ? "/bin/sh -s" : info.command, channel, command => {
          if (execute?.(command, channel) === true) return;
          const read = /^cat -- '([^']+)'$/.exec(command);
          const size = /^wc -c < '([^']+)'$/.exec(command);
          const write = /^(?:umask 077; )?cat > '([^']+)'$/.exec(command);
          const commit = /\bmv(?: -f)? -- '([^']+)' '([^']+)'$/.exec(command);
          const exists = /^if \[ -e '([^']+)' \] \|\| \[ -L '\1' \]; then printf '1'; else printf '0'; fi$/.exec(command);
          const cleanup = /^rm -f -- '([^']*\/\.terma-upload-[a-f0-9-]+\.part)'$/.exec(command);
          if (write) {
            const chunks = [];
            channel.on("data", data => chunks.push(data));
            channel.on("end", () => { files.set(write[1], Buffer.concat(chunks)); channel.exit(0); channel.end(); });
          } else if (read && files.has(read[1])) {
            channel.write(files.get(read[1])); channel.exit(0); channel.end();
          } else if (size && files.has(size[1])) {
            channel.write(String(files.get(size[1]).length) + "\n"); channel.exit(0); channel.end();
          } else if (commit && files.has(commit[1])) {
            files.set(commit[2], files.get(commit[1])); files.delete(commit[1]); channel.exit(0); channel.end();
          } else if (exists) {
            channel.write(files.has(exists[1]) ? "1" : "0"); channel.exit(0); channel.end();
          } else if (cleanup) {
            files.delete(cleanup[1]); channel.exit(0); channel.end();
          } else if (command === "echo __TERMA_SSH_OK__") {
            channel.write("__TERMA_SSH_OK__\n"); channel.exit(0); channel.end();
          } else if (command === "uname -s") {
            channel.write("Linux\n"); channel.exit(0); channel.end();
          } else if (command.startsWith("printf '__TERMA_USERS__")) {
            channel.write("__TERMA_USERS__\ntester\t1000\n__TERMA_GROUPS__\ntester\t1000\n");
            channel.exit(0); channel.end();
          } else {
            console.error("Unhandled fixture command:", command);
            channel.stderr.write("Unsupported fixture operation"); channel.exit(127); channel.end();
          }
          });
        });
        session.on("sftp", acceptSftp => sftpFixture(acceptSftp(), files, directories, sftpHooks));
      });
      client.on("tcpip", (accept, reject, info) => {
        if (!["127.0.0.1", "localhost"].includes(info.destIP)
          || ![echoPort, ...forwardTargets].includes(info.destPort)) return reject();
        stats.forwards.push({host:info.destIP, port:info.destPort});
        const remote = net.connect(info.destPort, "127.0.0.1", () => {
          const channel = accept();
          channel.on("error", () => remote.destroy());
          remote.on("close", () => channel.destroy());
          channel.pipe(remote).pipe(channel);
        });
        sockets.add(remote);
        remote.on("close", () => sockets.delete(remote));
        remote.on("error", () => { reject(); remote.destroy(); });
      });
    });
  });
  const sshPort = await listen(ssh);
  return {
    files, directories, echoPort, sshPort, fingerprint, stats,
    disconnect() { for (const client of clients) client.end(); },
    close() {
      for (const client of clients) client.end();
      for (const socket of sockets) socket.destroy();
      for (const listener of listeners) listener.close();
      ssh.close(); echo.close();
    }
  };
}

async function main() {
  const fixture = await createRuntimeFixture();
  const {files, echoPort, sshPort} = fixture;
  let cdp;
  let connectionId;
  try {
    cdp = await openDevTools();
    const api = (route, method = "GET", body) => cdp.evaluate(`(async()=>{
      const r=await fetch(${JSON.stringify(route)}, {method:${JSON.stringify(method)}, headers:{"Content-Type":"application/json"}, ${
        body === undefined ? "" : `body:JSON.stringify(${JSON.stringify(body)}),`
      }});
      return {status:r.status,data:await r.json()};
    })()`);
    const settings = await api("/api/security");
    assert.equal(settings.status, 200);
    assert.equal(settings.data.encryption_enabled, true);
    assert.equal(settings.data.encryption_unlocked, true);
    const runtime = await api("/api/runtime-settings");
    assert.equal(runtime.data.distribution, "android");
    assert.equal(runtime.data.listen_locked, true);
    const fileRoots = await api("/api/server-files");
    assert.equal(fileRoots.status, 200);
    assert.equal(fileRoots.data.entries.length, 1);
    assert.equal(fileRoots.data.entries[0].root_kind, "workspace");
    for (const path of ["/", "/sdcard", "/data/user/0/com.zmide.terma/files",
      "/data/user/0/com.zmide.terma/cache", "/data/user/0/com.zmide.terma/shared_prefs"]) {
      assert.equal((await api("/api/server-files/resolve?path="+encodeURIComponent(path))).status, 403,
        "Private and system paths must be denied: "+path);
    }
    const workspace = fileRoots.data.entries[0].path;
    const name = "android-scope-"+randomUUID()+".txt";
    try {
      assert.equal((await api("/api/server-files/create", "POST", {directory:workspace,name,type:"file"})).status, 200);
      assert.equal((await api("/api/server-files/text", "POST", {path:workspace+"/"+name,content:"workspace 中文"})).status, 200);
      assert.equal((await api("/api/server-files/text?path="+encodeURIComponent(workspace+"/"+name))).data.content, "workspace 中文");
    } finally {
      assert.equal((await api("/api/server-files/delete", "POST", {paths:[workspace+"/"+name]})).status, 200);
    }
    console.log("PASS Android device files: scoped workspace CRUD; private files and system paths rejected");
    const denied = await cdp.evaluate(`(async()=>({unauth:(await fetch('/api/connections',{credentials:'omit'})).status,
      invalidInput:(await fetch('/api/connections',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status}))()`);
    assert.equal(denied.unauth, 401);
    // WebView supplies its correct Origin automatically; invalid input remains rejected.
    assert.ok([400, 422].includes(denied.invalidInput));
    for (const [route, method, data] of [
      ["/api/security/encryption/disable", "POST", {password:"fixture"}],
      ["/api/desktop-settings", "PUT", {customDataDir:"/sdcard"}],
      ["/api/runtime-settings", "PUT", {listen_hosts:["0.0.0.0"]}],
      ["/api/security/password", "POST", {password:"fixture"}],
      ["/api/auth/logout", "POST", {}],
      ["/api/backup/bundle", "GET"],
      ["/api/restore/database", "POST", {}]
    ]) assert.ok((await api(route, method, data)).status >= 400, `Managed boundary: ${route}`);
    const created = await api("/api/connections", "POST", {name:`Android verification ${randomUUID()}`, group_name:"Android verification",
      ssh_host:"10.0.2.2", ssh_port:sshPort, ssh_user:"tester", auth_type:"password", ssh_password:"android-fixture-password", x11_mode:"off"});
    assert.equal(created.status, 201, JSON.stringify(created));
    connectionId = created.data.id;
    let preflight = await api("/api/ssh/preflight", "POST", {connection_id:connectionId}, [409]);
    assert.equal(preflight.status, 409, JSON.stringify(preflight));
    assert.equal((await api("/api/ssh/host-trust", "POST", {token:preflight.data.challenge.token, mode:"persist"})).status, 200);
    preflight = await api("/api/ssh/preflight", "POST", {connection_id:connectionId});
    assert.equal(preflight.status, 200, JSON.stringify(preflight));
    const exported = await api("/api/config-selection/export", "POST", {
      selection:{connections:true, passwords:true}
    });
    assert.equal(exported.status, 200);
    const portable = exported.data.data.connections.find(row => row.id === connectionId);
    assert.equal(portable.ssh_password, "android-fixture-password");
    assert.equal((await api("/api/config-selection/import", "POST", exported.data)).status, 200);
    assert.equal((await api("/api/security")).data.encryption_unlocked, true);
    assert.equal((await api("/api/ssh/preflight", "POST", {connection_id:connectionId})).status, 200);
    console.log("PASS Android native SQLite, Keystore vault, authentication and SSH host trust");
    console.log("PASS Portable configuration export/import preserves device encryption");
    cdp.close();
    device("shell", "am", "force-stop", "com.zmide.terma");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools();
    assert.equal((await api("/api/security")).data.encryption_unlocked, true);
    assert.equal((await api("/api/ssh/preflight", "POST", {connection_id:connectionId})).status, 200);
    console.log("PASS Cold restart retains Keystore-encrypted credentials and SSH host trust");
    const base = `/api/connections/${connectionId}/sftp`;
    const listing = await api(`${base}?path=/&refresh=1`);
    assert.equal(listing.status, 200, JSON.stringify(listing));
    assert.ok(JSON.stringify(listing.data).includes("hello.txt"), JSON.stringify(listing.data));
    const downloaded = await cdp.evaluate(`fetch(${JSON.stringify(`${base}/download?path=/hello.txt`)}).then(async r=>({status:r.status,text:await r.text()}))`);
    assert.equal(downloaded.text, "Terma Android SFTP 中文\n");
    const payload = "Android upload round trip 中文\n";
    const upload = await api(`${base}/upload-job`, "POST", {path:"/", filename:"uploaded.txt", size:Buffer.byteLength(payload), conflict:"error"});
    assert.equal(upload.status, 201, JSON.stringify(upload));
    const jobId = upload.data.id || upload.data.job?.id;
    assert.ok(jobId, JSON.stringify(upload));
    const received = await cdp.evaluate(`fetch('/api/sftp/jobs/'+${JSON.stringify(jobId)}+'/content',
      {method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:${JSON.stringify(payload)}}).then(async r=>({status:r.status,data:await r.json()}))`);
    assert.equal(received.status, 202, JSON.stringify(received));
    let completed = false;
    for (let count = 0; count < 100; count++) {
      const jobs = await api("/api/sftp/jobs");
      const job = (Array.isArray(jobs.data) ? jobs.data : jobs.data.jobs).find(item => item.id === jobId);
      if (job?.status === "failed") throw new Error(JSON.stringify(job));
      if (job?.status === "done") { completed = true; break; }
      await delay(100);
    }
    assert.ok(completed, "SFTP upload did not complete");
    const roundTrip = await cdp.evaluate(`fetch(${JSON.stringify(`${base}/download?path=/uploaded.txt`)}).then(r=>r.text())`);
    assert.equal(roundTrip, payload);
    console.log("PASS Android SFTP listing, streamed download and upload job round trip");
    const terminal = await cdp.evaluate(`new Promise(resolve=>{
      const ws=new WebSocket(location.origin.replace('http:','ws:')+'/ws/terminal?id='+${connectionId}+'&cols=80&rows=24');
      const timer=setTimeout(()=>{ws.close();resolve({error:'timeout'})},15000);let text='';
      ws.onmessage=async e=>{text+=typeof e.data==='string'?e.data:await e.data.text();
        if(text.includes('TERMA_ANDROID_SSH_READY')) {ws.send('ANDROID_INPUT_ROUND_TRIP\\r');}
        if(text.includes('ANDROID_INPUT_ROUND_TRIP')) {clearTimeout(timer);ws.close();resolve({ok:true});}};
      ws.onerror=()=>{clearTimeout(timer);resolve({error:'websocket error'})};
    })`);
    assert.equal(terminal.ok, true, JSON.stringify(terminal));
    const forward = await api(`/api/connections/${connectionId}/forwards`, "POST", {
      mode:"local", bind_host:"127.0.0.1", bind_port:27351, target_host:"127.0.0.1", target_port:echoPort, service_name:"Android echo"});
    assert.equal(forward.status, 201, JSON.stringify(forward));
    const started = await api(`/api/forwards/${forward.data.id}/start`, "POST", {});
    assert.equal(started.status, 200, JSON.stringify(started));
    device("forward", "tcp:18126", "tcp:27351");
    await new Promise((resolve, reject) => {
      const socket = net.connect(18126, "127.0.0.1", () => socket.write("TERMA_ANDROID_FORWARD"));
      socket.setTimeout(10000, () => socket.destroy(new Error("Forward timeout")));
      socket.once("error", reject);
      socket.once("data", data => { try { assert.equal(data.toString(), "TERMA_ANDROID_FORWARD"); resolve(); } catch (error) { reject(error); } finally {socket.destroy();} });
    });
    assert.equal((await api(`/api/forwards/${forward.data.id}/stop`, "POST", {})).status, 200);
    console.log("PASS Android SSH PTY WebSocket input/output and TCP port forwarding");
    await api("/api/sftp/jobs/clear-finished", "POST", {});
    assert.equal((await api(`/api/connections/${connectionId}`, "DELETE")).status, 200);
    connectionId = null;
  } finally {
    if (connectionId && cdp) await cdp.evaluate(`fetch('/api/connections/'+${connectionId},{method:'DELETE'}).then(r=>r.status)`);
    cdp?.close();
    const forwards = device("forward", "--list");
    if (forwards.includes(`tcp:${debugPort}`)) device("forward", "--remove", `tcp:${debugPort}`);
    if (forwards.includes("tcp:18126")) device("forward", "--remove", "tcp:18126");
    fixture.close();
  }
}
module.exports = {openDevTools, openRuntimeApi, device, delay, createRuntimeFixture};
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
