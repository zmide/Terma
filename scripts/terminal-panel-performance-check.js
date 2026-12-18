"use strict";
const assert = require("node:assert/strict");
const {loadFrontendService} = require("./frontend-service-test-helper");
const config = require("../dist/shared/host-performance-config.js");
let clock = 10000, timers = new Map(), sequence = 0, configured = 1000, retentionWindow = config.HOST_PERFORMANCE_HISTORY_RETENTION_MS;
const {createPerformanceSampler, appendPerformanceHistory, trimPerformanceHistory, performanceHistoryPoint} = loadFrontendService("frontend/src/features/terminal-panel/performance-sampler.ts", {
  setTimeout:(callback, delay) => {const id = ++sequence; timers.set(id, {callback, due:clock + delay}); return id;},
  clearTimeout:id => timers.delete(id)
});
const {smoothPath, downsamplePerformanceHistory, chartCeiling, formatBytes, formatByteRate} =
  loadFrontendService("frontend/src/features/terminal-panel/performance-chart.ts");
async function advance(amount = 0) {
  clock += amount;
  for (const [id, timer] of [...timers]) if (timer.due <= clock) {timers.delete(id); timer.callback();}
  await new Promise(resolve => setImmediate(resolve));
}
const snapshot = (t, extra = {}) => ({supported:true, sampledAt:t, cpuPercent:25, memory:{totalBytes:100, usedBytes:40}, load:[0.1,0.2,0.3], processes:[],
  network:{rxBytesPerSec:100, txBytesPerSec:50, rxBytes:1000, txBytes:500, interfaces:[]},
  disks:{readBytesPerSec:20, writeBytesPerSec:10, readBytes:100, writeBytes:100, devices:[]}, filesystems:[], uptimeSeconds:90, ...extra});
