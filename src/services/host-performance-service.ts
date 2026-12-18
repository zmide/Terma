import {createHash} from 'node:crypto';
const {buildRemotePosixCommand}: {buildRemotePosixCommand(script: string): string} = require('../remote-posix');

import type {PerformanceProcess, HostPerformanceSnapshot, PerformanceNetwork, PerformanceDisks, PerformanceFilesystem} from './host-performance-types';
export type {PerformanceProcess, HostPerformanceSnapshot} from './host-performance-types';
interface Connection {id: number; [key: string]: unknown}
interface CommandResult {status: number | null; stdout: string; error?: Error | null}
interface PerformancePort {
  run(connection: Connection, command: string, timeout: number, options: {signal: AbortSignal; maxOutputBytes: number}): Promise<CommandResult>;
  now?(): number;
}
const failure = (code = 'PERFORMANCE_UNAVAILABLE') => Object.assign(new Error(code), {code, statusCode: code === 'PERFORMANCE_BUSY' ? 429 : 502});
const aborted = () => Object.assign(new Error('Performance request aborted'), {name: 'AbortError'});

export interface PerformanceCounters {
  total: number; idle: number; sampledAt: number;
  network: Record<string, {rxBytes: number; txBytes: number}>;
  disks: Record<string, {readBytes: number; writeBytes: number}>;
}
/** At one sample per second the cache must be ready for the next visible-panel refresh. */
export const HOST_PERFORMANCE_CACHE_MS = 1000;

// No user-controlled arguments, environment, paths or process command lines enter this script.
export const HOST_PERFORMANCE_COMMAND = buildRemotePosixCommand(`
LC_ALL=C; export LC_ALL
printf 'TERMA_PERF_V2\\n'
case "$(uname -s 2>/dev/null)" in
Darwin)
printf 'DARWIN\\nCPU\\n'
/usr/bin/top -l 1 -n 0 | /usr/bin/awk '/^CPU usage:/ {print; exit}'
printf 'MEM\\n'; /usr/sbin/sysctl -n hw.memsize; /usr/bin/vm_stat
printf 'LOAD\\n'; /usr/sbin/sysctl -n vm.loadavg
printf 'NETDEV\\n'; /usr/sbin/netstat -ibn 2>/dev/null | /usr/bin/head -n 80
printf 'FILESYSTEMS\\n'; df -Pk 2>/dev/null | /usr/bin/head -n 64
printf 'UPTIME\\n'; /usr/sbin/sysctl -n kern.boottime
printf 'PROC\\n'
/bin/ps -A -c -o pid=,pcpu=,rss=,comm= | /usr/bin/sort -nr -k2,2 | /usr/bin/head -n 60
/bin/ps -A -c -o pid=,pcpu=,rss=,comm= | /usr/bin/sort -nr -k3,3 | /usr/bin/head -n 60
printf 'END\\n'; exit 0;;
Linux) ;;
*) printf 'UNSUPPORTED\\n'; exit 0;;
esac
printf 'CPU\\n'; head -n 1 /proc/stat
printf 'MEM\\n'; grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached):' /proc/meminfo
printf 'LOAD\\n'; cat /proc/loadavg
printf 'NETDEV\\n'; cat /proc/net/dev 2>/dev/null
printf 'DISKIO\\n'; head -n 80 /proc/diskstats 2>/dev/null
printf 'FILESYSTEMS\\n'; df -Pk 2>/dev/null | head -n 64
printf 'UPTIME\\n'; cat /proc/uptime 2>/dev/null
printf 'PROC\\n'
ps -eo pid=,pcpu=,rss=,comm= --sort=-pcpu 2>/dev/null | head -n 60
ps -eo pid=,pcpu=,rss=,comm= --sort=-rss 2>/dev/null | head -n 60
printf 'END\\n'
`.trim());

type CounterMap = Record<string, {rxBytes: number; txBytes: number}>;
type DiskCounterMap = Record<string, {readBytes: number; writeBytes: number}>;
type PreviousPerformance = Partial<PerformanceCounters>;

function sectionRows(rows: string[], marker: string) {
  const start = rows.indexOf(marker);
  if (start < 0) return null;
  let end = start + 1;
  while (end < rows.length && !/^[A-Z]+$/.test(rows[end])) end++;
  return rows.slice(start + 1, end);
}

