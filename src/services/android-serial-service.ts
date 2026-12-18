import {EventEmitter} from "node:events";

export interface AndroidSerialBinding {
  request(value: string): string;
  read(id: number): Buffer;
  write(id: number, data: Buffer): void;
}
interface SerialOptions {
  path: string; baudRate: number; dataBits?: number; stopBits?: number; parity?: string;
  rtscts?: boolean; xon?: boolean; xoff?: boolean; autoOpen: false;
}
const pathPattern = /^usb:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):([0-9]|1[0-5])$/;
const parityValues = ["none", "odd", "even", "mark", "space"];
const publicCode = /^USB_SERIAL_(INVALID|ACCESS|BUSY|LIMIT|NOT_FOUND|CLOSED|IO|OVERFLOW|TIMEOUT)$/;

/** SerialPort-compatible transport; shared terminal owns encoding, history and logs. */
export function createAndroidSerialPort(native: AndroidSerialBinding) {
  function request(value: Record<string, unknown>): Record<string, any> {
    const result = JSON.parse(native.request(JSON.stringify(value)));
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("USB_SERIAL_IO");
    if (result.error) throw new Error(publicCode.test(result.error) ? result.error : "USB_SERIAL_IO");
    return result;
  }
  return class AndroidSerialPort extends EventEmitter {
    private id = 0;
    private timer?: ReturnType<typeof setTimeout>;
    private opening?: (error?: Error) => void;
    private stopped = false;
    private ready = false;
    private deadline = 0;
    constructor(private readonly options: SerialOptions) {
      super();
      if (options.autoOpen !== false) throw new Error("USB_SERIAL_INVALID");
    }
    static async list() {
      const result = request({action:"list"});
      if (!Array.isArray(result.ports) || result.ports.length > 1024) throw new Error("USB_SERIAL_IO");
      return result.ports;
    }
    open(callback: (error?: Error) => void) {
      if (this.id || this.stopped || this.opening) return queueMicrotask(() => callback(new Error("USB_SERIAL_CLOSED")));
      this.opening = callback;
      try {
        const options = this.options, match = pathPattern.exec(options.path);
        const parity = parityValues.indexOf(options.parity || "none");
        const software = Boolean(options.xon || options.xoff);
        // The Android driver has paired XON/XOFF only; reject asymmetric or mixed modes.
        if (!match || parity < 0 || (software && (options.xon !== true || options.xoff !== true || options.rtscts)))
          throw new Error("USB_SERIAL_INVALID");
        const result = request({action:"open", device:match[1], port:Number(match[2]),
          baud:options.baudRate, data:options.dataBits ?? 8, stop:options.stopBits ?? 1,
          parity, flow:options.rtscts ? 1 : software ? 2 : 0});
        if (!Number.isSafeInteger(result.id) || result.id < 1) throw new Error("USB_SERIAL_IO");
        this.id = result.id;
        this.deadline = Date.now() + 10000;
        this.schedule(0);
      } catch (error) {
        queueMicrotask(() => this.finish(error instanceof Error ? error : new Error("USB_SERIAL_IO")));
      }
    }
    private schedule(wait: number) {
      this.timer = setTimeout(() => this.pump(), wait);
      this.timer.unref();
    }
    private pump() {
      if (this.stopped) return;
      try {
        const status = request({action:"status", id:this.id});
        if (status.state === "OPENING") {
          if (Date.now() >= this.deadline) throw new Error("USB_SERIAL_TIMEOUT");
          this.schedule(20); return;
        }
        if (status.state !== "OPEN") throw new Error(publicCode.test(status.failure) ? status.failure : "USB_SERIAL_IO");
        if (!this.ready) {
          this.ready = true;
          const callback = this.opening; this.opening = undefined;
          callback?.();
          if (this.stopped) return;
          this.emit("open");
        }
        let active = false;
        for (let count = 0; count < 4 && !this.stopped; count++) {
          const bytes = native.read(this.id);
          if (!Buffer.isBuffer(bytes) || bytes.length > 32768) throw new Error("USB_SERIAL_IO");
          if (!bytes.length) break;
          active = true; this.emit("data", bytes);
        }
        if (!this.stopped) this.schedule(active ? 12 : 80);
      } catch (error) {this.finish(error instanceof Error ? error : new Error("USB_SERIAL_IO"));}
    }
    write(bytes: Buffer) {
      try {
        if (this.stopped || !this.ready) throw new Error("USB_SERIAL_CLOSED");
        if (!Buffer.isBuffer(bytes) || bytes.length > 262144) throw new Error("USB_SERIAL_INVALID");
        for (let offset = 0; offset < bytes.length; offset += 65536) native.write(this.id, bytes.subarray(offset, offset + 65536));
        return true;
      } catch (error) {
        this.finish(error instanceof Error ? error : new Error("USB_SERIAL_IO"));
        return false;
      }
    }
    private finish(error?: Error) {
      if (this.stopped) return;
      this.stopped = true; clearTimeout(this.timer);
      if (this.id) {
        try {request({action:"close", id:this.id});}
        catch {error ??= new Error("USB_SERIAL_IO");}
        this.id = 0;
      }
      const callback = this.opening; this.opening = undefined;
      if (callback) callback(error || new Error("USB_SERIAL_CLOSED"));
      else if (error) this.emit("error", new Error(publicCode.test(error.message) ? error.message : "USB_SERIAL_IO"));
      this.emit("close");
    }
    close(callback?: (error?: Error) => void) {this.finish(); callback?.();}
    destroy() {this.close();}
  };
}
