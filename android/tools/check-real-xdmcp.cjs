"use strict";
// Uses check-sftp's verified real SSH host and temporary managed key.
// Default mode checks an isolated test greeter; --xdmcp-pam performs normal PAM login.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const {randomUUID, randomBytes, createHash} = require("node:crypto");
const {buildRemotePosixCommand} = require("../../dist/remote-posix");
const {shellQuote} = require("../../dist/sftp-encoding");
const {device, delay, openRuntimeApi, openDevTools} = require("./check-runtime.cjs");
const {nodes, tap, waitNode, revealNode} = require("./check-native.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const displayUi = require("./x11-ui-driver.cjs");
const control = String.raw`import glob, os, re, selectors, shutil, signal, socket, subprocess, sys, tempfile, time
root = tempfile.mkdtemp(prefix=".terma-xdmcp-", dir="/tmp")
os.chmod(root, 0o700)
probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
probe.bind(("127.0.0.1", 0))
port = probe.getsockname()[1]
probe.close()
configuration = """[LightDM]
start-default-seat=false
dbus-service=false
logind-check-graphical=true
greeter-user=root
user-authority-in-system-dir=true
[Seat:*]
greeter-session=lightdm-gtk-greeter
greeter-hide-users=true
greeter-show-manual-login=true
greeter-allow-guest=false
allow-guest=false
[XDMCPServer]
enabled=true
listen-address=127.0.0.1
port=%d
""" % port
with open(root + "/lightdm.conf", "w") as f:
    f.write(configuration)
process = None
poll = selectors.DefaultSelector()
def owned(pid):
    for _ in range(64):
        if pid == process.pid: return True
        if pid <= 1: return False
        try:
            # Check process ancestry before reading any environment.
            fields = open("/proc/%d/stat" % pid).read().rsplit(") ", 1)[1].split()
            pid = int(fields[1])
        except (OSError, ValueError, IndexError): return False
    return False
try:
    process = subprocess.Popen(["dbus-run-session", "--", "lightdm", "--test-mode",
        "--config=" + root + "/lightdm.conf", "--pid-file=" + root + "/lightdm.pid",
        "--log-dir=" + root + "/log", "--run-dir=" + root + "/run",
        "--cache-dir=" + root + "/cache"], stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    time.sleep(1)
    assert process.poll() is None, "isolated LightDM could not start"
    print("READY %d %d" % (port, process.pid), flush=True)
    poll.register(0, selectors.EVENT_READ)
    deadline = time.monotonic() + 300
    incoming = b""
    stopping = False
    while not stopping and process.poll() is None and time.monotonic() < deadline:
        if poll.select(0.2):
            data = os.read(0, 4096)
            if not data: break
            incoming += data
            assert len(incoming) <= 4096
            while b"\n" in incoming:
                command, incoming = incoming.split(b"\n", 1)
                if command == b"": stopping = True; break
                assert command == b"inspect"
                found = False
                for environ in glob.glob("/proc/[0-9]*/environ"):
                    try:
                        if not owned(int(environ.split("/")[2])): continue
                        values = dict(item.split(b"=", 1) for item in open(environ, "rb").read().split(b"\0") if b"=" in item)
                        auth = os.fsdecode(values.get(b"XAUTHORITY", b""))
                        display = os.fsdecode(values.get(b"DISPLAY", b""))
                        if not auth.startswith(root + "/") or not re.fullmatch(r"(?:127\.0\.0\.1|localhost)?:\d+(?:\.0)?", display): continue
                        result = subprocess.run(["xwininfo", "-root"], env={**os.environ, "XAUTHORITY":auth, "DISPLAY":display},
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4)
                        sizes = re.search(rb"Width: (\d+).*?Height: (\d+)", result.stdout, re.S)
                        if result.returncode == 0 and sizes:
                            print("SIZE %s %s" % tuple(value.decode() for value in sizes.groups()), flush=True)
                            found = True
                            break
                    except (OSError, subprocess.TimeoutExpired): pass
                if not found: print("WAIT", flush=True)
finally:
    poll.close()
    if process is not None:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try: process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=4)
    shutil.rmtree(root)
    print("CLEAN", flush=True)
`;

async function checkAndroidXdmcpBoundary(cdp) {
  const origin = await cdp.evaluate("location.origin"), host = new URL(origin).host;
  const cookies = (await cdp.command("Network.getCookies", {urls:[origin]})).cookies
    .map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
  const runtime = await openRuntimeApi(cdp);
  try {
    for (const [cookie, source, target] of [[false, origin, host], [true, null, host],
      [true, "https://remote.invalid", host], [true, origin + "/", host],
      [true, origin, host.replace("127.0.0.1", "localhost")]]) {
      const response = await new Promise((resolve, reject) => {
        let text = "";
        const socket = net.connect(Number(process.env.TERMA_ANDROID_DEBUG_PORT || 18125) + 2, "127.0.0.1", () => {
          socket.write(["GET /ws/android/xdmcp HTTP/1.1", "Host: " + target,
            "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            ...(cookie ? ["Cookie: " + cookies] : []), ...(source ? ["Origin: " + source] : []),
            "", ""].join("\r\n"));
        });
        const timer = setTimeout(() => {socket.destroy(); reject(Error("XDMCP rejection timed out"));}, 4000);
        socket.on("data", bytes => {
          text += bytes;
          if (text.length > 4096) {socket.destroy(); reject(Error("Unexpected XDMCP rejection payload"));}
        });
        socket.on("error", error => {if (error.code !== "ECONNRESET") reject(Error("XDMCP boundary transport failed"));});
        socket.once("close", () => {clearTimeout(timer); resolve(text);});
      });
      assert.doesNotMatch(response, /101 Switching Protocols/i, "Rejected native request was upgraded");
    }
    console.log("PASS installed APK XDMCP boundary: missing cookie, missing/foreign/noncanonical Origin and mismatched Host");
  } finally {runtime.close();}
}

async function accountState(client) {
  return new Promise((resolve, reject) => client.exec(
    "sha256sum -- /etc/passwd /etc/group /etc/shadow /etc/gshadow /etc/pam.d/lightdm " +
    "/etc/pam.d/common-auth /etc/pam.d/common-account /etc/pam.d/common-session", (error, channel) => {
      if (error) return reject(Error("Could not verify host account database invariants"));
      let bytes = Buffer.alloc(0);
      channel.on("data", chunk => {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length > 1024) channel.destroy();
      });
      channel.stderr.on("data", () => {});
      channel.on("error", () => reject(Error("Host account invariant channel failed")));
      channel.on("close", code => {
        if (code !== 0 || bytes.length > 1024 ||
            bytes.toString().trim().split("\n").length !== 8)
          return reject(Error("Host account database invariants could not be read"));
        const digest = createHash("sha256").update(bytes).digest("hex");
        bytes.fill(0);
        resolve(digest);
      });
    }));
}

