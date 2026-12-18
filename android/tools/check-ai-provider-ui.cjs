"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {delay} = require("./check-runtime.cjs");
const {createWebUiDriver, runWebUiMatrix} = require("./web-ui-driver.cjs");

async function checkAiProviderUi(cdp, {provider, setClient}) {
  const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, "ai-provider-ui");
  const {touch, visible, wait, capture, hideKeyboard} = createWebUiDriver(() => cdp, directory);
  async function open(context) {
    if (context.size.name === "phone") {
      if (await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
      await touch("#mobileSettings");
    } else {
      await touch("#navConnections");
      await touch("#navSettings");
    }
    await touch('[data-explorer-section="settings-ai"]');
    await wait(visible("#terminalAiEnabled"));
  }
  async function manager(context) {
    if (context.size.name === "phone") {
      if (await cdp.evaluate(visible("#mobileBack"))) await touch("#mobileBack");
      await touch("#mobileRunning");
      await touch("#explorerTools .running-tools .primary");
    } else await touch("#navRunning");
    await wait(visible("#view-forward-manager"));
  }
  try {
    return await runWebUiMatrix(cdp, async (client, context) => {
      cdp = client; setClient(client);
      await hideKeyboard();
      for (const kind of ["models", "test"]) {
        if (kind === "test") {
          await manager(context);
        }
        await open(context);
        provider.state.stallModels = kind === "models";
        provider.state.stallChat = kind === "test";
        const before = provider.requests.length, cancelled = provider.state.cancelled;
        await touch(kind === "models" ? "#terminalAiModelsBtn" : "#terminalAiTestBtn");
        for (let attempt = 0; attempt < 80 && !provider.active.size; attempt++) await delay(50);
        assert.equal(provider.active.size, 1, "The settings request did not reach its provider");
        await capture(context.stage + "-" + kind + "-waiting");
        await touch('[data-action="workspace-tab-close"][data-tab-key="settings"]');
        await wait("![...document.querySelectorAll('[data-action=\"workspace-tab-close\"][data-tab-key=\"settings\"]')].some(e=>e.checkVisibility())");
        await capture(context.stage + "-" + kind + "-closed");
        for (let attempt = 0; attempt < 60 && provider.active.size; attempt++) await delay(50);
        assert.equal(provider.active.size, 0, "Closing AI settings retained its " + kind + " provider request");
        assert.ok(provider.state.cancelled > cancelled);
        assert.equal(provider.requests.length, before + 1, "A closed settings request retried");
        await wait("![...document.querySelectorAll('#view-settings')].some(e=>e.checkVisibility())");
        assert.equal(await cdp.evaluate("document.querySelector('#terminalAiEnabled')?.checkVisibility()||false"),
          false, "Closing the settings tab retained its provider form");
        await wait(visible(kind === "models" ? "#view-welcome" : "#view-forward-manager"));
        provider.state.stallModels = provider.state.stallChat = false;
      }
      await open(context);
      assert.equal(await cdp.evaluate(`document.querySelector('#terminalAiModelsBtn').disabled||
        document.querySelector('#terminalAiTestBtn').disabled`), false);
      await capture(context.stage + "-reopened");
      await manager(context);
      await touch('[data-action="workspace-tab-close"][data-tab-key="settings"]');
      await wait(visible("#view-forward-manager"));
      assert.equal(await cdp.evaluate("document.querySelector('#view-settings')?.checkVisibility()||false"), false);
      await capture(context.stage + "-inactive-closed");
      await touch('[data-action="workspace-tab-close"][data-tab-key="forward-manager"]');
      await wait(visible("#view-welcome"));
      console.log("PASS APK closing provider settings releases model discovery and preview streams, without retry or stuck controls " + context.stage);
    });
  } finally {
    provider.state.stallModels = provider.state.stallChat = false;
  }
}

module.exports = {checkAiProviderUi};
