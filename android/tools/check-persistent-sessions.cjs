"use strict";

// Uses the installed APK and a verified real SSH connection supplied by
// check-sftp. No terminal transport, feature state or API is replaced.
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");
const {device, delay, openDevTools} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const {terminalSessionName} = require("../../dist/terminal-session");
const directory = "F:/TermaAndroid/persistent-device-check";

async function checkPersistentSessions(cdp, {api, connectionId, client, setClient, backend = "tmux"}) {
  assert.ok(["tmux", "screen"].includes(backend));
  const serial = process.env.ANDROID_SERIAL || "emulator-5554";
  assert.match(serial, /^emulator-\d+$/, "Process-stop checks require a disposable emulator");
  const owned = new Set();
  let stage = "starting";
  const {touch, wait, visible, capture, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  const execute = command => new Promise((resolve, reject) => {
    client.exec(command, (error, channel) => {
      if (error) return reject(error);
      let stdout = "", stderr = "";
      channel.on("data", chunk => { stdout += chunk; });
      channel.stderr.on("data", chunk => { stderr += chunk; });
      channel.on("error", reject);
      channel.on("close", code => resolve({code, stdout:stdout.trim(), stderr:stderr.trim()}));
    });
  });
  const sessionTarget = id => {
    assert.ok(owned.has(id), "Only this check's generated or observed UI-created session may be inspected or stopped");
    return "'" + terminalSessionName(id) + "'";
  };
  const screenIdentity = async id => {
    const name = sessionTarget(id);
    const result = await execute(`LC_ALL=C screen -ls 2>/dev/null | awk -v name=${name} '$1 ~ /^[0-9]+[.]/ && substr($1,index($1,".")+1)==name { print $1 }'`);
    assert.equal(result.code, 0);
    if (result.stdout) assert.match(result.stdout, new RegExp("^\\d+\\." + terminalSessionName(id) + "$"));
    return result.stdout;
  };
  const tmuxTarget = id => "'=" + sessionTarget(id).slice(1);
  const tmuxPaneTarget = id => tmuxTarget(id).slice(0, -1) + ":'";
  const hasSession = async id => backend === "screen" ? Boolean(await screenIdentity(id))
    : (await execute(`tmux has-session -t ${tmuxTarget(id)} 2>/dev/null`)).code === 0;
  const waitStopped = async id => {
    // screen -X acknowledges a queued quit before its server exits. Verify the
    // resulting remote state with a bound rather than assuming synchronous exit.
    for (let attempt = 0; attempt < 50 && await hasSession(id); attempt++) await delay(100);
    assert.equal(await hasSession(id), false, "Explicit termination did not remove the owned remote session");
  };
  const snapshot = async id => {
    const identity = backend === "screen" ? await screenIdentity(id) : "";
    if (backend === "screen") assert.ok(identity);
    const result = await execute(backend === "screen"
      ? `ps --ppid ${identity.split(".")[0]} -o pid=`
      : `tmux display-message -p -t ${tmuxPaneTarget(id)} '#{pane_pid}'`);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /^\d+$/);
    return result.stdout;
  };
  const stop = async id => {
    if (backend === "screen") {
      const identity = await screenIdentity(id);
      if (identity) assert.equal((await execute(`screen -S '${identity}' -X quit`)).code, 0);
    } else assert.equal((await execute(`tmux kill-session -t ${tmuxTarget(id)} 2>/dev/null || true`)).code, 0);
    await waitStopped(id);
    owned.delete(id);
  };
  async function checkIdentityIsolation() {
    const id = "android-" + randomUUID().replaceAll("-", ""), neighbour = id + "-extra";
    owned.add(id); owned.add(neighbour);
    const create = value => backend === "screen"
      ? `screen -dmS ${sessionTarget(value)} sh -c 'exec /bin/sh -i'`
      : `tmux new-session -d -s ${sessionTarget(value)} 'exec /bin/sh -i'`;
    assert.equal((await execute(create(neighbour))).code, 0);
    for (const selected of [backend, "auto"]) {
      assert.equal((await api(`/api/connections/${connectionId}/terminal-session`, "POST", {
        action:"terminate", backend:selected, session_id:id
      })).status, 200);
      assert.ok(await hasSession(neighbour), "Terminating an absent identity stopped its prefix neighbour");
    }
    assert.equal((await execute(create(id))).code, 0);
    assert.equal((await api(`/api/connections/${connectionId}/terminal-session`, "POST", {
      action:"terminate", backend, session_id:id
    })).status, 200);
    await waitStopped(id);
    assert.ok(await hasSession(neighbour), "Terminating the exact identity stopped its prefix neighbour");
    await stop(id); await stop(neighbour);
    console.log("PASS APK " + backend + " exact-identity termination leaves prefix neighbours running");
  }
  const text = "document.querySelector('#terminalMount .xterm-rows')?.textContent||''";
  // The active toolbar's status is compacted away in a short landscape view.
  // Select its owner, rather than an old tab or the status text's visibility.
  const connected = "document.querySelector('.terminal-toolbar:not([hidden]) #terminalStatus')?.dataset.connectionState==='connected'";
  const sessionButton = ".terminal-toolbar:not([hidden]) .terminal-session-button";
  const send = async command => {
    await touch("#terminalMount .xterm-screen");
    await cdp.command("Input.insertText", {text:command});
    await cdp.command("Input.dispatchKeyEvent", {type:"keyDown", key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
    await cdp.command("Input.dispatchKeyEvent", {type:"keyUp", key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
    await hideKeyboard();
  };
  const tab = () => cdp.evaluate(`JSON.parse(localStorage.getItem('workspaceTabs')||'{}')
    .tabs?.find(t=>t.kind==='terminal'&&t.id===${connectionId}&&t.sessionMode==='persistent')`);
  async function openTerminal(size) {
    await hideKeyboard();
    if (await cdp.evaluate(visible('[data-panel-action="hide"]'))) await touch('[data-panel-action="hide"]');
    if (size.name === "phone" && await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
    if (!await cdp.evaluate(visible("#connectionGroups")))
      await touch(size.name === "phone" ? "#mobileConnections" : "#navConnections");
    const group = '[data-action="connection-group-toggle"][data-group="Android%20checks"]';
    await wait(visible(group));
    if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)}).getAttribute('aria-expanded')==='false'`))
      await touch(group);
    await touch(`[data-action="connection-open-terminal"][data-connection-id="${connectionId}"]`);
    await wait(connected);
    await hideKeyboard();
    if (await cdp.evaluate(`document.querySelector(${JSON.stringify(sessionButton)})?.getAttribute('aria-pressed')!=='true'`))
      await touch(sessionButton);
    await wait(`document.querySelector(${JSON.stringify(sessionButton)})?.getAttribute('aria-pressed')==='true'`);
    await wait(connected);
    let current;
    for (let attempt = 0; attempt < 30 && !current; attempt++) {
      current = await tab();
      if (!current) await delay(100);
    }
    assert.ok(current?.persistentSessionId, "The production workspace must save its persistent identity");
    if (backend === "screen") assert.equal(current.sessionBackend, "screen", "Configured screen startup must preserve its backend");
    assert.match(current.persistentSessionId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
    owned.add(current.persistentSessionId);
    for (let attempt = 0; attempt < 50 && !await hasSession(current.persistentSessionId); attempt++) await delay(100);
    assert.ok(await hasSession(current.persistentSessionId), "The real remote " + backend + " session was not created");
    return current;
  }
  async function check(client, context) {
    cdp = client; setClient(client); stage = context.stage;
    const current = await openTerminal(context.size);
    const id = current.persistentSessionId, pid = await snapshot(id);
    if (backend === "tmux") {
      const options = await execute(`tmux show-options -t ${tmuxPaneTarget(id)} status; tmux show-options -t ${tmuxPaneTarget(id)} mouse`);
      assert.equal(options.code, 0);
      assert.equal(options.stdout, "status off\nmouse off", "The managed terminal must disable tmux's status bar and mouse handling");
    }
    const marker = "ANDROID_PERSIST_" + randomUUID().replaceAll("-", "");
    await send(`TERMA_ANDROID_STATE=${marker}; cd /tmp; printf '\\nTERMA_STATE:%s:%s:%s\\n' "$TERMA_ANDROID_STATE" "$$" "$PWD"`);
    const expected = `TERMA_STATE:${marker}:${pid}:/tmp`;
    await wait(`(${text}).includes(${JSON.stringify(expected)})`);
    await capture(stage + "-persistent");
    const origin = await cdp.evaluate("location.origin");

    // Real package stop kills the embedded Node and the WebView. The backend must
    // retain the original shell independently of both Android processes.
    cdp.close();
    device("shell", "am", "force-stop", "com.zmide.terma");
    await delay(1400);
    assert.ok(await hasSession(id), "Stopping Android must not stop the remote session");
    assert.equal(await snapshot(id), pid, "Remote shell PID changed while Android was stopped");
    device("shell", "am", "start", "-n", "com.zmide.terma/.MainActivity");
    cdp = await openDevTools(); setClient(cdp);
    assert.equal(await cdp.evaluate("location.origin"), origin, "A cold start changed the saved workspace origin");
    assert.equal(await cdp.evaluate("fetch('/api/connections',{credentials:'omit'}).then(r=>r.status)"), 401);
    // Mobile intentionally starts in the explorer with restored tabs above it.
    // Open the real restored tab rather than inspecting an invisible terminal.
    if (context.size.name === "phone") {
      await touch(`[data-action="mobile-workspace-tab-activate"][data-tab-key="${current.key}"]`);
    }
    await wait(visible("#terminalMount"));
    await wait(connected);
    assert.equal((await tab())?.persistentSessionId, id);
    await wait(`(${text}).includes(${JSON.stringify(expected)})`);
    await send(`printf '\\nTERMA_RESTORED:%s:%s:%s\\n' "$TERMA_ANDROID_STATE" "$$" "$PWD"`);
    await wait(`(${text}).includes(${JSON.stringify(`TERMA_RESTORED:${marker}:${pid}:/tmp`)})`);
    assert.equal(await snapshot(id), pid);
    const layout = await cdp.evaluate(`({
      language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
      overflow:document.documentElement.scrollWidth>innerWidth+1,
      persistent:document.querySelector('[data-terminal-shell-status]')?.dataset.terminalShellStatus,
      labels:[...document.querySelectorAll('.terminal-toolbar button')].map(e=>[e.textContent,e.title,e.getAttribute('aria-label')].join(' ')).join('\\n')
    })`);
    assert.equal(layout.language, context.language); assert.equal(layout.theme, context.theme);
    assert.equal(layout.overflow, false); assert.equal(layout.persistent, "persistent");
    if (context.language === "en-US") assert.doesNotMatch(layout.labels, /[\u4e00-\u9fff]/);
    await capture(stage + "-cold-restored");
    await touch(sessionButton);
    await touch('[data-terminal-display-action="terminate-session"]');
    await wait(visible('.modal-card [data-choice="1"]'));
    // Cancelling must retain the same remote shell; both controls must remain
    // reachable in the narrow viewport before the destructive confirmation.
    await capture(stage + "-terminate-confirm");
    await touch('.modal-card [data-choice="1"]');
    assert.equal(await snapshot(id), pid);
    await touch(sessionButton);
    await touch('[data-terminal-display-action="terminate-session"]');
    await touch('.modal-card [data-choice="0"]');
    await wait(`document.querySelector(${JSON.stringify(sessionButton)})?.getAttribute('aria-pressed')==='false'`);
    await waitStopped(id);
    await wait("document.querySelector('#terminalStatus')?.dataset.connectionState==='disconnected'");
    // Ending the remote Shell leaves the normal tab disconnected until the
    // user explicitly presses Enter; it must not recreate the persistent session.
    await send("");
    await wait(connected);
    assert.equal(await hasSession(id), false, "Normal reconnect recreated a terminated persistent identity");
    owned.delete(id);
    console.log("PASS APK " + backend + " PID, directory, variable, history, cold restart and terminate/cancel " + stage);
    return cdp;
  }
  try {
    assert.equal((await execute("command -v " + backend)).code, 0, "The authorized test server requires " + backend);
    await checkIdentityIsolation();
    for (const value of ["../invalid", "x;false", "x".repeat(65)]) {
      const rejected = await api(`/api/connections/${connectionId}/terminal-session`, "POST", {
        action:"terminate", backend, session_id:value
      });
      assert.ok(rejected.status >= 400, "Malformed remote identities must be rejected");
    }
    assert.equal((await api(`/api/connections/${connectionId}/terminal-session`, "POST", {
      action:"execute", backend, session_id:"unowned"
    })).status, 400);
    cdp = await runWebUiMatrix(cdp, check); setClient(cdp);
    return cdp;
  } catch (error) {
    try { await capture("failure"); } catch (captureError) {
      console.error("Unable to capture failed persistent-session UI: " + captureError.message);
    }
    throw new Error(stage + ": " + error.message, {cause:error});
  } finally {
    for (const id of owned) await stop(id);
  }
}

module.exports = {checkPersistentSessions};
