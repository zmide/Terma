"use strict";

const assert = require("node:assert/strict");
const {delay} = require("./check-runtime.cjs");
const {createWebUiDriver} = require("./web-ui-driver.cjs");

// Uses the real-server connection owned by check-sftp. No second credential,
// trust or cleanup implementation is needed for the performance checks.
async function checkHostPerformance(api, connectionId, reference) {
  const route = `/api/connections/${connectionId}/host-performance`;
  const first = await api(route);
  assert.equal(first.status, 200);
  assert.equal(first.data.supported, true);
  const snapshot = first.data;
  assert.ok(snapshot.memory.totalBytes > 0);
  assert.ok(snapshot.memory.usedBytes >= 0 && snapshot.memory.usedBytes <= snapshot.memory.totalBytes);
  assert.equal(snapshot.load.length, 3);
  assert.ok(snapshot.load.every(value => Number.isFinite(value) && value >= 0));
  assert.ok(snapshot.processes.length > 0 && snapshot.processes.length <= 120);
  for (const process of snapshot.processes) {
    assert.deepEqual(Object.keys(process).sort(), ["cpu", "memoryBytes", "name", "pid"]);
    assert.ok(Number.isSafeInteger(process.pid) && process.pid > 0);
    assert.ok(process.name.length > 0 && process.name.length <= 120);
  }
  const cached = await api(route);
  assert.deepEqual(cached, first, "Immediate sampling should share the cached result");
  const independentlyRead = await reference();
  assert.equal(snapshot.memory.totalBytes, independentlyRead.memory.totalBytes);
  await delay(2200);
  const next = await api(route);
  assert.equal(next.status, 200);
  assert.ok(next.data.sampledAt > snapshot.sampledAt);
  assert.ok(Number.isFinite(next.data.cpuPercent) && next.data.cpuPercent >= 0 && next.data.cpuPercent <= 100);
  for (const id of ["999999999", "9007199254740992", "0", "-1"]) {
    assert.ok((await api(`/api/connections/${id}/host-performance`)).status >= 400);
  }
  console.log("PASS APK real host CPU/memory/load/process sampling, independent memory total, cache and invalid connection rejection");
}

async function checkHostPerformanceUi(cdp, {stage, language, theme, touch, wait, visible, connectionId}) {
  const {capture, hideKeyboard} = createWebUiDriver(() => cdp, "F:/TermaAndroid/performance-device-check");
  const route = `/api/connections/${connectionId}/host-performance`;
  const count = () => cdp.evaluate(`performance.getEntriesByType('resource')
    .filter(e=>new URL(e.name).pathname===${JSON.stringify(route)}).length`);
  const sample = async context => {
    await wait(visible(".panel-performance"));
    await wait("document.querySelectorAll('[data-panel-process]').length>0&&document.querySelectorAll('[data-panel-gauge]').length===3&&document.querySelectorAll('[data-panel-chart-frame]').length===4");
    const before = await count();
    await wait(`performance.getEntriesByType('resource').filter(e=>new URL(e.name).pathname===${JSON.stringify(route)}).length>${before}`);
    const state = await cdp.evaluate(`(()=>{
      const panel=document.querySelector('.panel-performance'),r=panel.getBoundingClientRect();
      return {overflow:document.documentElement.scrollWidth>innerWidth+1,
        visible:r.width>0&&r.height>40&&r.bottom<=innerHeight+1,
        language:document.documentElement.lang,theme:document.documentElement.dataset.theme,
        text:panel.querySelector('.panel-performance-toolbar').textContent+
          panel.querySelector('.panel-performance-metrics').textContent+
          panel.querySelector('thead').textContent,
        metrics:[...panel.querySelectorAll('.panel-performance-metrics dd')].map(e=>e.textContent),
        metricsHeight:panel.querySelector('.panel-performance-metrics').getBoundingClientRect().height,
        gauges:panel.querySelectorAll('[data-panel-gauge]').length,
        charts:panel.querySelectorAll('[data-panel-chart-frame]').length,
        interval:panel.querySelector('[data-panel-performance-interval]')?.value,
        panelWidth:r.width,
        processCount:panel.querySelectorAll('[data-panel-process]').length};
    })()`);
    assert.equal(state.overflow, false); assert.equal(state.visible, true);
    assert.equal(state.language, language); assert.equal(state.theme, theme);
    if (language === "en-US") assert.doesNotMatch(state.text, /[\u4e00-\u9fff]/);
    assert.equal(state.metrics.length, 3);
    assert.ok(state.metrics.every(value => value.trim() && value.trim() !== "—"));
    assert.equal(state.gauges, 3);
    assert.equal(state.charts, 4);
    assert.equal(state.interval, "1000");
    assert.ok(state.processCount > 0);
    assert.ok(state.panelWidth > 450 || state.metricsHeight <= 80,
      "Narrow performance summary must leave room for the process list");
    await capture(stage + "-" + context);
    for (const column of ["memoryBytes", "cpu"]) {
      await touch(`[data-panel-process-sort="${column}"]`);
      const values = await cdp.evaluate(`[...document.querySelectorAll('[data-panel-process]')]
        .map(e=>parseFloat(e.children[${column === "cpu" ? 2 : 3}].textContent))`);
      assert.ok(values.every((value, index) => index === 0 || value <= values[index - 1]),
        "Touched process sort must reorder the visible rows");
    }
  };
  const show = async () => {
    if (!await cdp.evaluate(visible('[data-panel-action="hide"]'))) {
      const toggle = await cdp.evaluate(visible('[data-terminal-panel-toggle]'))
        ? '[data-terminal-panel-toggle]' : '#terminalPanelToggleButton';
      await touch(toggle);
    }
    const tab = language === "en-US" ? "Host performance" : "主机性能";
    await touch(`[data-panel-tab][title="${tab}"]`);
  };
  await show();
  await sample("sftp-context");
  await touch('[data-panel-action="hide"]');
  await delay(700);
  const stopped = await count();
  await delay(2600);
  assert.equal(await count(), stopped, "Hidden performance panel must stop issuing requests");
  if (!await cdp.evaluate(visible(".sftp-action-terminal")) &&
      await cdp.evaluate(visible("#sftpMobileToolbarToggle")))
    await touch("#sftpMobileToolbarToggle");
  await touch(".sftp-action-terminal");
  await wait("[...document.querySelectorAll('#terminalMount .xterm-rows')].some(e=>e.checkVisibility()&&e.textContent.length>0)");
  await show();
  await sample("terminal-context");
  // Authentication is checked in the installed APK without its WebView cookie.
  assert.equal(await cdp.evaluate(`fetch(${JSON.stringify(route)},{credentials:'omit'})
    .then(r=>r.status)`), 401);
  await touch('[data-panel-action="hide"]');
  await hideKeyboard();
  const close = await cdp.evaluate(visible('.mobile-workspace-tab.active .mobile-workspace-tab-close'))
    ? '.mobile-workspace-tab.active .mobile-workspace-tab-close' : '.tab.active .tab-close';
  await touch(close);
  await touch('#workspaceCloseTabsConfirm');
  await wait("!document.querySelector('#workspaceCloseTabsConfirm')");
  console.log("PASS APK touched live performance, CPU/memory sort, hidden sampling stop and authentication " + stage);
}

module.exports = {checkHostPerformance, checkHostPerformanceUi};
