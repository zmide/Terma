import {h, render} from 'vue';
import type {PerformanceSampleState} from './performance-sampler';
import {formatBytes} from './performance-chart';
import {trendChart, type ChartSeries} from './PanelPerformanceChart';
import {HOST_PERFORMANCE_REFRESH_INTERVALS, DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS,
  HOST_PERFORMANCE_HISTORY_RETENTION_OPTIONS, DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS} from '../../../../src/shared/host-performance-config';

export interface PanelPerformanceState {
  connected: boolean; savedTarget: boolean; sort: 'cpu' | 'memoryBytes'; sample: PerformanceSampleState;
  intervalMs?: number; intervalSaving?: boolean; intervalError?: boolean;
  retentionHours?: number; retentionSaving?: boolean; retentionError?: boolean;
}

const ringRadius = 27, ringCircumference = 2 * Math.PI * ringRadius;
const intervalLabel = (milliseconds: number, text: (key: string) => string) => `${milliseconds / 1000} ${text('seconds')}`;

function ringGauge(kind: 'cpu' | 'memory' | 'disk', label: string, value: number | null, detail: string) {
  const percent = value === null || !Number.isFinite(value) ? null : Math.max(0, Math.min(100, value));
  return h('div', {class: `panel-performance-gauge is-${kind}`, 'data-panel-gauge': kind}, [
    h('div', {class: 'panel-performance-ring-wrap'}, [
      h('svg', {class: 'panel-performance-ring', viewBox: '0 0 64 64', 'aria-hidden': 'true'}, [
        h('circle', {class: 'panel-performance-ring-track', cx: 32, cy: 32, r: ringRadius}),
        h('circle', {class: 'panel-performance-ring-value', cx: 32, cy: 32, r: ringRadius,
          'stroke-dasharray': `${ringCircumference} ${ringCircumference}`,
          'stroke-dashoffset': `${ringCircumference * (1 - (percent ?? 0) / 100)}`, transform: 'rotate(-90 32 32)'})
      ]),
      h('span', {class: 'panel-performance-ring-number'}, [
        h('strong', null, percent === null ? '—' : `${Math.round(percent)}`),
        percent === null ? null : h('small', null, '%')
      ])
    ]),
    h('div', {class: 'panel-performance-gauge-copy'}, [
      h('span', {class: 'panel-performance-gauge-label'}, label),
      h('span', {class: 'panel-performance-gauge-detail', title: detail}, detail)
    ])
  ]);
}