function counterInteger(value: string | undefined) {
  if (!value || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function parseLinuxNetwork(rows: string[]) {
  const counters = new Map<string, {rxBytes: number; txBytes: number}>();
  for (const row of rows) {
    const colon = row.indexOf(':');
    if (colon < 1 || colon > 65) continue;
    const name = row.slice(0, colon).trim();
    if (!name || name === 'lo') continue;
    const fields = row.slice(colon + 1).trim().split(/\s+/);
    if (fields.length < 16) continue;
    const rxBytes = counterInteger(fields[0]), txBytes = counterInteger(fields[8]);
    if (rxBytes === null || txBytes === null) continue;
    counters.set(name, {rxBytes, txBytes});
    if (counters.size >= 32) break;
  }
  return Object.fromEntries(counters) as CounterMap;
}

function parseDarwinNetwork(rows: string[]) {
  const counters = new Map<string, {rxBytes: number; txBytes: number}>();
  let header: string[] | null = null;
  for (const row of rows) {
    const fields = row.trim().split(/\s+/);
    if (fields.includes('Name') && fields.includes('Ibytes') && fields.includes('Obytes')) { header = fields; continue; }
    if (!header) continue;
    const nameIndex = header.indexOf('Name'), networkIndex = header.indexOf('Network');
    const rxIndex = header.indexOf('Ibytes'), txIndex = header.indexOf('Obytes');
    const name = fields[nameIndex], network = fields[networkIndex];
    if (!name || name === 'lo0' || !network?.startsWith('<Link')) continue;
    const rxBytes = counterInteger(fields[rxIndex]), txBytes = counterInteger(fields[txIndex]);
    if (rxBytes === null || txBytes === null) continue;
    counters.set(name.slice(0, 64), {rxBytes, txBytes});
    if (counters.size >= 32) break;
  }
  return Object.fromEntries(counters) as CounterMap;
}

function summarizeNetwork(counters: CounterMap, previous: PreviousPerformance | undefined, sampledAt: number): PerformanceNetwork | null {
  const names = Object.keys(counters);
  if (!names.length) return null;
  const elapsed = previous?.sampledAt != null ? (sampledAt - previous.sampledAt) / 1000 : 0;
  let rxBytes = 0, txBytes = 0, rxKnown = 0, txKnown = 0, rxTotalRate = 0, txTotalRate = 0;
  const interfaces = names.map(name => {
    const current = counters[name], before = previous?.network?.[name];
    rxBytes += current.rxBytes; txBytes += current.txBytes;
    const rxBytesPerSec = before && elapsed > 0 && current.rxBytes >= before.rxBytes
      ? (current.rxBytes - before.rxBytes) / elapsed : null;
    const txBytesPerSec = before && elapsed > 0 && current.txBytes >= before.txBytes
      ? (current.txBytes - before.txBytes) / elapsed : null;
    if (rxBytesPerSec !== null) { rxKnown++; rxTotalRate += rxBytesPerSec; }
    if (txBytesPerSec !== null) { txKnown++; txTotalRate += txBytesPerSec; }
    return {name, rxBytes:current.rxBytes, txBytes:current.txBytes, rxBytesPerSec, txBytesPerSec};
  });
  return {
    rxBytesPerSec:rxKnown ? rxTotalRate : null, txBytesPerSec:txKnown ? txTotalRate : null,
    rxBytes:Math.min(Number.MAX_SAFE_INTEGER, rxBytes), txBytes:Math.min(Number.MAX_SAFE_INTEGER, txBytes), interfaces
  };
}

function parseLinuxDisks(rows: string[]) {
  const counters = new Map<string, {readBytes: number; writeBytes: number}>();
  const wholeDisk = /^(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+|md\d+)$/;
  for (const row of rows) {
    const fields = row.trim().split(/\s+/);
    if (fields.length < 10 || !wholeDisk.test(fields[2] || '')) continue;
    const readSectors = counterInteger(fields[5]), writeSectors = counterInteger(fields[9]);
    if (readSectors === null || writeSectors === null) continue;
    const readBytes = readSectors * 512, writeBytes = writeSectors * 512;
    if (!Number.isSafeInteger(readBytes) || !Number.isSafeInteger(writeBytes)) continue;
    counters.set(fields[2], {readBytes, writeBytes});
    if (counters.size >= 32) break;
  }
  return Object.fromEntries(counters) as DiskCounterMap;
}

function summarizeDisks(counters: DiskCounterMap, previous: PreviousPerformance | undefined, sampledAt: number): PerformanceDisks | null {
  const names = Object.keys(counters);
  if (!names.length) return null;
  const elapsed = previous?.sampledAt != null ? (sampledAt - previous.sampledAt) / 1000 : 0;
  let readBytes = 0, writeBytes = 0, readKnown = 0, writeKnown = 0, readBytesPerSec = 0, writeBytesPerSec = 0;
  const devices = names.map(name => {
    const current = counters[name], before = previous?.disks?.[name];
    readBytes += current.readBytes; writeBytes += current.writeBytes;
    const readRate = before && elapsed > 0 && current.readBytes >= before.readBytes ? (current.readBytes - before.readBytes) / elapsed : null;
    const writeRate = before && elapsed > 0 && current.writeBytes >= before.writeBytes ? (current.writeBytes - before.writeBytes) / elapsed : null;
    if (readRate !== null) { readKnown++; readBytesPerSec += readRate; }
    if (writeRate !== null) { writeKnown++; writeBytesPerSec += writeRate; }
    return {name, readBytes:current.readBytes, writeBytes:current.writeBytes, readBytesPerSec:readRate, writeBytesPerSec:writeRate};
  });
  return {
    readBytesPerSec:readKnown ? readBytesPerSec : null, writeBytesPerSec:writeKnown ? writeBytesPerSec : null,
    readBytes:Math.min(Number.MAX_SAFE_INTEGER, readBytes), writeBytes:Math.min(Number.MAX_SAFE_INTEGER, writeBytes), devices
  };
}

function parseFilesystems(rows: string[] | null): PerformanceFilesystem[] {
  if (!rows) return [];
  const filesystems = new Map<string, PerformanceFilesystem>();
  for (const row of rows) {
    const match = row.trim().match(/^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(?:\d+\s+\d+\s+\d+%?\s+)?(\/.*)$/);
    if (!match) continue;
    const [source, , totalText, usedText, availableText, , mount] = match;
    const isRoot = mount === '/';
    if (!isRoot && (!source.startsWith('/dev/') || source.startsWith('/dev/loop'))) continue;
    if (mount.startsWith('/snap/') || mount.startsWith('/run/') || mount.startsWith('/var/lib/docker/')) continue;
    const totalBytes = Number(totalText) * 1024, usedBytes = Number(usedText) * 1024, availableBytes = Number(availableText) * 1024;
    if (![totalBytes, usedBytes, availableBytes].every(value => Number.isSafeInteger(value) && value >= 0) || totalBytes <= 0) continue;
    filesystems.set(mount, {mount, totalBytes, usedBytes, availableBytes,
      usedPercent:Math.round(Math.max(0, Math.min(100, usedBytes / totalBytes * 100)) * 10) / 10});
  }
  return [...filesystems.values()].sort((a, b) => Number(b.mount === '/') - Number(a.mount === '/') || a.mount.localeCompare(b.mount)).slice(0, 8);
}

function parseUptime(rows: string[] | null, darwin: boolean, sampledAt: number) {
  if (!rows?.length) return null;
  const line = rows[0].trim();
  if (darwin) {
    const match = line.match(/sec\s*=\s*(\d+)/);
    const boot = match ? counterInteger(match[1]) : null;
    return boot ? Math.max(0, Math.floor(sampledAt / 1000 - boot)) : null;
  }
  const seconds = Number(line.split(/\s+/)[0]);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : null;
}

function parseDarwinPerformance(rows: string[]) {
  const idle = rows[rows.indexOf('CPU') + 1]?.match(/([\d.]+)% idle/);
  const totalBytes = Number(rows[rows.indexOf('MEM') + 1]);
  const pageSize = Number(rows.find(row => row.startsWith('Mach Virtual Memory Statistics:'))?.match(/page size of (\d+) bytes/)?.[1]);
  const pages = (name: string) => {
    const row = rows.find(row => row.startsWith(`${name}:`));
    const value = Number(row?.match(/:\s+(\d+)\.$/)?.[1]);
    if (!Number.isSafeInteger(value) || value < 0) throw failure();
    return value;
  };
  const available = (pages('Pages free') + pages('Pages inactive') + pages('Pages speculative')) * pageSize;
  const load = rows[rows.indexOf('LOAD') + 1]?.match(/^\{\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\}$/)?.slice(1).map(Number);
  if (!idle || Number(idle[1]) > 100 || !Number.isSafeInteger(totalBytes) || totalBytes <= 0
    || !Number.isSafeInteger(pageSize) || pageSize <= 0 || !Number.isSafeInteger(available)
    || !load || load.some(value => !Number.isFinite(value) || value < 0)) throw failure();
  return {cpuPercent: 100 - Number(idle[1]), memory: {totalBytes, usedBytes: Math.max(0, totalBytes - Math.min(totalBytes, available))}, load};
}

export function parseHostPerformance(output: string, sampledAt: number, previous?: PreviousPerformance) {
  if (Buffer.byteLength(output) > 65536) throw failure();
  const rows = output.trim().split(/\r?\n/);
  if (rows[0] !== 'TERMA_PERF_V1' && rows[0] !== 'TERMA_PERF_V2') throw failure();
  if (rows[1] === 'UNSUPPORTED') return {snapshot: {supported: false, sampledAt, cpuPercent: null,
    memory: {totalBytes: 0, usedBytes: 0}, load: [], processes: [], uptimeSeconds:null, network:null, disks:null, filesystems:[]} as HostPerformanceSnapshot,
    cpu: undefined, counters: undefined};
  const darwin = rows[1] === 'DARWIN' ? parseDarwinPerformance(rows) : null;
  const cpuLine = rows[rows.indexOf('CPU') + 1], values = cpuLine?.trim().split(/\s+/).slice(1, 9).map(Number);
  if (!darwin && (!cpuLine?.startsWith('cpu ') || values.length < 4 || values.some(value => !Number.isFinite(value) || value < 0))) throw failure();
  const cpu = darwin ? undefined : {total: values.reduce((sum, value) => sum + value, 0), idle: values[3] + (values[4] || 0)};
  const memoryValue = (key: string) => {
    const row = rows.find(row => row.startsWith(`${key}:`));
    if (!row) return 0;
    const value = row.match(/^[A-Za-z]+:\s+(\d+)\s+kB$/);
    if (!value || !Number.isSafeInteger(Number(value[1]) * 1024)) throw failure();
    return Number(value[1]) * 1024;
  };
  const totalBytes = darwin?.memory.totalBytes || memoryValue('MemTotal');
  const available = rows.some(row => row.startsWith('MemAvailable:')) ? memoryValue('MemAvailable')
    : memoryValue('MemFree') + memoryValue('Buffers') + memoryValue('Cached');
  const load = darwin?.load || rows[rows.indexOf('LOAD') + 1]?.trim().split(/\s+/).slice(0, 3).map(Number);
  if (!totalBytes || !Number.isSafeInteger(totalBytes) || load?.length !== 3 || load.some(value => !Number.isFinite(value) || value < 0)) throw failure();
  const begin = rows.indexOf('PROC'), end = rows.indexOf('END');
  if (begin < 0 || end < begin || end - begin > 121) throw failure();
  const processes = new Map<number, PerformanceProcess>();
  for (const row of rows.slice(begin + 1, end)) {
    const match = row.trim().match(/^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]), percent = Number(match[2]), bytes = Number(match[3]) * 1024;
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(percent) || !Number.isSafeInteger(bytes)) continue;
    processes.set(pid, {pid, name: match[4].replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120),
      cpu: Math.min(percent, 100000), memoryBytes: bytes});
  }
  const elapsed = previous && cpu && previous.total !== undefined ? cpu.total - previous.total : 0;
  const cpuPercent = darwin ? darwin.cpuPercent : elapsed > 0 && cpu && previous!.idle !== undefined && cpu.idle >= previous!.idle
    ? Math.max(0, Math.min(100, 100 * (1 - (cpu.idle - previous!.idle) / elapsed))) : null;
  const networkCounters = rows[1] === 'DARWIN' ? parseDarwinNetwork(sectionRows(rows, 'NETDEV') || []) : parseLinuxNetwork(sectionRows(rows, 'NETDEV') || []);
  const diskCounters = rows[1] === 'DARWIN' ? {} : parseLinuxDisks(sectionRows(rows, 'DISKIO') || []);
  const counters: PerformanceCounters = {total:cpu?.total || 0, idle:cpu?.idle || 0, sampledAt, network:networkCounters, disks:diskCounters};
  return {snapshot: {supported: true, sampledAt, cpuPercent,
    memory: darwin?.memory || {totalBytes, usedBytes: Math.max(0, totalBytes - Math.min(totalBytes, available))},
    load, processes: [...processes.values()], uptimeSeconds:parseUptime(sectionRows(rows, 'UPTIME'), Boolean(darwin), sampledAt),
    network:summarizeNetwork(networkCounters, previous, sampledAt), disks:summarizeDisks(diskCounters, previous, sampledAt),
    filesystems:parseFilesystems(sectionRows(rows, 'FILESYSTEMS'))} as HostPerformanceSnapshot, cpu, counters};
}

