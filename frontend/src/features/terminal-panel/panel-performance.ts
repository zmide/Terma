import {paintPanelPerformance, releasePanelPerformance, type PanelPerformanceState} from './PanelPerformanceView';
import type {createPerformanceSampler} from './performance-sampler';
import type {PanelTarget} from './PanelView';
import {DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS} from '../../../../src/shared/host-performance-config';

export interface PanelPerformancePreferences {
  interval(): number;
  saveInterval(milliseconds: number): Promise<number>;
  retention(): number;
  saveRetention(hours: number): Promise<number>;
}

export function createPanelPerformance(key: string, sampler: ReturnType<typeof createPerformanceSampler>, text: (key: string) => string,
  preferences?: PanelPerformancePreferences) {
  let host: HTMLElement | null = null, target: PanelTarget | null = null;
  const state: PanelPerformanceState = {connected:false, savedTarget:false, sort:'cpu',
    sample:{error:false, loading:false, history:[]}, intervalMs:preferences?.interval(), intervalSaving:false, intervalError:false,
    retentionHours:preferences?.retention() ?? DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS, retentionSaving:false, retentionError:false};
  function paint() {
    if (host) paintPanelPerformance(host, state, text,
      column => {state.sort = column; paint();}, milliseconds => {void changeInterval(milliseconds);},
      hours => {void changeRetention(hours);});
  }
  async function changeRetention(hours: number) {
    if (!preferences || state.retentionSaving || hours === state.retentionHours) return;
    state.retentionSaving = true; state.retentionError = false; paint();
    try { state.retentionHours = await preferences.saveRetention(hours); }
    catch { state.retentionError = true; }
    finally { state.retentionSaving = false; paint(); }
  }
  async function changeInterval(milliseconds: number) {
    if (!preferences || state.intervalSaving || milliseconds === state.intervalMs) return;
    state.intervalSaving = true; state.intervalError = false; paint();
    try { state.intervalMs = await preferences.saveInterval(milliseconds); }
    catch { state.intervalError = true; }
    finally { state.intervalSaving = false; paint(); }
  }
  function sync(element: HTMLElement | null, next: PanelTarget | null, shown: boolean) {
    if (host && host !== element) releasePanelPerformance(host);
    if (target?.connectionId !== next?.connectionId) {sampler.release(key); state.sample = {error:false, loading:false, history:[]};}
    host = element; target = next; state.connected = Boolean(next?.connected);
    state.savedTarget = Boolean(next && next.connectionId > 0);
    if (preferences && !state.intervalSaving) state.intervalMs = preferences.interval();
    if (preferences && !state.retentionSaving) state.retentionHours = preferences.retention();
    if (next && next.connectionId > 0) state.sample = sampler.watch(key, next.connectionId,
      shown && state.connected, paint);
    else sampler.release(key);
    paint();
  }
  return {sync, state, unmount() {sync(null, target, false);},
    refreshPreferences() {if (!preferences) return; if (!state.intervalSaving) state.intervalMs = preferences.interval(); if (!state.retentionSaving) state.retentionHours = preferences.retention(); paint();},
    dispose() {sampler.release(key); if (host) releasePanelPerformance(host); host = null;}};
}
