import {StringDecoder} from "node:string_decoder";

export interface AndroidPtyBinding {
  spawn(cols: number, rows: number): number;
  read(handle: number): Buffer | undefined;
  write(handle: number, data: Buffer): number;
  resize(handle: number, cols: number, rows: number): void;
  exited(handle: number): boolean;
  close(handle: number): void;
}
type TerminalEvent = {id: string; type: string; data?: string; pty?: boolean};
const validId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const dimensions = (value: Record<string, unknown>) => {
  const cols = Number(value.cols), rows = Number(value.rows);
  if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 1 || rows > 300) {
    throw new Error("LOCAL_TERMINAL_INVALID");
  }
  return {cols, rows};
};

/** One authenticated socket owns all its PTYs; no arbitrary executable or path. */
export function createAndroidLocalTerminals(native: AndroidPtyBinding, emit: (event: TerminalEvent) => void) {
  const records = new Map<string, {handle: number; decoder: StringDecoder; input: Buffer}>();
  let timer: ReturnType<typeof setTimeout> | undefined, disposed = false;
  function close(id: string) {
    const record = records.get(id);
    if (!record) return;
    records.delete(id);
    native.close(record.handle);
  }
  function pump() {
    timer = undefined;
    if (disposed) return;
    let active = false;
    for (const [id, record] of records) {
      try {
        if (record.input.length) {
          const count = native.write(record.handle, record.input.subarray(0, 65536));
          record.input = record.input.subarray(count); active = true;
        }
        // Bound work per terminal to keep high-volume output from starving SSH/UI.
        let drained = false;
        for (let turn = 0; turn < 4; turn++) {
          const chunk = native.read(record.handle);
          if (!chunk?.length) {drained = true; break;}
          active = true;
          const data = record.decoder.write(chunk);
          if (data) emit({id, type:"data", data});
        }
        if (drained && native.exited(record.handle)) {
          const tail = record.decoder.end();
          if (tail) emit({id, type:"data", data:tail});
          close(id); emit({id, type:"exit"});
        }
      } catch {
        close(id); emit({id, type:"error"});
      }
    }
    if (records.size) timer = setTimeout(pump, active ? 12 : 80);
  }
  function wake() {
    if (!timer && records.size && !disposed) timer = setTimeout(pump, 0);
  }
  return {
    request(action: unknown, value: Record<string, unknown> = {}) {
      if (disposed) throw new Error("LOCAL_TERMINAL_NOT_FOUND");
      if (action === "profiles") return [{id:"shell", label:"Shell"}];
      if (!validId(value.id)) throw new Error("LOCAL_TERMINAL_INVALID");
      const id = value.id;
      if (action === "start") {
        if (records.has(id) || records.size >= 12 || value.profile !== "shell" || value.elevated !== false) {
          throw new Error("LOCAL_TERMINAL_INVALID");
        }
        const size = dimensions(value);
        const handle = native.spawn(size.cols, size.rows);
        records.set(id, {handle, decoder:new StringDecoder("utf8"), input:Buffer.alloc(0)});
        emit({id, type:"ready", pty:true}); wake();
        return {id};
      }
      const record = records.get(id);
      if (!record) throw new Error("LOCAL_TERMINAL_NOT_FOUND");
      if (action === "close") {close(id); return {ok:true};}
      if (action === "resize") {
        const size = dimensions(value); native.resize(record.handle, size.cols, size.rows);
      } else if (action === "write") {
        if (typeof value.data !== "string" || Buffer.byteLength(value.data) > 65536
          || record.input.length + Buffer.byteLength(value.data) > 262144) throw new Error("LOCAL_TERMINAL_INVALID");
        record.input = Buffer.concat([record.input, Buffer.from(value.data)]);
        wake();
      } else throw new Error("LOCAL_TERMINAL_INVALID");
      return {ok:true};
    },
    dispose() {
      disposed = true; clearTimeout(timer);
      for (const id of records.keys()) close(id);
    }
  };
}
