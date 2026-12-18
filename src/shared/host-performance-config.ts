/** Shared by the persisted runtime settings and the visible performance panels. */
export const HOST_PERFORMANCE_REFRESH_INTERVALS = [1000, 2000, 5000, 10000, 30000] as const;
export const DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS = 1000;

/** Trend points live only in the browser's memory. Each accepted sample prunes expired points. */
export const HOST_PERFORMANCE_HISTORY_RETENTION_OPTIONS = [1, 2, 4, 8, 12, 24] as const;
export const DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS = 2;
export const HOST_PERFORMANCE_HISTORY_RETENTION_MS = DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS * 60 * 60 * 1000;
export const HOST_PERFORMANCE_HISTORY_MAX_POINTS = 7200;

export function hostPerformanceHistoryRetentionHours(value: unknown, fallback = DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS): number {
  const hours = Number(value);
  return (HOST_PERFORMANCE_HISTORY_RETENTION_OPTIONS as readonly number[]).includes(hours) ? hours : fallback;
}

export function normalizeHostPerformanceHistoryRetention(value: unknown, fallback = DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS): number {
  const candidate = value === undefined || value === null || String(value).trim() === "" ? fallback : value;
  const hours = Number(candidate);
  if (!Number.isInteger(hours) || !(HOST_PERFORMANCE_HISTORY_RETENTION_OPTIONS as readonly number[]).includes(hours)) {
    throw new Error("主机性能趋势保留时长必须是 1、2、4、8、12 或 24 小时");
  }
  return hours;
}

export function hostPerformanceRefreshIntervalMs(value: unknown, fallback = DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS): number {
  const interval = Number(value);
  return (HOST_PERFORMANCE_REFRESH_INTERVALS as readonly number[]).includes(interval) ? interval : fallback;
}

export function normalizeHostPerformanceRefreshInterval(value: unknown, fallback = DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS): number {
  const candidate = value === undefined || value === null || String(value).trim() === "" ? fallback : value;
  const interval = Number(candidate);
  if (!Number.isInteger(interval) || !(HOST_PERFORMANCE_REFRESH_INTERVALS as readonly number[]).includes(interval)) {
    throw new Error("主机性能刷新间隔必须是 1、2、5、10 或 30 秒");
  }
  return interval;
}
