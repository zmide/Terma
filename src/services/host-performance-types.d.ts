export interface PerformanceProcess {pid: number; name: string; cpu: number; memoryBytes: number}
export interface PerformanceNetworkInterface {
  name: string; rxBytes: number; txBytes: number; rxBytesPerSec: number | null; txBytesPerSec: number | null;
}
export interface PerformanceNetwork {
  rxBytesPerSec: number | null; txBytesPerSec: number | null; rxBytes: number; txBytes: number;
  interfaces: PerformanceNetworkInterface[];
}
export interface PerformanceDiskDevice {
  name: string; readBytes: number; writeBytes: number; readBytesPerSec: number | null; writeBytesPerSec: number | null;
}
export interface PerformanceDisks {
  readBytesPerSec: number | null; writeBytesPerSec: number | null; readBytes: number; writeBytes: number;
  devices: PerformanceDiskDevice[];
}
export interface PerformanceFilesystem {
  mount: string; totalBytes: number; usedBytes: number; availableBytes: number; usedPercent: number;
}
export interface HostPerformanceSnapshot {
  supported: boolean; sampledAt: number; cpuPercent: number | null;
  memory: {totalBytes: number; usedBytes: number}; load: number[]; processes: PerformanceProcess[];
  /** Optional for compatibility with the original V1 response and older peers. */
  uptimeSeconds?: number | null; network?: PerformanceNetwork | null; disks?: PerformanceDisks | null;
  filesystems?: PerformanceFilesystem[];
}
/** One compact in-memory trend point. Rates are bytes per second; percentages are 0–100. */
export interface PerformanceHistoryPoint {
  t: number; cpu: number | null; memory: number | null; load: number | null;
  rx: number | null; tx: number | null; diskRead: number | null; diskWrite: number | null;
}