async function checkRealXdmcp(cdp, {api, connectionId, client, trustedFingerprints, setClient}) {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/);
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR);
  const saved = (await api("/api/connections")).data.find(item => item.id === connectionId);
  assert.ok(saved);
  const web = createWebUiDriver(() => cdp, process.env.TERMA_ANDROID_CHECK_DIR + "/xdmcp-web");
  // Import the already compiled owners without installing a product debug bridge.
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../frontend/dist/.vite/manifest.json"), "utf8"));
  const ownerUrl = name => {
    const entry = Object.values(manifest).find(entry => /\/shared-ui-[^/]+\.js$/.test(entry.file) &&
      fs.readFileSync(path.join(__dirname, "../../frontend/dist", entry.file), "utf8")
        .includes(" as " + name));
    assert.ok(entry, "Missing compiled owner: " + name);
    return "/about-vue-assets/" + path.basename(entry.file);
  };
  const sharedUrl = ownerUrl("sharedServices"), remoteUrl = ownerUrl("remoteServices");
  const pam = process.argv.includes("--xdmcp-pam");
  const product = process.argv.includes("--xdmcp-product");
  assert.ok(!product || pam, "Product validation requires the normal PAM fixture");
  let profileId, manager, input, password, originalAccounts, pamPassed = false, text = "", exited = false, socketOpened = false;
  const nonce = pam ? randomBytes(12).toString("hex") : null;
  const until = async (check, message, timeout = 25_000) => {
    const deadline = Date.now() + timeout;
    while (!await check()) {assert.ok(Date.now() < deadline, message); await delay(150);}
  };
  const closeDisplay = async () => {
    const open = nodes().find(node => node.text === "XDMCP");
    if (open && !nodes().some(node => /^(Stop XDMCP|停止 XDMCP)$/.test(node.text))) tap(open);
    const stop = nodes().find(node => /^(Stop XDMCP|停止 XDMCP|Cancel|取消)$/.test(node.text));
    if (stop) tap(stop);
    await until(() => !device("shell", "ps", "-A").includes("com.zmide.terma:x11"),
      "The XDMCP display process survived closure");
  };
  const approveInspectionHost = async stage => {
    if (!await cdp.evaluate("!!document.querySelector('#sshHostTrustOnce')")) return;
    const challenge = await cdp.evaluate("document.querySelector('[aria-labelledby=sshHostTrustTitle]').innerText");
    assert.ok(trustedFingerprints.some(fingerprint => challenge.includes(fingerprint)),
      "Read-only inspection must verify the real SSH host before sending credentials");
    await web.capture("inspection-host-trust-" + stage);
    await web.touch("#sshHostTrustOnce");
  };
  const openProductPage = async stage => {
    const touchPage = async selector => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await approveInspectionHost("pending-" + stage);
        try {await web.touch(selector); return;}
        catch (error) {
          // A restored inspection may ask for trust after bootstrap is ready.
          // A covered touch has not been dispatched; approve only this verified
          // challenge before retrying. Every other failure remains fatal.
          if (attempt === 2 || !error.message.includes("Covered Android control") ||
              !await cdp.evaluate("!!document.querySelector('#sshHostTrustOnce')")) {
            displayUi.capture("product-touch-failure");
            throw error;
          }
        }
      }
    };
    await until(async () => {
      await approveInspectionHost("restored-" + stage);
      return cdp.evaluate(`(async()=>{
        const {sharedServices}=await import(${JSON.stringify(sharedUrl)});
        return sharedServices.termaBootstrapRuntime?.getSnapshot().phase === 'ready'
          && !sharedServices.termaWorkspaceRefresh.loading;
      })()`);
    }, "The restored workspace did not finish its authenticated inspection", 45_000);
    await cdp.evaluate(`(async()=>{
      const {sharedServices}=await import(${JSON.stringify(sharedUrl)});
      await sharedServices.termaWorkspaceRefresh.load();return true;
    })()`);
    await touchPage(await cdp.evaluate("document.querySelector('#mobileRemote')?.checkVisibility()")
      ? "#mobileRemote" : "#navRemote");
    if (await cdp.evaluate("document.querySelector('#navRemote')?.checkVisibility() && document.querySelector('#navRemote').getAttribute('aria-expanded') === 'false'"))
      await touchPage("#navRemote");
    if (await cdp.evaluate("document.querySelector('#workspace-remote-quick-open')?.getAttribute('aria-pressed') === 'true'")) {
      await touchPage("#workspace-remote-quick-open");
      await web.wait("document.querySelector('#workspace-remote-quick-open')?.getAttribute('aria-pressed') === 'false'");
    }
    const row = `[data-remote-profile-id="${profileId}"].remote-profile-row .conn-primary-action`;
    const collapsed = '#connectionGroups [data-action="connection-group-toggle"][aria-expanded="false"],' +
      '#connectionGroups .remote-host-head[aria-expanded="false"]';
    for (let level = 0; level < 2; level++) {
      await web.wait(`!!document.querySelector(${JSON.stringify(row)}) ||
        !!document.querySelector(${JSON.stringify(collapsed)})`);
      if (await cdp.evaluate(`!!document.querySelector(${JSON.stringify(row)})`)) break;
      await touchPage(collapsed);
    }
    await touchPage(row);
    try {
      await until(async () => {
        await approveInspectionHost(stage);
        return cdp.evaluate("!!document.querySelector('#remoteDesktopLaunchButton:not(:disabled)')");
      },
        "The product launch button did not become ready after host verification", 40_000);
    } catch (error) {
      displayUi.capture("product-launch-unavailable");
      console.log(await cdp.evaluate(`JSON.stringify({
        quick:document.querySelector('#workspace-remote-quick-open')?.getAttribute('aria-pressed'),
        status:document.querySelector('#remoteDesktopStatus')?.innerText,
        button:document.querySelector('#remoteDesktopLaunchButton')?.disabled,
        server:document.querySelector('#xdmcpServerState')?.innerText.slice(0,1200)
      })`));
      throw error;
    }
    assert.equal(await cdp.evaluate("!!document.querySelector('.desktop-integration-authorization')"), false);
    assert.equal(await cdp.evaluate(`document.querySelector('#view-remote-desktop').innerText.includes(
      document.documentElement.lang === 'zh-CN' ? '加密连接' : 'encrypted connection')`), true);
    await until(async () => {
      await approveInspectionHost("guide-" + stage);
      return cdp.evaluate(`document.querySelector('#xdmcpServerState')?.innerText.includes(
        document.documentElement.lang === 'zh-CN' ? 'Android 已内置显示' : 'Android includes its own display')`);
    }, "The Android XDMCP diagnostic guide did not finish rendering", 40_000);
    assert.equal(await cdp.evaluate("document.documentElement.scrollWidth <= innerWidth + 2"), true,
      "The XDMCP product page must not overflow horizontally");
    assert.equal(await cdp.evaluate(`document.documentElement.lang !== 'en-US' ||
      !/[\\u3400-\\u9fff]/.test([...document.querySelectorAll('#view-remote-desktop .remote-desktop-actions button')]
        .map(e=>e.innerText+' '+e.title+' '+e.getAttribute('aria-label')).join(' '))`), true,
      "English XDMCP actions must not retain Chinese labels");
    await web.capture("product-page-" + stage);
  };
  try {
    await checkAndroidXdmcpBoundary(cdp);
    if (pam) {
      assert.ok(["192.168.31.76", "192.168.31.77"].includes(saved.ssh_host));
      originalAccounts = await accountState(client);
      input = await require("./xdmcp-pam-input.cjs").createPamInput();
      if (product) assert.equal((await api("/api/runtime-settings", "PUT",
        {remote_desktop_quick_open_enabled:false})).status, 200);
    }
    const command = pam ? "exec unshare --mount --pid --fork --mount-proc --propagation private " +
      "python3 -I -u -c " + shellQuote(fs.readFileSync(path.join(__dirname, "xdmcp-pam-manager.py"), "utf8"))
      : `exec python3 -I -u -c ${shellQuote(control)}`;
    manager = await new Promise((resolve, reject) => client.exec(buildRemotePosixCommand(
      command), (error, channel) => error ? reject(error) : resolve(channel)));
    manager.on("data", bytes => {text = (text + bytes).slice(pam ? -8192 : -4096);});
    manager.stderr.on("data", () => {});
    manager.on("error", () => {exited = true;});
    manager.on("close", () => {exited = true;});
    if (pam) {
      password = randomBytes(16).toString("hex");
      const payload = Buffer.from(JSON.stringify({password,nonce}) + "\n");
      await new Promise(resolve => manager.write(payload, () => {payload.fill(0);resolve();}));
    }
    await until(() => /^READY \d+ \d+/m.test(text) || exited, "Isolated LightDM did not become ready");
    assert.equal(exited, false, "Isolated LightDM exited before Query");
    const [, port, managerPid] = /^READY (\d+) (\d+)/m.exec(text).map(Number);
    const created = await api("/api/remote-profiles", "POST", {
      name:"Android real XDMCP " + randomUUID(), protocol:"xdmcp", host:saved.ssh_host, port,
      options:{mode:"query", ssh_connection_id:connectionId, width:1280, height:1024, window_mode:"resizable"}
    });
    assert.equal(created.status, 201); profileId = created.data.id;
    if (await cdp.evaluate("!!document.querySelector('.language-onboarding')")) {
      await web.touch('.language-onboarding input[value="en-US"]');
      await web.touch('.language-onboarding button[type="submit"]');
      await web.wait("!document.querySelector('.language-onboarding')");
    }
    await web.touch(await cdp.evaluate("document.querySelector('#mobileRemote')?.checkVisibility()")
      ? "#mobileRemote" : "#navRemote");
    let attempt = 0;
    const launch = async (width = 1280, height = 1024, windowMode = "resizable") => {
      const key = `${width}x${height}-${windowMode}-${++attempt}`;
      assert.equal((await api(`/api/remote-profiles/${profileId}`, "PUT", {
        name:created.data.name || "Android real XDMCP", protocol:"xdmcp", host:saved.ssh_host, port,
        options:{mode:"query", ssh_connection_id:connectionId, width, height, window_mode:windowMode}
      })).status, 200);
      if (product) {
        await openProductPage(key);
        await web.touch("#remoteDesktopLaunchButton");
      } else await cdp.evaluate(`(async()=>{
        const {sharedServices}=await import(${JSON.stringify(sharedUrl)});
        const {remoteServices}=await import(${JSON.stringify(remoteUrl)});
        await sharedServices.termaWorkspaceRefresh.load();
        const state=window.__xdmcpCheck={done:false,result:null};
        remoteServices.termaRemoteClients.launch(${profileId}).then(result=>{state.result=result;state.done=true;});
        return true;
      })()`);
      await waitNode(node => /^(Open XDMCP|打开 XDMCP)$/.test(node.text));
      displayUi.capture("xdmcp-confirm-" + key);
      tap(await revealNode(node => /^(Connect|连接)$/.test(node.text)));
      await web.wait("!!document.querySelector('#sshHostTrustOnce')");
      const challenge = await cdp.evaluate("document.querySelector('[aria-labelledby=sshHostTrustTitle]').innerText");
      assert.ok(trustedFingerprints.some(fingerprint => challenge.includes(fingerprint)),
        "Native launch must show the independently verified SSH host key");
      await web.capture("host-trust-" + key);
      await web.touch("#sshHostTrustOnce");
      const opened = await waitNode(node => {
        if (pam && /XDMCP session has ended|XDMCP could not|XDMCP 会话已结束|XDMCP 启动失败/.test(node.text))
          throw Error("The normal display manager ended before the greeter became usable");
        return /^(Stop XDMCP|停止 XDMCP|Got it|知道了)$/.test(node.text);
      }, 20);
      if (/^(Got it|知道了)$/.test(opened.text)) {
        tap(opened);
        await waitNode(node => /^(Stop XDMCP|停止 XDMCP)$/.test(node.text));
      }
      if (!product) {
        await until(() => cdp.evaluate("window.__xdmcpCheck.done"), "Saved XDMCP launch did not complete");
        const result = await cdp.evaluate("window.__xdmcpCheck.result");
        assert.equal(result?.native_android, true);
        assert.equal(result?.protocol, "xdmcp");
        assert.equal(result?.connected, true);
        assert.ok(!JSON.stringify(result).includes("MIT-MAGIC"), "No display grant may be returned to WebView");
      }
      const surface = await waitNode(node => /^(X11 display|X11 显示)$/.test(node["content-desc"]));
      const [left, top, right, bottom] = surface.bounds.match(/\d+/g).map(Number);
      assert.ok(Math.abs((right-left) / (bottom-top) - width/height) < .015,
        "The displayed viewport must preserve the saved desktop aspect ratio");
      if (windowMode === "fullscreen") {
        await waitNode(node => /^(Exit full screen|退出全屏)$/.test(node.text));
        // Dismiss Android's one-time immersive education without hiding the display.
        const education = nodes().find(node => /^(Got it|知道了)$/.test(node.text));
        if (education) tap(education);
      }
      let inspected = false;
      displayUi.capture("xdmcp-before-inspect-" + key);
      if (!pam) await until(async () => {
        text = text.replace(/^SIZE \d+ \d+\r?$/gm, "");
        manager.write("inspect\n");
        await delay(350);
        inspected = new RegExp(`^SIZE ${width} ${height}\\r?$`, "m").test(text);
        return inspected;
      }, "The real display manager did not observe the saved desktop geometry", 15_000)
        .catch(error => {throw Error(error.message + "\n" + text.slice(-1500));});
      displayUi.capture("xdmcp-lightdm-" + key);
    };
    socketOpened = true;
    await launch();
    if (pam) {
      const username = /^READY \d+ \d+ (termax[a-f0-9]{12})/m.exec(text)?.[1];
      assert.ok(username);
      const status = async check => {
        await until(async () => {
          text = text.replace(/^(?:STATE \w+|REJECTED \d+|AUTH_TARGET \w+)\r?$/gm, "");
          manager.write("state\n");
          await delay(250);
          return check(text);
        }, "Normal PAM session did not reach its expected state", 20_000);
      };
      manager.write("state\n");
      await delay(1500);
      await input.type(username, 700, 472);
      manager.write("state\n");
      displayUi.capture("xdmcp-pam-username");
      await delay(500);
      await input.type(randomBytes(16).toString("hex"), 700, 512);
      await status(value => /^REJECTED [1-9]\d*/m.test(value) &&
        /^AUTH_TARGET true/m.test(value) && /^STATE waiting/m.test(value));
      displayUi.capture("xdmcp-pam-rejected");
      await input.type(password, 700, 512);
      password = null;
      await status(value => /^STATE session/m.test(value));
      displayUi.capture("xdmcp-pam-session");
      await input.type(nonce, 300, 160);
      await status(value => /^STATE input/m.test(value));
      displayUi.capture("xdmcp-pam-input");
      await input.type("logout", 300, 160);
      await status(value => /^STATE ended/m.test(value));
      await closeDisplay();
      pamPassed = true;
      console.log("PASS normal PAM: isolated account database, wrong password rejected, authenticated user xterm, native input and logout");
      if (product) {
        cdp = await runWebUiMatrix(cdp, async (current, {stage}) => {
          cdp = current;
          setClient(cdp);
          await openProductPage(stage);
          await web.touch("#remoteDesktopLaunchButton");
          await waitNode(node => /^(Open XDMCP|打开 XDMCP)$/.test(node.text));
          displayUi.capture("product-confirm-" + stage);
          tap(await waitNode(node => /^(Cancel|取消)$/.test(node.text)));
          await web.wait("!!document.querySelector('#remoteDesktopLaunchButton:not(:disabled)')");
          assert.equal(device("shell", "ps", "-A").includes("com.zmide.terma:x11"), false);
          assert.equal(await cdp.evaluate(`![...document.querySelectorAll('.toast.error')]
            .some(e=>/XDMCP.*cancel|本次 XDMCP/.test(e.innerText))`), true,
            "Explicit native cancellation must not display a failure toast");
          await web.capture("product-cancelled-" + stage);
          await web.touch("#remoteDesktopEditButton");
          await web.wait("!!document.querySelector('#remoteProfileForm')");
          assert.equal(await cdp.evaluate(`document.querySelector('#remoteProfileForm').innerText.includes(
            document.documentElement.lang === 'zh-CN' ? 'Android 已内置显示' : 'Android includes its own display')`), true);
          assert.equal(await cdp.evaluate(`!/Xephyr|Windows|XQuartz/.test(
            document.querySelector('#remoteProfileForm').innerText)`), true,
            "Android configuration must not retain desktop-only X Server instructions");
          await cdp.evaluate("document.querySelector('#remoteProfileForm .remote-protocol-guide').scrollIntoView({block:'center'});true");
          await web.capture("product-editor-" + stage);
          await web.touch("#remoteProfileForm .actions > button:last-child");
          await web.wait("!document.querySelector('#remoteProfileForm')?.checkVisibility()");
          await openProductPage("after-editor-" + stage);
          console.log("PASS XDMCP product page, native confirmation and cancellation: " + stage);
        });
        setClient(cdp);
      }
      return;
    }
    const surface = await waitNode(node => /^(X11 display|X11 显示)$/.test(node["content-desc"]));
    displayUi.assertActionsVisible();
    displayUi.capture("xdmcp-real-lightdm");
    tap(await waitNode(node => /^(Workspace|工作区)$/.test(node.text)));
    assert.equal((await api("/api/auth/status")).status, 200);
    await delay(500);
    assert.ok(device("shell", "ps", "-A").includes("com.zmide.terma:x11"),
      "Closing only the authentication WebSocket must keep the connected display");
    tap(await waitNode(node => node.text === "XDMCP"));
    await waitNode(node => /^(Stop XDMCP|停止 XDMCP)$/.test(node.text));
    displayUi.capture("xdmcp-returned");
    await closeDisplay();
    for (const [width, height, mode] of [[1440, 900, "fixed"], [1920, 1080, "fullscreen"]]) {
      await launch(width, height, mode);
      displayUi.assertActionsVisible();
      await closeDisplay();
      console.log(`PASS saved APK XDMCP geometry: ${width}x${height}, ${mode}, real LightDM/xwininfo and matching viewport`);
    }
    console.log("PASS saved APK XDMCP: real Linux SSH, private JNI, isolated LightDM test greeter, auth-socket handoff and explicit stop");
    await launch();
    device("shell", "input", "keyevent", "KEYCODE_HOME");
    await until(() => !device("shell", "ps", "-A").includes("com.zmide.terma:x11"),
      "Backgrounding must close the XDMCP display");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    await waitNode(node => /XDMCP stopped when|后台/.test(node.text));
    displayUi.capture("xdmcp-background");
    await closeDisplay();
    await cdp.evaluate(`(async()=>{
      const {remoteServices}=await import(${JSON.stringify(remoteUrl)});
      const state=window.__xdmcpCancelled={done:false};
      remoteServices.termaRemoteClients.launch(${profileId}).then(result=>{state.result=result;state.done=true;});return true;
    })()`);
    await waitNode(node => /^(Open XDMCP|打开 XDMCP)$/.test(node.text));
    tap(await waitNode(node => /^(Cancel|取消)$/.test(node.text)));
    await until(() => cdp.evaluate("window.__xdmcpCancelled.done"), "Cancelled native confirmation did not settle");
    assert.equal(await cdp.evaluate("window.__xdmcpCancelled.result"), null);
    assert.equal(device("shell", "ps", "-A").includes("com.zmide.terma:x11"), false);
    console.log("PASS APK XDMCP: shared host-trust dialog, explicit one-time approval, native confirmation cancellation and background revocation");
    // Check the isolated manager before asking its control channel to stop.
    const alive = await new Promise((resolve, reject) => client.exec(`/bin/kill -0 ${managerPid}`,
      (error, channel) => {
        if (error) return reject(error);
        channel.on("data", () => {}); channel.stderr.on("data", () => {});
        channel.on("error", reject); channel.on("close", resolve);
      }));
    assert.equal(alive, 0);
    assert.ok(surface.bounds);
  } finally {
    try {
      if (product) {
        // A locale change may destroy the old WebView before the matrix callback.
        // Reconnect even after a failed case so owned profiles can still be removed.
        cdp.close();
        cdp = await openDevTools();
        setClient(cdp);
      }
      if (socketOpened) {
        await cdp.evaluate("window.__xdmcpCheck?.socket?.close();delete window.__xdmcpCheck;delete window.__xdmcpCancelled;true");
        await closeDisplay();
      }
      if (profileId) assert.equal((await api(`/api/remote-profiles/${profileId}`, "DELETE")).status, 200);
    } finally {
      password = null;
      try {input?.close();}
      finally {
        try {
          if (manager && !exited) manager.write("\n");
          if (manager) await until(() => exited, "The isolated LightDM control process survived cleanup", 15_000);
          assert.ok(!manager || text.includes("CLEAN"), "Remote LightDM test directory was not cleaned");
          if (pam && !pamPassed) console.log(text.split(/\r?\n/).filter(line => /^DIAG /.test(line)).join("\n"));
        } finally {
          if (originalAccounts) {
            assert.equal(await accountState(client), originalAccounts, "The host account databases changed");
            console.log("PASS host passwd/group/shadow/gshadow and normal PAM rules remained byte-for-byte unchanged");
          }
        }
      }
    }
  }
}
module.exports = {checkRealXdmcp, checkAndroidXdmcpBoundary};
