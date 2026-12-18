import type {HostPerformanceSnapshot, PerformanceHistoryPoint} from '../../../../src/services/host-performance-types';
import {HOST_PERFORMANCE_HISTORY_MAX_POINTS, HOST_PERFORMANCE_HISTORY_RETENTION_MS, hostPerformanceRefreshIntervalMs} from '../../../../src/shared/host-performance-config';
import {downsamplePerformanceHistory} from './performance-chart';
export type {HostPerformanceSnapshot, PerformanceHistoryPoint} from '../../../../src/services/host-performance-types';
export interface PerformanceSampleState {snapshot?: HostPerformanceSnapshot; error: boolean; loading: boolean; history: PerformanceHistoryPoint[]}
interface SamplerPort {
  request(id: number, signal: AbortSignal): Promise<HostPerformanceSnapshot>;
  now?(): number;
  /** The current persisted global refresh interval. Read whenever a timer is scheduled. */
  interval?(): number;
  /** The current persisted global trend window, in milliseconds. */
  retention?(): number;
}

function percent(used: number, total: number) {
  return Number.isFinite(used) && Number.isFinite(total) && total > 0 ? Math.max(0, Math.min(100, used / total * 100)) : null;
}

export function performanceHistoryPoint(snapshot: HostPerformanceSnapshot): PerformanceHistoryPoint {
  return {
    t: snapshot.sampledAt,
    cpu: snapshot.cpuPercent ?? null,
    memory: percent(snapshot.memory?.usedBytes, snapshot.memory?.totalBytes),
    load: snapshot.load?.[0] ?? null,
    rx: snapshot.network?.rxBytesPerSec ?? null, tx: snapshot.network?.txBytesPerSec ?? null,
    diskRead: snapshot.disks?.readBytesPerSec ?? null, diskWrite: snapshot.disks?.writeBytesPerSec ?? null
  };
}

/** Keep the chosen time window and a hard point cap. Runs after every accepted sample. */
export function appendPerformanceHistory(history: PerformanceHistoryPoint[], point: PerformanceHistoryPoint, retentionMs = HOST_PERFORMANCE_HISTORY_RETENTION_MS) {
  const previous = history.at(-1);
  if (previous && point.t <= previous.t) return;
  history.push(point);
  const window = Number.isFinite(retentionMs) && retentionMs > 0 ? retentionMs : HOST_PERFORMANCE_HISTORY_RETENTION_MS;
  const cutoff = point.t - window;
  while (history.length && history[0].t < cutoff) history.shift();
  // A longer window keeps its full time span without letting memory grow without bound.
  // Older samples are averaged into coarser buckets; at the default 2 hours and 1 second
  // no compaction happens until the window is already full.
  while (history.length > HOST_PERFORMANCE_HISTORY_MAX_POINTS) {
    const compacted = downsamplePerformanceHistory(history, Math.floor(HOST_PERFORMANCE_HISTORY_MAX_POINTS / 2));
    history.splice(0, history.length, ...compacted);
  }
}

/** Apply a changed retention window to retained history and to future samples. */
export function trimPerformanceHistory(history: PerformanceHistoryPoint[], retentionMs: number, now = history.at(-1)?.t ?? 0) {
  const window = Number.isFinite(retentionMs) && retentionMs > 0 ? retentionMs : HOST_PERFORMANCE_HISTORY_RETENTION_MS;
  const cutoff = now - window;
  let remove = 0;
  while (remove < history.length && history[remove].t < cutoff) remove++;
  if (remove) history.splice(0, remove);
}

export function createPerformanceSampler(port: SamplerPort) {
  type Sample = PerformanceSampleState & {controller?: AbortController; timer?: ReturnType<typeof setTimeout>; last: number};
  const records = new Map<number, Sample>();
  const watchers = new Map<string, {id: number; active: boolean; changed: () => void}>();
  const now = port.now || Date.now;
  const interval = () => hostPerformanceRefreshIntervalMs(port.interval?.());
  const retention = () => port.retention?.() ?? HOST_PERFORMANCE_HISTORY_RETENTION_MS;
  const active = (id: number) => [...watchers.values()].some(w => w.id === id && w.active);
  const publish = (id: number) => {for (const w of watchers.values()) if (w.id === id) w.changed();};
  function update(id: number) {
    const sample = records.get(id); if (!sample) return;
    if (!active(id)) {
      clearTimeout(sample.timer); sample.timer = undefined; sample.controller?.abort(); return;
    }
    if (sample.controller || sample.timer || sample.snapshot?.supported === false) return;
    const wait = Math.max(0, interval() - (now() - sample.last));
    sample.timer = setTimeout(() => {sample.timer = undefined; void collect(id, sample);}, wait);
  }
  async function collect(id: number, sample: Sample) {
    if (!active(id) || records.get(id) !== sample) return;
    const controller = new AbortController();
    sample.controller = controller; sample.loading = true; publish(id);
    try {
      const snapshot = await port.request(id, controller.signal);
      if (sample.controller !== controller || controller.signal.aborted) return;
      // A new host (or a fresh CPU baseline) must not inherit another host's trends.
      if (!snapshot.supported || (sample.snapshot?.supported && sample.snapshot.cpuPercent !== null && snapshot.cpuPercent === null)) sample.history.length = 0;
      if (snapshot.supported) appendPerformanceHistory(sample.history, performanceHistoryPoint(snapshot), retention());
      sample.snapshot = snapshot; sample.error = false;
    } catch {
      if (!controller.signal.aborted) sample.error = true;
    } finally {
      if (sample.controller === controller) {
        sample.controller = undefined; sample.loading = false; sample.last = now(); publish(id); update(id);
      }
    }
  }
  return {
    watch(key: string, id: number, enabled: boolean, changed: () => void) {
      const previous = watchers.get(key);
      watchers.set(key, {id, active: enabled, changed});
      if (!records.has(id)) records.set(id, {last: 0, loading: false, error: false, history: []});
      if (previous && previous.id !== id) update(previous.id);
      update(id); return records.get(id)! as PerformanceSampleState;
    },
    release(key: string) {
      const previous = watchers.get(key); watchers.delete(key);
      if (!previous) return;
      update(previous.id);
      if (![...watchers.values()].some(w => w.id === previous.id)) {
        const record = records.get(previous.id); record?.controller?.abort();
        clearTimeout(record?.timer); records.delete(previous.id);
      }
    },
    /** Apply a changed global interval to every visible or retained watcher. */
    reschedule() {
      for (const [id, sample] of records) {
        if (sample.timer !== undefined) {clearTimeout(sample.timer); sample.timer = undefined;}
        update(id);
      }
    },
    /** Trim existing trends when the global retention window changes. */
    trimHistory() {
      for (const [id, sample] of records) {
        trimPerformanceHistory(sample.history, retention());
        publish(id);
      }
    },
    dispose() {
      watchers.clear();
      for (const record of records.values()) {clearTimeout(record.timer); record.controller?.abort();}
      records.clear();
    }
  };
}