export function createHostPerformanceService(port: PerformancePort) {
  type RecordState = {stamp: string; used: number; counters?: PerformanceCounters;
    snapshot?: HostPerformanceSnapshot; failed?: boolean; inflight?: Promise<HostPerformanceSnapshot>; controller?: AbortController; clients: Set<symbol>};
  const records = new Map<number, RecordState>(), now = port.now || Date.now;
  function collect(connection: Connection, record: RecordState) {
    const controller = new AbortController(); record.controller = controller;
    const timer = setTimeout(() => controller.abort(), 8000);
    const abort = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
      () => reject(aborted()), {once: true}));
    const task = (async () => {
      const result = await port.run(connection, HOST_PERFORMANCE_COMMAND, 8000, {signal: controller.signal, maxOutputBytes: 65536});
      if (controller.signal.aborted) throw aborted();
      if (result.status !== 0 || result.error) throw failure();
      const parsed = parseHostPerformance(result.stdout, now(), record.counters);
      if (records.get(connection.id) !== record) throw aborted();
      record.snapshot = parsed.snapshot; record.counters = parsed.counters; record.failed = false; return parsed.snapshot;
    })();
    record.inflight = Promise.race([task, abort]).catch(error => {record.failed = true; throw error;}).finally(() => {
      clearTimeout(timer); record.inflight = undefined; record.controller = undefined;
      // Keep a short backoff after failures as well as successful samples.
      record.used = now();
    });
  }
  async function sample(connection: Connection, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(connection.id) || connection.id <= 0) throw failure();
    const stamp = createHash('sha256').update(JSON.stringify(connection)).digest('hex');
    let record = records.get(connection.id);
    if (!record || record.stamp !== stamp) {
      record?.controller?.abort(); records.delete(connection.id);
      for (const [id, value] of records) if (!value.inflight && now() - value.used > 60000) records.delete(id);
      if (records.size >= 64) {
        const idle = [...records].filter(([, value]) => !value.inflight).sort((a, b) => a[1].used - b[1].used)[0];
        if (!idle) throw failure('PERFORMANCE_BUSY'); records.delete(idle[0]);
      }
      record = {stamp, used: 0, clients: new Set()}; records.set(connection.id, record);
    }
    if (!record.inflight) {
      if (record.used && now() - record.used < HOST_PERFORMANCE_CACHE_MS) {
        if (record.snapshot && !record.failed) return record.snapshot;
        throw failure();
      }
      if ([...records.values()].filter(value => value.inflight).length >= 8) throw failure('PERFORMANCE_BUSY');
      collect(connection, record);
    }
    const active = record, client = Symbol(), pending = active.inflight!;
    active.clients.add(client);
    return new Promise<HostPerformanceSnapshot>((resolve, reject) => {
      const abort = () => {finish(); reject(aborted());};
      const finish = () => {
        signal?.removeEventListener('abort', abort); active.clients.delete(client);
        if (!active.clients.size && active.inflight) active.controller?.abort();
      };
      signal?.addEventListener('abort', abort, {once: true});
      if (signal?.aborted) return abort();
      pending.then(value => {finish(); resolve(value);}, error => {finish(); reject(error);});
    });
  }
  return {sample, dispose() {for (const record of records.values()) record.controller?.abort(); records.clear();}};
}