export function paintPanelPerformance(host: HTMLElement, state: PanelPerformanceState,
  text: (key: string) => string, sort: (column: 'cpu' | 'memoryBytes') => void, setInterval?: (milliseconds: number) => void,
  setRetention?: (hours: number) => void) {
  const snapshot = state.sample.snapshot;
  const history = state.sample.history || [];
  const number = (value: number | null | undefined) => value === null || value === undefined ? '—' : value.toFixed(1);
  const memory = (value: number | undefined) => value === undefined ? '—' : formatBytes(value);
  const intervalMs = state.intervalMs ?? DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS;
  const retentionHours = state.retentionHours ?? DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS;
  const status = !state.savedTarget ? 'performance_saved_target' : !state.connected ? 'performance_disconnected'
    : snapshot?.supported === false ? 'sampling_unavailable' : state.sample.error ? 'performance_failed' : null;
  const statusTone = status === 'performance_disconnected' || status === 'performance_saved_target' ? 'warn' : 'error';
  const toolbar = h('div', {class:'panel-performance-toolbar'}, [
    status ? h('span', {class:'panel-performance-state', 'data-tone':statusTone, role:'status', 'data-panel-performance-status':''}, [
      h('i', {class:'panel-performance-pulse', 'aria-hidden':'true'}), text(status)
    ]) : null,
    h('label', {class:'panel-performance-interval', title:text('performance_refresh')}, [
      h('span', null, text('performance_refresh')),
      h('select', {'data-panel-performance-interval':'', 'aria-label':text('performance_refresh'), value:String(intervalMs), disabled:Boolean(state.intervalSaving),
        onChange:(event: Event) => {
          const next = Number((event.target as HTMLSelectElement).value);
          if (setInterval && next !== intervalMs && !state.intervalSaving) setInterval(next);
        }}, HOST_PERFORMANCE_REFRESH_INTERVALS.map(milliseconds => h('option', {value:String(milliseconds)}, intervalLabel(milliseconds, text))))
    ]),
    state.intervalError ? h('span', {class:'panel-performance-save-error', role:'alert', 'data-panel-performance-refresh-error':''}, text('performance_refresh_failed')) : null,
    h('label', {class:'panel-performance-retention', title:text('performance_history_note')}, [
      h('span', null, text('performance_history')),
      h('select', {'data-panel-performance-retention':'', 'aria-label':text('performance_history'), value:String(retentionHours), disabled:Boolean(state.retentionSaving),
        onChange:(event: Event) => {
          const next = Number((event.target as HTMLSelectElement).value);
          if (setRetention && next !== retentionHours && !state.retentionSaving) setRetention(next);
        }}, HOST_PERFORMANCE_HISTORY_RETENTION_OPTIONS.map(hours => h('option', {value:String(hours)}, `${hours} ${text('performance_hours')}`)))
    ]),
    h('span', {class:'panel-performance-memory-only', title:text('performance_history_note')}, text('performance_memory_only')),
    state.retentionError ? h('span', {class:'panel-performance-save-error', role:'alert', 'data-panel-performance-retention-error':''}, text('performance_retention_failed')) : null
  ]);
  if (snapshot && !snapshot.supported) {
    render(h('div', {class:'panel-performance'}, [toolbar, h('p', {class:'terminal-panel-empty'}, text('performance_unsupported'))]), host);
    return;
  }
  const cpu = snapshot?.cpuPercent ?? null;
  const memoryPercent = snapshot && snapshot.memory.totalBytes > 0 ? snapshot.memory.usedBytes / snapshot.memory.totalBytes * 100 : null;
  const filesystems = snapshot?.filesystems || [];
  const root = filesystems.find(item => item.mount === '/') || filesystems[0];
  const load = snapshot?.load || [];
  const uptime = snapshot?.uptimeSeconds;
  const duration = uptime === null || uptime === undefined ? '—'
    : uptime >= 86400 ? `${Math.floor(uptime / 86400)}${text('duration_d')} ${Math.floor(uptime % 86400 / 3600)}${text('duration_h')}`
      : uptime >= 3600 ? `${Math.floor(uptime / 3600)}${text('duration_h')} ${Math.floor(uptime % 3600 / 60)}${text('duration_m')}`
        : uptime >= 60 ? `${Math.floor(uptime / 60)}${text('duration_m')} ${Math.floor(uptime % 60)}${text('duration_s')}` : `${Math.floor(uptime)}${text('duration_s')}`;
  const memoryDetail = snapshot ? `${memory(snapshot.memory.usedBytes)} / ${memory(snapshot.memory.totalBytes)}` : '—';
  const diskDetail = root ? `${root.mount === '/' ? text('performance_root') : root.mount} · ${memory(root.usedBytes)} / ${memory(root.totalBytes)}` : '—';
  const empty = text('performance_collecting');
  const gauges = h('section', {class:'panel-performance-gauges', role:'group', 'aria-label':text('performance_overview')}, [
    ringGauge('cpu', text('cpu'), cpu, `${text('load')} ${load.length ? number(load[0]) : '—'}`),
    ringGauge('memory', text('memory'), memoryPercent, memoryDetail),
    ringGauge('disk', text('disk'), root?.usedPercent ?? null, diskDetail)
  ]);
  const metrics = h('dl', {class:'panel-performance-metrics'}, [
    h('div', null, [h('dt', null, text('load')), h('dd', null, load.length ? load.map(value => number(value)).join(' · ') : '—')]),
    h('div', null, [h('dt', null, text('uptime')), h('dd', null, duration)]),
    h('div', null, [h('dt', null, text('performance_interfaces')), h('dd', null, snapshot?.network ? String(snapshot.network.interfaces.length) : '—')])
  ]);
  const networkSeries: ChartSeries[] = [{key:'rx', label:text('performance_download'), tone:'rx'}, {key:'tx', label:text('performance_upload'), tone:'tx'}];
  const diskSeries: ChartSeries[] = [{key:'diskRead', label:text('performance_read'), tone:'read'}, {key:'diskWrite', label:text('performance_write'), tone:'write'}];
  const charts = h('section', {class:'panel-performance-charts'}, [
    trendChart({kind:'cpu', title:text('cpu_trend'), series:[{key:'cpu', label:text('cpu'), tone:'cpu'}], unit:'percent', empty}, history, text),
    trendChart({kind:'memory', title:text('memory_trend'), series:[{key:'memory', label:text('memory'), tone:'memory'}], unit:'percent', empty}, history, text),
    trendChart({kind:'network', title:text('network_trend'), series:networkSeries, unit:'rate', empty:snapshot && !snapshot.network ? text('performance_unavailable') : empty}, history, text),
    trendChart({kind:'disk', title:text('disk_io_trend'), series:diskSeries, unit:'rate', empty:snapshot && !snapshot.disks ? text('performance_unavailable') : empty}, history, text)
  ]);
  const totals = snapshot ? h('div', {class:'panel-performance-totals'}, [
    h('span', null, `${text('network_trend')} · ${text('performance_total')} ↓ ${formatBytes(snapshot.network?.rxBytes)} ↑ ${formatBytes(snapshot.network?.txBytes)}`),
    h('span', null, `${text('disk_io_trend')} · ${text('performance_total')} ${text('performance_read')} ${formatBytes(snapshot.disks?.readBytes)} · ${text('performance_write')} ${formatBytes(snapshot.disks?.writeBytes)}`)
  ]) : null;
  const processes = snapshot?.processes.slice().sort((a, b) => b[state.sort] - a[state.sort] || a.pid - b.pid) || [];
  const processSection = h('section', {class:'panel-performance-processes'}, [
    h('h4', {class:'panel-performance-section-title'}, `${text('process_name')} · ${text('performance_processes')}`),
    h('table', null, [
      h('thead', null, h('tr', null, [
        h('th', {scope:'col'}, 'PID'), h('th', {scope:'col'}, text('process_name')),
        ...(['cpu', 'memoryBytes'] as const).map(column => h('th', {scope:'col'}, h('button',
          {type:'button', 'data-panel-process-sort':column, onClick:() => sort(column)},
          `${text(column === 'cpu' ? 'cpu' : 'memory')}${state.sort === column ? ' ↓' : ''}`)))
      ])),
      h('tbody', null, processes.map(process => h('tr', {key:process.pid, 'data-panel-process':process.pid}, [
        h('td', null, process.pid), h('td', {title:process.name, 'data-i18n-skip':''}, process.name),
        h('td', null, `${number(process.cpu)} %`), h('td', null, memory(process.memoryBytes))
      ])))
    ])
  ]);
  render(h('div', {class:'panel-performance'}, [toolbar, h('div', {class:'panel-performance-scroll'}, [
    h('div', {class:'panel-performance-dashboard'}, [gauges, metrics, charts, totals, processSection])
  ])]), host);
}
export const releasePanelPerformance = (host: HTMLElement) => render(null, host);