(async () => {
  let calls = [], resolvers = [];
  const sampler = createPerformanceSampler({now:() => clock, interval:() => configured, retention:() => retentionWindow, request:(id, signal) => {
    calls.push({id, signal}); return new Promise(resolve => {resolvers.push(resolve);});
  }});
  const done = value => {const resolve = resolvers.shift(); assert.ok(resolve, "a request is pending"); resolve(value);};
  const state = sampler.watch("one", 1, false, () => {});
  await advance(); assert.equal(calls.length, 0, "restoring tabs cannot start sampling");
  sampler.watch("one", 1, true, () => {}); sampler.watch("two", 1, true, () => {});
  await advance(); assert.equal(calls.length, 1, "visible panes share a sample");
  assert.equal(state.history.length, 0); assert.equal(config.DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS, 1000);
  sampler.watch("one", 1, false, () => {}); assert.equal(calls[0].signal.aborted, false);
  sampler.watch("two", 1, false, () => {}); assert.equal(calls[0].signal.aborted, true);
  done(snapshot(clock)); await advance(); assert.equal(state.history.length, 0, "an aborted request cannot add a trend point");
  sampler.watch("one", 1, true, () => {}); sampler.watch("two", 1, true, () => {});
  await advance(999); assert.equal(calls.length, 1, "a completed failure still observes the retry interval");
  await advance(1); assert.equal(calls.length, 2);
  done(snapshot(clock)); await advance(); assert.equal(state.history.length, 1, "successful sample adds a compact trend point");
  assert.equal(state.history[0].cpu, 25); assert.equal(state.history[0].memory, 40); assert.equal(state.history[0].rx, 100);
  await advance(998); assert.equal(calls.length, 2, "one-second default does not fire early");
  await advance(1); assert.equal(calls.length, 2);
  await advance(1); assert.equal(calls.length, 3, "default refresh is one second from completion");
  done(snapshot(clock, {cpuPercent:50})); await advance();
  assert.deepEqual(Array.from(state.history, point => point.cpu), [25, 50]);
  await advance(1000); const duplicateAt = state.history.at(-1).t; done(snapshot(duplicateAt, {cpuPercent:70})); await advance();
  assert.equal(state.history.length, 2, "cached backend snapshots do not duplicate trend points");
  configured = 5000; sampler.reschedule();
  await advance(4999); assert.equal(calls.length, 4, "longer global interval reschedules a pending timer");
  await advance(1); assert.equal(calls.length, 5); done(snapshot(clock)); await advance();
  configured = 2000; sampler.reschedule(); await advance(1999); assert.equal(calls.length, 5);
  await advance(1); assert.equal(calls.length, 6, "a shorter interval takes effect without a page reload");
  done(snapshot(clock, {network:null, disks:null})); await advance();
  assert.equal(state.history.at(-1).rx, null); assert.equal(state.history.at(-1).diskRead, null, "unsupported optional metrics remain null rather than zero");
  configured = 1000; sampler.reschedule(); await advance(1000); assert.equal(calls.length, 7);
  done(snapshot(clock, {supported:false, cpuPercent:null, memory:{totalBytes:0, usedBytes:0}, load:[], network:null, disks:null})); await advance(10000);
  assert.equal(calls.length, 7, "unsupported systems stop polling"); assert.equal(state.history.length, 0, "unsupported snapshots discard prior trend data");
  sampler.watch("one", 2, true, () => {}); sampler.watch("two", 2, true, () => {}); await advance(); assert.equal(calls.at(-1).id, 2);
  done(snapshot(clock)); await advance(); assert.equal(state.history.length, 0);
  sampler.release("one"); assert.equal(calls.at(-1).signal.aborted, false, "another pane still sees the shared sample");
  sampler.release("two"); assert.equal(timers.size, 0, "releasing the last pane clears its timer");
  const reopened = sampler.watch("one", 2, true, () => {}); await advance(); done(snapshot(clock)); await advance();
  assert.equal(reopened.history.length, 1, "closing a tab releases its sampler history; reopening starts a new record");
  await advance(1000); const inFlight = calls.at(-1).signal; sampler.dispose(); assert.equal(inFlight.aborted, true, "disposing aborts in-flight sampling");
  done(snapshot(clock)); await advance(10000);
  assert.equal(timers.size, 0);

  retentionWindow = 60 * 60 * 1000;
  const retentionRequests = [];
  const retentionSampler = createPerformanceSampler({now:() => clock, interval:() => 1000, retention: () => retentionWindow,
    request: (id, signal) => new Promise(resolve => retentionRequests.push(resolve))});
  const retained = retentionSampler.watch("retention", 9, true, () => {});
  for (const [minutes, cpu] of [[180, 10], [120, 20], [30, 30]])
    appendPerformanceHistory(retained.history, {t:clock - minutes * 60000, cpu, memory:null, load:null, rx:null, tx:null, diskRead:null, diskWrite:null}, 4 * 60 * 60 * 1000);
  await advance(); assert.equal(retentionRequests.length, 1);
  retentionRequests.shift()(snapshot(clock, {cpuPercent:60})); await advance();
  assert.deepEqual(Array.from(retained.history, point => point.cpu), [30, 60], "new samples prune against the selected window rather than a fixed two hours");
  retentionSampler.dispose();
  assert.equal(timers.size, 0);

  retentionWindow = 4 * 60 * 60 * 1000;
  let trimmedNotifications = 0;
  const trimSampler = createPerformanceSampler({now:() => clock, interval:() => 1000, retention:() => retentionWindow,
    request: () => new Promise(() => {})});
  const trimmed = trimSampler.watch("trim", 10, false, () => {trimmedNotifications++;});
  for (const [hours, cpu] of [[3, 10], [2, 20], [1, 30], [0, 40]])
    appendPerformanceHistory(trimmed.history, {t:clock - hours * 3600000, cpu, memory:null, load:null, rx:null, tx:null, diskRead:null, diskWrite:null}, retentionWindow);
  retentionWindow = 60 * 60 * 1000;
  trimSampler.trimHistory();
  assert.deepEqual(Array.from(trimmed.history, point => point.cpu), [30, 40], "changing the global window immediately trims older retained samples");
  assert.ok(trimmedNotifications > 0, "trimming refreshes every watching panel");
  trimSampler.dispose();

  const history = [];
  for (let index = 0; index < config.HOST_PERFORMANCE_HISTORY_MAX_POINTS; index++)
    appendPerformanceHistory(history, {t:index * 1000, cpu:index % 100, memory:null, load:null, rx:index, tx:null, diskRead:null, diskWrite:null});
  assert.equal(history.length, 7200, "hard point cap bounds a long-running visible panel");
  assert.equal(history[0].t, 0); assert.equal(history.at(-1).t, 7199000);
  appendPerformanceHistory(history, {t:7200000, cpu:1, memory:null, load:null, rx:1, tx:null, diskRead:null, diskWrite:null});
  assert.equal(history.length, 3600, "hitting the cap averages older buckets instead of growing memory");
  assert.ok(history[0].t < 3000 && history.at(-1).t === 7200000, "compaction preserves the old end of the window and the newest sample");
  assert.ok(history.every(point => Number.isFinite(point.rx)), "compacted buckets keep their averaged values");
  appendPerformanceHistory(history, {...history.at(-1)}); assert.equal(history.length, 3600, "duplicate timestamps are ignored");
  const later = history.at(-1).t + config.HOST_PERFORMANCE_HISTORY_RETENTION_MS + 1;
  appendPerformanceHistory(history, {t:later, cpu:1, memory:1, load:1, rx:1, tx:1, diskRead:1, diskWrite:1});
  assert.equal(history.length, 1, "every accepted sample prunes points older than the default two-hour window");
  const longHistory = [], fourHours = 4 * 60 * 60 * 1000;
  for (let index = 0; index < 9000; index++)
    appendPerformanceHistory(longHistory, {t:index * 1000, cpu:index % 100, memory:null, load:null, rx:index, tx:null, diskRead:null, diskWrite:null}, fourHours);
  assert.ok(longHistory.length <= 7200 && longHistory[0].t < 3000 && longHistory.at(-1).t === 8999000, "a longer setting keeps the full time span while staying under the point cap");
  const trimPoints = [0, 1, 2, 3].map(hour => ({t:hour * 3600000, cpu:hour, memory:null, load:null, rx:null, tx:null, diskRead:null, diskWrite:null}));
  trimPerformanceHistory(trimPoints, 3600000, 3 * 3600000);
  assert.deepEqual(Array.from(trimPoints, point => point.t), [7200000, 10800000], "trimming keeps the inclusive boundary and newest point");
  assert.deepEqual({...performanceHistoryPoint(snapshot(77))}, {t:77, cpu:25, memory:40, load:0.1, rx:100, tx:50, diskRead:20, diskWrite:10});
  assert.deepEqual({...performanceHistoryPoint(snapshot(78, {network:null, disks:null, cpuPercent:null}))}, {t:78, cpu:null, memory:40, load:0.1, rx:null, tx:null, diskRead:null, diskWrite:null});
  assert.equal(config.HOST_PERFORMANCE_HISTORY_RETENTION_MS, 2 * 60 * 60 * 1000);
  assert.equal(config.DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS, 2);
  assert.deepEqual(Array.from(config.HOST_PERFORMANCE_HISTORY_RETENTION_OPTIONS), [1, 2, 4, 8, 12, 24]);

  const many = Array.from({length:900}, (_, index) => ({t:index * 1000, cpu:index % 100, memory:50, load:1, rx:index * 10, tx:null, diskRead:null, diskWrite:null}));
  const reduced = downsamplePerformanceHistory(many, 100);
  assert.equal(reduced.length, 100); assert.equal(reduced.at(-1).t, many.at(-1).t); assert.ok(reduced.every(point => Number.isFinite(point.rx)));
  const curved = smoothPath([{x:0, y:10}, {x:10, y:20}, {x:20, y:5}, {x:30, y:15}]);
  assert.match(curved, /^M 0 10 Q 10 20 15 12.5 Q 20 5 25 10 L 30 15$/);
  assert.equal(smoothPath([]), ''); assert.equal(smoothPath([{x:2, y:3}]), 'M 2 3 L 2 3');
  assert.equal(chartCeiling(0), 1); assert.equal(chartCeiling(87), 100); assert.equal(chartCeiling(1234), 2000);
  assert.equal(formatBytes(1024), '1.0 KB'); assert.equal(formatByteRate(0), '0 B/s'); assert.equal(formatByteRate(null), '—');
  console.log("Panel performance refresh, configurable bounded history, smooth charts and disposal checks passed.");
})().catch(error => {console.error(error); process.exitCode = 1;});
