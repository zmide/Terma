"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const tls = require("node:tls");
const {X509Certificate} = require("node:crypto");
const {execFileSync, spawn} = require("node:child_process");
const {device} = require("./check-runtime.cjs");

async function fixture(mode, context, counts) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {}); // Deliberate certificate rejection resets the fixture socket.
    socket.setTimeout(10_000, () => socket.destroy());
    if (mode === "hold") return;
    socket.once("data", bytes => {
      assert.ok(bytes.length >= 11 && bytes[0] === 3, "Expected a real RDP connection request");
      if (mode === "malformed") return socket.end(Buffer.from([3, 0, 0, 5, 0xff]));
      const response = Buffer.from("030000130ed000000000000200080001000000", "hex");
      if (mode === "plain") response.writeUInt32LE(0, 15);
      socket.write(response, () => {
        if (mode === "plain") return socket.end();
        const secure = new tls.TLSSocket(socket, {isServer:true, secureContext:context});
        sockets.add(secure);
        secure.on("close", () => sockets.delete(secure));
        secure.on("error", () => {});
        secure.on("secure", () => { counts.handshakes++; });
        secure.on("data", () => {
          // MCS starts only after explicit certificate consent.
          counts.afterCertificate++;
          secure.destroy();
        });
      });
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {port:server.address().port, close:async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }};
}
async function main() {
  assert.match(process.env.ANDROID_SERIAL || "", /^emulator-\d+$/, "Use an owned Android emulator");
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use a task-owned directory");
  const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "rdp");
  fs.mkdirSync(directory, {recursive:true});
  const key = path.join(directory, "fixture-key.pem"), cert = path.join(directory, "fixture-cert.pem");
  execFileSync(process.env.TERMA_OPENSSL || "C:/Program Files/Git/usr/bin/openssl.exe", [
    "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=Terma local protocol fixture", "-keyout", key, "-out", cert
  ], {stdio:"pipe", windowsHide:true, env:{...process.env, MSYS_NO_PATHCONV:"1"}});
  const context = tls.createSecureContext({key:fs.readFileSync(key), cert:fs.readFileSync(cert)});
  const fingerprint = new X509Certificate(fs.readFileSync(cert)).fingerprint256.replaceAll(":", "").toLowerCase();
  const counts = {handshakes:0, afterCertificate:0};
  const fixtures = [];
  const screenOnly = process.argv.includes("--screen-only");
  const launchOnly = process.argv.includes("--launch-only");
  const queueOnly = process.argv.includes("--queue-only");
  const nlaOnly = process.argv.includes("--nla-only");
  const nlaScreenOnly = process.argv.includes("--nla-screen-only");
  const hardwareOnly = process.argv.includes("--hardware-only");
  const viewportOnly = process.argv.includes("--viewport-only");
  const cursorOnly = process.argv.includes("--cursor-only");
  const keysOnly = process.argv.includes("--keys-only");
  const clipboardOnly = process.argv.includes("--clipboard-only");
  const optionsOnly = process.argv.includes("--options-only");
  const audioOnly = process.argv.includes("--audio-only");
  const dynamicOnly = process.argv.includes("--dynamic-only");
  const dynamicScreenOnly = process.argv.includes("--dynamic-screen-only");
  const fullscreenOnly = process.argv.includes("--fullscreen-only");
  const clipboardUiOnly = process.argv.includes("--clipboard-ui-only");
  const clipboardScreenOnly = process.argv.includes("--clipboard-screen-only") || clipboardUiOnly;
  const screen = process.argv.includes("--screen") || screenOnly;
  const display = process.argv.includes("--display") || screen || launchOnly || nlaOnly || nlaScreenOnly || hardwareOnly || viewportOnly || cursorOnly || keysOnly || clipboardOnly || clipboardScreenOnly || optionsOnly || audioOnly || fullscreenOnly || dynamicOnly || dynamicScreenOnly;
  const staged = [];
  try {
    for (const mode of ["tls", "hold", "plain", "malformed"]) fixtures.push(await fixture(mode, context, counts));
    if (display) {
      device("shell", "run-as", "com.zmide.terma", "mkdir", "-p", "cache");
      for (const [source, name] of [[cert, "cert"], [key, "key"]]) {
        const temporary = `/data/local/tmp/terma-rdp-fixture-${name}.pem`;
        staged.push(temporary);
        device("push", source, temporary);
        device("shell", "run-as", "com.zmide.terma", "cp", temporary, `cache/rdp-fixture-${name}.pem`);
      }
    }
    const clipboardUiMethods = ["manualPreviewsRequireSeparateTransferActionsAndKeepViewport",
      "closingPendingReceiveRejectsLateTextWithoutChangingAndroidClipboard",
      "backgroundStopsExchangeAndReturningDoesNotRestorePreviews"];
    const classes = dynamicScreenOnly ? "com.zmide.terma.NativeRdpDynamicScreenTest"
      : dynamicOnly ? "com.zmide.terma.NativeRdpDynamicDisplayTest"
      : fullscreenOnly ? "com.zmide.terma.NativeRdpFullscreenTest"
      : audioOnly ? "com.zmide.terma.NativeRdpAudioTest"
      : optionsOnly ? "com.zmide.terma.NativeRdpOptionsTest"
      : clipboardUiOnly ? clipboardUiMethods.map(name => `com.zmide.terma.NativeRdpClipboardScreenTest#${name}`).join(",")
      : clipboardScreenOnly ? "com.zmide.terma.NativeRdpClipboardScreenTest"
      : clipboardOnly ? "com.zmide.terma.NativeRdpClipboardTest"
      : keysOnly ? "com.zmide.terma.NativeRdpKeysTest"
      : cursorOnly ? "com.zmide.terma.NativeRdpCursorTest"
      : viewportOnly ? "com.zmide.terma.NativeRdpViewportTest"
      : hardwareOnly ? "com.zmide.terma.NativeRdpHardwareTest"
      : nlaScreenOnly ? "com.zmide.terma.NativeRdpNlaScreenTest"
      : nlaOnly ? "com.zmide.terma.NativeRdpNlaTest"
      : launchOnly ? "com.zmide.terma.NativeRdpLaunchScreenTest"
      : queueOnly ? "com.zmide.terma.NodeRdpLaunchTest"
      : screenOnly ? "com.zmide.terma.NativeRdpScreenTest"
      : "com.zmide.terma.NativeRdpCoreTest" + (display ? ",com.zmide.terma.NativeRdpDisplayTest" : "")
        + (screen ? ",com.zmide.terma.NativeRdpScreenTest" : "");
    const args = ["shell", "am", "instrument", "-w", "-e", "class", classes,
      "-e", "rdpTlsPort", String(fixtures[0].port), "-e", "rdpHeldPort", String(fixtures[1].port),
      "-e", "rdpPlainPort", String(fixtures[2].port), "-e", "rdpMalformedPort", String(fixtures[3].port),
      "-e", "rdpFingerprint", fingerprint, "com.zmide.terma.test/androidx.test.runner.AndroidJUnitRunner"];
    // The fixture must keep serving while instrumentation runs.
    const report = await new Promise((resolve, reject) => {
      const child = spawn(process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe",
        ["-s", process.env.ANDROID_SERIAL, ...args], {windowsHide:true});
      let output = "";
      // Clipboard UI includes a real 31-second expiry and SystemUI overlay waits;
      // large-font layouts also require actual scrolling before each transfer.
      // Fullscreen covers four sessions, the OS coachmark, IME and backgrounding.
      const timeout = setTimeout(() => {
        child.kill(); reject(Error("RDP instrumentation timeout\n" + output));
      }, clipboardScreenOnly || audioOnly || fullscreenOnly || dynamicScreenOnly ? 240_000 : 120_000);
      child.stdout.on("data", chunk => { output += chunk; });
      child.stderr.on("data", chunk => { output += chunk; });
      child.on("error", error => { clearTimeout(timeout); reject(error); });
      child.on("exit", code => { clearTimeout(timeout); code === 0 ? resolve(output) : reject(Error(output)); });
    });
    fs.writeFileSync(path.join(directory, "instrumentation.txt"), report);
    assert.match(report, dynamicScreenOnly ? /OK \(2 tests\)/ : dynamicOnly ? /OK \(10 tests\)/ : fullscreenOnly ? /OK \(4 tests\)/ : audioOnly ? /OK \(8 tests\)/ : optionsOnly ? /OK \(3 tests\)/ : clipboardOnly ? /OK \(8 tests\)/ : clipboardUiOnly ? /OK \(3 tests\)/ : clipboardScreenOnly ? /OK \(4 tests\)/ : keysOnly || cursorOnly || viewportOnly || hardwareOnly ? /OK \(3 tests\)/ : nlaScreenOnly ? /OK \(2 tests\)/ : nlaOnly ? /OK \(5 tests\)/ : launchOnly ? /OK \(1 test\)/ : queueOnly ? /OK \(5 tests\)/
      : screenOnly ? /OK \(4 tests\)/ : screen ? /OK \(15 tests\)/ : display ? /OK \(11 tests\)/ : /OK \(8 tests\)/,
      report + "\nFixture: " + JSON.stringify(counts));
    if (!screenOnly && !launchOnly && !queueOnly && !nlaOnly && !nlaScreenOnly && !hardwareOnly && !viewportOnly && !cursorOnly && !keysOnly && !clipboardOnly && !clipboardScreenOnly && !optionsOnly && !audioOnly && !fullscreenOnly && !dynamicOnly && !dynamicScreenOnly) {
      assert.ok(counts.handshakes >= 3, "Certificate policy must use real Android TLS handshakes");
      assert.equal(counts.afterCertificate, 1, "Only the explicitly accepted connection may continue RDP");
    }
    // Android normally terminates the instrumentation process after success.
    let pid;
    try { pid = device("shell", "pidof", "com.zmide.terma"); }
    catch (error) { if (error.status !== 1) throw error; }
    if (pid) assert.doesNotMatch(device("logcat", "-d", "--pid=" + pid, "-s", "AndroidRuntime:E"), /FATAL EXCEPTION/);
    if (!screenOnly && !launchOnly && !queueOnly && !nlaOnly && !nlaScreenOnly && !hardwareOnly && !viewportOnly && !cursorOnly && !keysOnly && !clipboardOnly && !clipboardScreenOnly && !optionsOnly && !audioOnly && !fullscreenOnly && !dynamicOnly && !dynamicScreenOnly) console.log("PASS Packaged RDP: JNI validation, capacity, cancellation, TLS fingerprint consent, rejection, plaintext refusal and licenses");
    if (display && !screenOnly && !launchOnly && !nlaOnly && !nlaScreenOnly && !hardwareOnly && !viewportOnly && !cursorOnly && !keysOnly && !clipboardOnly && !clipboardScreenOnly && !optionsOnly && !audioOnly && !fullscreenOnly && !dynamicOnly && !dynamicScreenOnly) console.log("PASS Full loopback RDP TLS peer: frame colors, input PDUs, server resize, queue bounds and display cleanup");
    if (optionsOnly) console.log("PASS RDP options decoded by loopback peer: admin request, fixed size, disabled clipboard channel and manual-only default (not real Windows permissions)");
    if (audioOnly) console.log("PASS RDP PCM16 audio: mode flags, strict formats, independent wave PDUs, Android output service, focus interruption and foreground cleanup (emulator, not physical listening)");
    if (dynamicOnly) console.log("PASS RDP display control: independent raw dynamic-channel PDUs, bounded allocation, geometry, coalescing, plugin refusal, close/reopen and teardown (loopback)");
    if (dynamicScreenOnly) console.log("PASS RDP automatic sizing: real viewport, server acknowledgement, presented pixels, window and IME changes, input and unsupported/limited fallback (emulator)");
    if (fullscreenOnly) console.log("PASS Native RDP full screen: certificate safety, real system bars, panels, IME, Back, disconnect, background and scoped restoration (emulator)");
    if (screen) console.log("PASS Native Miuix RDP: certificate consent, touch, Unicode text, key, resize and background stop");
    if (queueOnly) console.log("PASS Packaged Node RDP launch: private JNI, saved-password consent, foreground, duplicate and cancellation boundaries");
    if (launchOnly) console.log("PASS Saved-profile RDP: native confirmation, password entry, certificate, desktop, cancel and foreground expiry");
    if (nlaOnly) console.log("PASS Loopback RDP NLA: NTLM authentication, desktop, rejected credentials, certificate rejection and consent cancellation (not a real Windows server)");
    if (nlaScreenOnly) console.log("PASS Native RDP NLA: authenticated desktop and retained authentication-failure message (loopback peer)");
    if (hardwareOnly) console.log("PASS Android RDP keyboard, mouse buttons, wheel and focus release via real loopback PDUs (not physical OTG)");
    if (viewportOnly) console.log("PASS Android RDP: bounded zoom, real pinch/pan, transformed input PDUs, Fit and server resize (emulator)");
    if (cursorOnly) console.log("PASS Android RDP cursor: bounded buffers, five-format inversion, malformed masks, alpha, cache, hide, position, no ghosts and real surface zoom (loopback)");
    if (clipboardOnly) console.log("PASS RDP text clipboard: explicit Unicode exchange, fragmentation, bounded payload, cancellation, timeout, malformed data, file refusal and session isolation (loopback)");
    if (clipboardUiOnly) console.log("PASS Miuix RDP clipboard UI: manual previews, separate offer/copy, preserved viewport, late-response cancellation and background stop (emulator)");
    else if (clipboardScreenOnly) console.log("PASS Miuix RDP clipboard: manual Android read, separate offer/copy, sensitive text, expiry, URI/size rejection, late-response cancellation and background stop (emulator)");
    if (keysOnly) console.log("PASS Android RDP: bounded key chords, reverse releases, all presets, reachable Miuix panel, focus handoff and preserved viewport (loopback)");
  } finally {
    for (const item of fixtures) await item.close();
    for (const file of staged) device("shell", "rm", "-f", file);
    if (display) device("shell", "run-as", "com.zmide.terma", "rm", "-f",
      "cache/rdp-fixture-cert.pem", "cache/rdp-fixture-key.pem");
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
