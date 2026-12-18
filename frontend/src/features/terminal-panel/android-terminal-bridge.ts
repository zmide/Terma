import type {LocalBridge} from './panel-terminal-session';

/** Reuses the local-terminal contract without granting Electron capabilities. */
export function androidTerminalBridge(): (LocalBridge & {dispose(): void}) | undefined {
  if (document.documentElement.dataset.termaDistribution !== 'android') return;
  type Event = Parameters<LocalBridge['onLocalTerminal']>[0] extends (event: infer E) => void ? E : never;
  const listeners = new Set<(event: Event) => void>();
  const pending = new Map<number, {resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>}>();
  let socket: WebSocket | undefined, ready: Promise<void> | undefined, request = 0, disposed = false;
  const active = new Set<string>();
  function fail() {
    ready = undefined; socket = undefined;
    for (const item of pending.values()) {clearTimeout(item.timer); item.reject(new Error('LOCAL_TERMINAL_FAILED'));}
    pending.clear();
    for (const id of active) for (const listener of listeners) listener({id, type:'error'});
    active.clear();
  }
  function connect() {
    return ready ||= new Promise<void>((resolve, reject) => {
      const connection = socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws/android/local-terminal`);
      const timer = setTimeout(() => {connection.close(); reject(new Error('LOCAL_TERMINAL_FAILED'));}, 10000);
      connection.onopen = () => {clearTimeout(timer); resolve();};
      connection.onclose = () => {clearTimeout(timer); reject(new Error('LOCAL_TERMINAL_FAILED')); fail();};
      connection.onerror = () => connection.close();
      connection.onmessage = message => {
        const value = JSON.parse(String(message.data));
        if (value.event) {
          if (['exit', 'error'].includes(value.event.type)) active.delete(value.event.id);
          for (const listener of listeners) listener(value.event);
        } else {
          const item = pending.get(value.request);
          if (!item) return;
          pending.delete(value.request); clearTimeout(item.timer);
          if (value.error) item.reject(new Error(value.error)); else item.resolve(value.result);
        }
      };
    });
  }
  async function call(action: string, value: Record<string, unknown> = {}) {
    if (disposed) throw new Error('LOCAL_TERMINAL_NOT_FOUND');
    await connect();
    if (disposed || socket?.readyState !== WebSocket.OPEN) throw new Error('LOCAL_TERMINAL_FAILED');
    return new Promise<unknown>((resolve, reject) => {
      const id = ++request;
      const timer = setTimeout(() => {pending.delete(id); reject(new Error('LOCAL_TERMINAL_FAILED')); socket?.close();}, 10000);
      pending.set(id, {resolve, reject, timer});
      socket!.send(JSON.stringify({request:id, action, value}));
    });
  }
  return {
    capabilities: {platform:'android'},
    async localTerminalProfiles() {return await call('profiles') as {id: string; label: string}[];},
    async startLocalTerminal(options) {
      active.add(options.id);
      try {return await call('start', options);}
      catch (error) {active.delete(options.id); throw error;}
    },
    writeLocalTerminal: (id, data) => call('write', {id, data}),
    resizeLocalTerminal: (id, cols, rows) => call('resize', {id, cols, rows}),
    async closeLocalTerminal(id) {active.delete(id); return await call('close', {id});},
    onLocalTerminal(callback) {listeners.add(callback); return () => {listeners.delete(callback);};},
    dispose() {disposed = true; socket?.close(); fail(); listeners.clear();}
  };
}
