import type {PerformanceHistoryPoint} from './performance-sampler';
export interface ChartCoordinate {x: number; y: number}

/** Midpoint quadratic segments keep the line smooth without overshooting samples. */
export function smoothPath(points: readonly ChartCoordinate[]) {
  if (!points.length) return '';
  const round = (value: number) => Math.round(value * 100) / 100;
  const at = (point: ChartCoordinate) => `${round(point.x)} ${round(point.y)}`;
  if (points.length === 1) return `M ${at(points[0])} L ${at(points[0])}`;
  let path = `M ${at(points[0])}`;
  for (let index = 1; index < points.length - 1; index++) {
    const point = points[index], next = points[index + 1];
    path += ` Q ${at(point)} ${round((point.x + next.x) / 2)} ${round((point.y + next.y) / 2)}`;
  }
  return `${path} L ${at(points[points.length - 1])}`;
}

const fields = ['cpu', 'memory', 'load', 'rx', 'tx', 'diskRead', 'diskWrite'] as const;

/** Pixel-sized overview of retained samples. Each bucket averages values but keeps its latest timestamp. */
export function downsamplePerformanceHistory(history: readonly PerformanceHistoryPoint[], limit = 160): PerformanceHistoryPoint[] {
  if (history.length <= limit) return history.slice();
  const result: PerformanceHistoryPoint[] = [];
  for (let index = 0; index < limit; index++) {
    const start = Math.floor(index * history.length / limit);
    const end = Math.max(start + 1, Math.floor((index + 1) * history.length / limit));
    const point: PerformanceHistoryPoint = {t:history[end - 1].t, cpu:null, memory:null, load:null, rx:null, tx:null, diskRead:null, diskWrite:null};
    for (const field of fields) {
      let sum = 0, count = 0;
      for (let cursor = start; cursor < end; cursor++) {
        const value = history[cursor][field];
        if (value !== null && Number.isFinite(value)) {sum += value; count++;}
      }
      point[field] = count ? sum / count : null;
    }
    result.push(point);
  }
  return result;
}

/** A clean upper bound for auto-scaled throughput charts. */
export function chartCeiling(maximum: number) {
  if (!Number.isFinite(maximum) || maximum <= 0) return 1;
  const exponent = Math.floor(Math.log10(maximum));
  const fraction = maximum / 10 ** exponent;
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * 10 ** exponent;
}

export function formatBytes(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let amount = Math.max(0, value), unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {amount /= 1024; unit++;}
  return `${unit === 0 || amount >= 100 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

export function formatByteRate(value: number | null | undefined) {
  const formatted = formatBytes(value);
  return formatted === '—' ? formatted : `${formatted}/s`;
}
