"use strict";

// Production WebView controls and local protocol fixtures; no external model,
// user terminal output or third-party tool is used by this matrix.
const assert = require("node:assert/strict");
const path = require("node:path");
const {device, delay, createRuntimeFixture} = require("./check-runtime.cjs");
const {nodes, waitNode, tap} = require("./check-native.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");
const {assertComposerVisible, assertNativeToolbar, exerciseNativeToolbar} = require("./workspace-ui-geometry.cjs");
assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Use a task-owned screenshot directory");
const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "ai-ui");

async function checkAiUi(cdp, {prefix, provider, mcp, mcpSecret, call, setClient}) {
  const modelStopOnly = process.env.TERMA_ANDROID_AI_UI_SCOPE === "model-stop";
  const layoutCheck = modelStopOnly || process.env.TERMA_ANDROID_AI_UI_SCOPE === "layout";
  const stopOnly = layoutCheck || process.env.TERMA_ANDROID_AI_UI_SCOPE === "mcp-stop";
  const {touch, wait, visible, capture, captureNative, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  const ssh = await createRuntimeFixture();
  const trustIds = new Set();
  let connectionId, stage = "starting";
  const field = async (selector, text) => {
    await touch(selector);
    await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)}).select();true`);
    await cdp.command("Input.insertText", {text});
    await hideKeyboard();
  };
  const select = async (selector, label) => {
    const options = await cdp.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});
      return [...e.options].map(o=>({label:o.textContent,value:o.value}));})()`);
    const index = options.findIndex(option => option.label === label);
    assert.ok(index >= 0, "Unknown production select option: " + label);
    await touch(selector);
    const option = nodes().find(node => node.text === label &&
      ["android.widget.CheckedTextView", "android.widget.TextView"].includes(node.class));
    if (option) {
      tap(option);
    } else {
      // WebView's tablet dropdown is rendered outside the accessibility root
      // on this emulator. Its actual app-owned popup frame provides screen
      // coordinates for equal-height rows, independently of WebView CSS scale.
      const popups = device("shell", "dumpsys", "window", "windows")
        .split(/(?=  Window #)/).filter(window => /u0 PopupWindow:/.test(window) &&
          window.includes("package=com.zmide.terma") && window.includes("isVisible=true"));
      assert.equal(popups.length, 1, "Expected the visible app-owned select popup");
      const frame = /Frames:.*?frame=\[(\d+),(\d+)]\[(\d+),(\d+)]/.exec(popups[0]);
      assert.ok(frame);
      const [left, top, right, bottom] = frame.slice(1).map(Number);
      assert.ok(right > left && bottom > top && options.length <= 5);
      await capture(stage + "-transport-menu");
      device("shell", "input", "tap", String(Math.round((left + right) / 2)),
        String(Math.round(top + (bottom - top) * (index + 0.5) / options.length)));
    }
    await wait(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(options[index].value)}`);
  };
  const layout = async (selector, context) => {
    const state = await cdp.evaluate(`(()=>{
      const root=document.querySelector(${JSON.stringify(selector)});
      return {language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
        overflow:document.documentElement.scrollWidth>innerWidth+1,
        contentOverflow:root.scrollWidth>root.clientWidth+1,
        oversized:[...root.querySelectorAll('*')].filter(e=>e.checkVisibility()&&e.getBoundingClientRect().right>root.getBoundingClientRect().right+1)
          .slice(0,12).map(e=>({tag:e.tagName,id:e.id,class:e.className,width:e.getBoundingClientRect().width})),
        labels:[...root.querySelectorAll('button,label,legend,small,.muted')]
          .map(e=>[e.textContent,e.title,e.getAttribute('aria-label'),e.getAttribute('placeholder')].join(' ')).join('\\n'),
        effects:[...root.querySelectorAll('button')].filter(e=>e.checkVisibility())
          .some(e=>{const s=getComputedStyle(e);return s.boxShadow!=='none'||s.backgroundImage!=='none';})};
    })()`);
    assert.equal(state.language, context.language); assert.equal(state.theme, context.theme);
    assert.equal(state.overflow, false); assert.equal(state.contentOverflow, false, JSON.stringify(state.oversized));
    assert.equal(state.effects, false);
    if (context.language === "en-US") assert.doesNotMatch(state.labels, /[\u4e00-\u9fff]/);
  };
  const send = async text => {
    await field(".terminal-ai-panel [data-terminal-ai-prompt]", text);
    await touch(".terminal-ai-panel [data-terminal-ai-send]");
  };
  const idle = () => wait(`!!document.querySelector('.terminal-ai-panel [data-terminal-ai-stop]')&&
    !document.querySelector('.terminal-ai-panel [data-terminal-ai-stop]').checkVisibility()`);
  async function checkChatStop(context) {
    await touch('.terminal-ai-panel [data-terminal-ai-mode="chat"]');
    const before = provider.requests.length, cancelled = provider.state.cancelled;
    provider.state.slow = true;
    await send("Synthetic stopped model stream");
    await wait(visible(".terminal-ai-panel [data-terminal-ai-stop]"));
    await capture(stage + "-model-waiting");
    await assertComposerVisible(cdp, {busy:true});
    const started = Date.now();
    await touch(".terminal-ai-panel [data-terminal-ai-stop]", {scroll:false});
    await idle();
    for (let attempt = 0; attempt < 50 && provider.active.size; attempt++) await delay(50);
    assert.equal(provider.active.size, 0, "Chat Stop retained its model provider request");
    assert.ok(provider.state.cancelled > cancelled);
    assert.ok(Date.now() - started < 3000, "Chat Stop waited for natural completion or the request timeout");
    assert.equal(provider.requests.length, before + 1, "Chat Stop retried its model");
    provider.state.slow = false;
    await capture(stage + "-model-stopped");
    console.log("PASS APK Chat Stop explicitly releases its actual provider without retry " + context.stage);
  }
  async function checkToolStop(server, context) {
    mcp.state.stallMethod = "tools/call";
    provider.state.answer = `<mcp_call server="${server.id}" tool="echo">{"text":"ANDROID_CANCELLED_TOOL"}</mcp_call>`;
    const cancelledCalls = mcp.calls.length;
    await send("Run the synthetic tool, then wait for cancellation.");
    await wait(visible(".terminal-ai-mcp-approval"));
    await touch('.terminal-ai-mcp-approval [data-action="terminal-ai-approval-approve"]');
    await wait(`document.querySelector('.terminal-ai-panel [data-terminal-ai-stop]').checkVisibility()`);
    for (let attempt = 0; attempt < 60 && mcp.calls.length === cancelledCalls; attempt++) await delay(50);
    assert.equal(mcp.calls.length, cancelledCalls + 1);
    await capture(stage + "-tool-waiting");
    if (layoutCheck) {
      await assertComposerVisible(cdp, {busy:true});
      assert.equal(await cdp.evaluate("document.querySelector('.terminal-ai-panel [data-terminal-ai-prompt]').disabled"),
        true, "The running task retains the existing input lock");
    }
    await touch(".terminal-ai-panel [data-terminal-ai-stop]", {scroll:!layoutCheck});
    await idle();
    for (let attempt = 0; attempt < 30 && mcp.active.size; attempt++) await delay(50);
    assert.equal(mcp.active.size, 0, "Agent Stop retained an active MCP request");
    assert.equal(mcp.calls.length, cancelledCalls + 1, "Agent Stop replayed a tool");
    assert.equal(await cdp.evaluate(`!![...document.querySelectorAll('.terminal-ai-mcp-output pre')]
      .find(e=>e.textContent==='ANDROID_CANCELLED_TOOL')`), false);
    await capture(stage + "-tool-stopped");
    if (layoutCheck) await hideKeyboard();
    mcp.state.stallMethod = "";
    console.log("PASS APK Agent Stop releases the active MCP connection without a late result " + context.stage);
  }
  try {
    connectionId = (await call("/api/connections", "POST", {
      name:prefix, group_name:"Android checks", ssh_host:"10.0.2.2", ssh_port:ssh.sshPort,
      ssh_user:"tester", auth_type:"password", ssh_password:"android-fixture-password",
      x11_mode:"off", ssh_agent_mode:"off"
    }, 201)).id;
    const challenge = await call("/api/ssh/preflight", "POST", {connection_id:connectionId}, 409);
    assert.equal(challenge.challenge.fingerprint, ssh.fingerprint);
    await call("/api/ssh/host-trust", "POST", {token:challenge.challenge.token, mode:"persist"});
    for (const row of (await call("/api/ssh/trusted-hosts?page_size=100")).hosts)
      if (row.host === "10.0.2.2" && row.port === ssh.sshPort) trustIds.add(row.id);
    const base = await call("/api/ai/settings");
    cdp = await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client; setClient(client); stage = context.stage;
      provider.state.slow = false; provider.state.answer = null;
      await call("/api/ai/settings", "PUT", {ai:{...base, user_skills:[], mcp_servers:[]}});
      // Each case starts without the prior case's selected local-terminal tab.
      // Otherwise normal panel restoration creates a fresh Shell on reload.
      if (layoutCheck) await cdp.evaluate("localStorage.removeItem('termaTerminalPanelV1');true");
      await cdp.command("Page.reload"); await delay(1800); await hideKeyboard();
      if (await cdp.evaluate(visible("#operationPanePinGuide:not([hidden]) button")))
        await touch("#operationPanePinGuide button");
      if (await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
      let server;
      if (stopOnly) {
        server = (await call("/api/ai/mcp/servers", "POST", {server:{
          id:prefix + "_" + stage, name:"Synthetic cancellation", transport:"streamable-http",
          url:`http://10.0.2.2:${mcp.server.address().port}/streamable`,
          enabled:false, timeout_ms:15000, headers:{"x-test-auth":mcpSecret}
        }})).server;
        server = (await call(`/api/ai/mcp/servers/${server.id}/discover`, "POST", {})).server;
        await call(`/api/ai/mcp/servers/${server.id}`, "PUT", {server:{...server, enabled:true}});
        await cdp.command("Page.reload");
        await delay(1800);
      } else {
      await touch(context.size.name === "phone" ? "#mobileSettings" : "#navSettings");
      await touch('[data-explorer-section="settings-ai"]');
      await wait(visible("#terminalAiEnabled"));
      const name = prefix + "_" + stage;
      await field("#terminalAiProviderName", name);
      await touch("#terminalAiModelsBtn");
      await wait(`!!document.querySelector('#terminalAiModel option[value="android-fixture-model"]')`);
      await touch("#terminalAiSaveBtn");
      await wait(`fetch('/api/ai/settings').then(r=>r.json()).then(s=>s.providers.some(p=>p.name===${JSON.stringify(name)}))`);
      await touch("#terminalAiTestBtn");
      await wait(`document.querySelector('#terminalAiTestResult')?.textContent.includes(${JSON.stringify(provider.answer)})`);
      assert.equal((await call("/api/ai/settings")).api_key_configured, true);
      await layout("#settings-ai", context);
      await capture(stage + "-provider-test");

      await field("#terminalAiTimeout", "5");
      provider.state.stallModels = true;
      await touch("#terminalAiModelsBtn");
      await wait("document.querySelector('#terminalAiModelsBtn').disabled===false");
      await wait(`!![...document.querySelectorAll('[role="alert"]')]
        .find(e=>/timed out|请求超时/.test(e.textContent))`);
      assert.equal(provider.active.size, 0, "Model timeout retained a provider request");
      await layout("#settings-ai", context);
      await capture(stage + "-model-timeout");
      provider.state.stallModels = false;
      await field("#terminalAiTimeout", "15");
      await touch("#terminalAiModelsBtn");
      await wait("document.querySelector('#terminalAiModelsBtn').disabled===false");

      await field("#terminalAiSkillName", name);
      await field("#terminalAiSkillDescription", "Synthetic workflow");
      await field("#terminalAiSkillPrompt", "ANDROID_UI_SKILL");
      await touch("#terminalAiSkillAdd");
      await touch("#terminalAiSaveBtn");
      await wait("fetch('/api/ai/settings').then(r=>r.json()).then(s=>s.user_skills.some(k=>k.prompt==='ANDROID_UI_SKILL'))");
      await cdp.evaluate("document.querySelector('#terminalAiUserSkillsList').scrollIntoView({block:'center'});true");
      await capture(stage + "-skills");
      await wait(visible(".terminal-ai-mcp-platform-hint"));
      assert.equal(await cdp.evaluate("document.querySelectorAll('[data-mcp-preset]').length"), 0);
      await field("#terminalAiMcpName", name);
      await select("#terminalAiMcpTransport", "Streamable HTTP");
      await field("#terminalAiMcpUrl", `http://10.0.2.2:${mcp.server.address().port}/streamable`);
      await field("#terminalAiMcpHeaders", JSON.stringify({"x-test-auth":mcpSecret}));
      await capture(stage + "-mcp-editor");
      await touch('[data-mcp-action="save"]');
      await wait(`!![...document.querySelectorAll('[data-mcp-server-id]')].find(e=>e.textContent.includes(${JSON.stringify(name)}))`);
      server = (await call("/api/ai/settings")).mcp_servers.find(item => item.name === name);
      assert.ok(server); assert.equal(server.enabled, false);
      const row = `[data-mcp-server-id="${server.id}"]`;
      await touch(row + ' [data-mcp-action="discover"]');
      await wait(`fetch('/api/ai/settings').then(r=>r.json()).then(s=>s.mcp_servers.find(x=>x.id===${JSON.stringify(server.id)})?.tools.length===1)`);
      await touch(row + " [data-mcp-server-enabled]");
      await touch("#terminalAiSaveBtn");
      await wait(`fetch('/api/ai/settings').then(r=>r.json()).then(s=>s.mcp_servers.find(x=>x.id===${JSON.stringify(server.id)})?.enabled)`);
      await touch(row);
      await layout("#settings-ai", context); await capture(stage + "-mcp-discovered");
      console.log("PASS APK AI settings, model discovery, masked key, Skills and MCP editor " + stage);
      }

      if (context.size.name === "phone" && await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
      const group = '[data-action="connection-group-toggle"][data-group="Android%20checks"]';
      // A reload can still be restoring the selected activity. Switch through
      // another activity so opening Connections cannot toggle it closed.
      if (stopOnly && context.size.name === "tablet") {
        await touch("#navSettings");
        await touch("#navConnections");
      } else if (!(await cdp.evaluate(visible(group))))
        await touch(context.size.name === "phone" ? "#mobileConnections" : "#navConnections");
      await wait(visible(group));
      if (await cdp.evaluate(`document.querySelector(${JSON.stringify(group)}).getAttribute('aria-expanded')==='false'`))
        await touch(group);
      await touch(`[data-action="connection-open-terminal"][data-connection-id="${connectionId}"]`);
      await hideKeyboard();
      await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.includes('TERMA_ANDROID_SSH_READY'))");
      for (let attempt = 0; attempt < 12; attempt++) {
        const state = await cdp.evaluate(`(()=>{
          const e=document.querySelector('[data-action="terminal-ai-toggle"]');
          const r=e.getBoundingClientRect(),bounds=e.closest('.terminal-actions').getBoundingClientRect();
          return {visible:r.left>=bounds.left&&r.right<=bounds.right,
            direction:r.left<bounds.left?'left':'right'};
        })()`);
        if (state.visible) break;
        await touch(`.terminal-actions-scroll-${state.direction}:not(:disabled)`);
      }
      assert.ok(await cdp.evaluate("document.querySelector('.terminal-actions').clientWidth>=30"),
        "The toolbar must retain space for at least one action between its scroll arrows");
      await touch('[data-action="terminal-ai-toggle"]', {scroll:false});
      await wait(visible(".terminal-ai-panel"));
      // Opening the production panel focuses its prompt and shows the native IME.
      // Mode navigation must stay reachable while the reduced viewport is active.
      await delay(2400);
      await wait(`(()=>{
        const e=document.querySelector('.terminal-ai-panel [data-terminal-ai-mode="chat"]');
        const r=e.getBoundingClientRect();
        return r.top>=0&&r.bottom<=innerHeight;
      })()`);
      await capture(stage + "-keyboard");
      if (layoutCheck) {
        await assertComposerVisible(cdp, {keyboard:true});
        assertNativeToolbar(context.language);
        console.log("PASS APK prompt, Send and mode hit targets above the real IME; single native toolbar " + stage);
      }
      if (!stopOnly) {
      await touch('.terminal-ai-panel [data-terminal-ai-mode="chat"]');
      await hideKeyboard();
      await send("Synthetic Android chat");
      await wait(`document.querySelector('.terminal-ai-panel')?.textContent.includes(${JSON.stringify(provider.answer)})`);
      await idle(); await layout(".terminal-ai-panel", context);
      await cdp.evaluate(`(()=>{const answers=[...document.querySelectorAll('.terminal-ai-response-content')];
        answers.findLast(e=>e.textContent.includes(${JSON.stringify(provider.answer)}))?.scrollIntoView({block:'center'});return true;})()`);
      await capture(stage + "-chat");
      const cancelled = provider.state.cancelled;
      provider.state.slow = true;
      await send("Synthetic stopped response");
      await wait(visible(".terminal-ai-panel [data-terminal-ai-stop]"));
      await capture(stage + "-streaming");
      await touch(".terminal-ai-panel [data-terminal-ai-stop]");
      await idle();
      for (let count = 0; count < 30 && provider.active.size; count++) await delay(100);
      assert.equal(provider.active.size, 0); assert.ok(provider.state.cancelled > cancelled);
      provider.state.slow = false;
      await capture(stage + "-stopped");
      await touch('.terminal-ai-panel [data-terminal-ai-mode="agent"]');
      provider.state.answer = `<mcp_call server="${server.id}" tool="echo">{"text":"ANDROID_APPROVED_RESULT"}</mcp_call>`;
      const calls = mcp.calls.length;
      await send("Use the synthetic echo tool once");
      await wait(visible(".terminal-ai-mcp-approval"));
      assert.equal(mcp.calls.length, calls, "MCP ran before user approval");
      await capture(stage + "-tool-approval");
      provider.state.answer = null;
      await touch('.terminal-ai-mcp-approval [data-action="terminal-ai-approval-approve"]');
      const resultCard = `(()=>[...document.querySelectorAll('.terminal-ai-mcp-result-card')]
        .find(e=>e.querySelector('.terminal-ai-mcp-meta code')?.textContent===${JSON.stringify(server.id)}
          &&e.querySelector('.terminal-ai-mcp-output pre')?.textContent.includes('ANDROID_APPROVED_RESULT')))()`;
      await wait(`!!${resultCard}`);
      await idle();
      assert.equal(mcp.calls.length, calls + 1);
      assert.equal(mcp.calls.at(-1).arguments.text, "ANDROID_APPROVED_RESULT");
      await cdp.evaluate(`(()=>{const e=${resultCard};e.dataset.androidCheckResult='true';return true;})()`);
      await touch('.terminal-ai-mcp-result-card[data-android-check-result="true"] > summary');
      await touch('.terminal-ai-mcp-result-card[data-android-check-result="true"] .terminal-ai-mcp-output > summary');
      await cdp.evaluate(`(${resultCard}).scrollIntoView({block:'start'});true`);
      await capture(stage + "-tool-result");
      mcp.state.toolError = true;
      provider.state.answer = `<mcp_call server="${server.id}" tool="echo">{"text":"ANDROID_TOOL_FAILURE"}</mcp_call>`;
      const failedCalls = mcp.calls.length;
      await send("Check the synthetic tool failure once");
      await wait(visible(".terminal-ai-mcp-approval"));
      assert.equal(mcp.calls.length, failedCalls);
      provider.state.answer = null;
      await touch('.terminal-ai-mcp-approval [data-action="terminal-ai-approval-approve"]');
      const failedCard = `(()=>[...document.querySelectorAll('.terminal-ai-mcp-result-card')].find(e=>
        e.querySelector('.terminal-ai-mcp-output pre')?.textContent.includes('fixture tool failure')&&
        e.querySelector('summary small')?.textContent===${JSON.stringify(context.language==="zh-CN"?"失败":"Failed")}))()`;
      await wait(`!!${failedCard}`);
      await idle();
      assert.equal(mcp.calls.length, failedCalls + 1);
      mcp.state.toolError = false;
      await cdp.evaluate(`(()=>{const e=${failedCard};e.dataset.androidCheckFailure='true';return true;})()`);
      await touch('.terminal-ai-mcp-result-card[data-android-check-failure="true"] > summary');
      await cdp.evaluate(`(${failedCard}).scrollIntoView({block:'start'});true`);
      await capture(stage + "-tool-failure");
      } else {
        await hideKeyboard();
        await touch('.terminal-ai-panel [data-action="terminal-ai-new-session"]');
        if (modelStopOnly) {
          await checkChatStop(context);
          await touch('.terminal-ai-panel [data-action="terminal-ai-new-session"]');
        }
        await touch('.terminal-ai-panel [data-terminal-ai-mode="agent"]');
      }
      await checkToolStop(server, context);
      await layout(".terminal-ai-panel", context);
      await touch('.terminal-ai-panel [data-action="terminal-ai-close"]');
      if (layoutCheck) {
        await exerciseNativeToolbar(cdp, {captureNative, wait, touch, hideKeyboard}, context);
        console.log("PASS APK native Settings/Workspace/Terminal/X11 navigation, actual Shell and explicit display stop " + stage);
      }
      if (!stopOnly) console.log("PASS APK chat, Stop propagation, approved MCP results and truthful tool failure " + stage);
    });
    return cdp;
  } catch (error) {
    try { await capture("failure"); } catch (captureError) { console.error(captureError.message); }
    throw new Error(`${stage}: ${error.message}`, {cause:error});
  } finally {
    provider.state.slow = false; provider.state.answer = null; mcp.state.toolError = false; mcp.state.stallMethod = "";
    ssh.close();
    if (connectionId) {
      await call("/api/connections/" + connectionId, "DELETE");
      // Closing a terminal flushes its last output asynchronously; historical
      // labels normalize underscores to spaces after the connection is gone.
      await delay(500);
      for (let attempt = 0; attempt < 5; attempt++) {
        const listing = await call("/api/logs");
        const logs = listing.connections.filter(row => row.id === connectionId ||
          row.name === prefix || row.name === prefix.replaceAll("_", " "))
          .flatMap(row => row.logs.map(log => log.path));
        if (!logs.length) break;
        assert.deepEqual((await call("/api/logs/delete", "POST", {paths:logs})).errors, []);
        await delay(100);
      }
      const remaining = await call("/api/logs");
      assert.ok(!remaining.connections.some(row => row.name === prefix || row.name === prefix.replaceAll("_", " ")),
        "Owned terminal logs survived cleanup");
    }
    for (const id of trustIds) await call("/api/ssh/trusted-hosts", "DELETE", {id});
    device("shell", "rm", "-f", "/sdcard/terma-native-ui.xml");
  }
}

module.exports = {checkAiUi};
