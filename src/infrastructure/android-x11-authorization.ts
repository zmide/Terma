import fs from "node:fs";
import path from "node:path";
import {isAndroidDistribution} from "./distribution-policy";

interface NativeX11Authorization {
  available(): boolean;
  authorize(mode: string): Buffer;
  active(id: string): boolean;
  release(id: string): void;
}
export interface AndroidXdmcpBinding extends NativeX11Authorization {
  requestXdmcp(metadata: string): string;
  xdmcpStatus(id: string): number;
  prepareXdmcp(id: string): boolean;
  connectedXdmcp(id: string): boolean;
  finishXdmcp(id: string, result: number): void;
  authorizeXdmcp(id: string): Buffer;
}
function binding(): NativeX11Authorization | null {
  if (!isAndroidDistribution()) return null;
  try {
    return (process as NodeJS.Process & {_linkedBinding(name: string): NativeX11Authorization})
      ._linkedBinding("terma_x11_authorization");
  } catch { return null; }
}
export function androidXdmcpBinding(): AndroidXdmcpBinding | null {
  const native = binding() as AndroidXdmcpBinding | null;
  return native && ["requestXdmcp", "xdmcpStatus", "prepareXdmcp", "connectedXdmcp", "finishXdmcp", "authorizeXdmcp"]
    .every(key => typeof (native as unknown as Record<string, unknown>)[key] === "function") ? native : null;
}
export function androidX11Available(): boolean {
  try { return binding()?.available() === true; } catch { return false; }
}

/** Read-only metadata: never exports a lease, cookie or private socket path. */
export function androidX11Diagnostics() {
  const native = binding();
  const available = androidX11Available();
  return {
    platform:"android", native_android:true, available, installed:Boolean(native), running:available,
    server:"Terma Android X11", mode:"native", managed:false,
    can_start:false, can_stop:false, can_install:false, xdmcp_available:Boolean(androidXdmcpBinding()),
    reason_code:available ? "xserver_ready" : native ? "android_x11_open_required" : "xserver_unavailable",
    reason_params:{}
  };
}

/** A native-owned, per-SSH lease. No path or display cookie comes from an HTTP request. */
export function androidX11Authorization(mode: string, native = binding()) {
  if (!isAndroidDistribution() || !native || !["trusted", "untrusted"].includes(mode))
    throw new Error("Android X11 is unavailable");
  const release = (lease: string) => {
    try { native.release(lease); }
    catch { process.emitWarning("Failed to close Android X11 authorization", {code:"ANDROID_X11_CLEANUP"}); }
  };
  const bytes = native.authorize(mode);
  let stage = "frame";
  let id = "";
  let cookie: Buffer | undefined;
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length < 55 || bytes.length > 160)
      throw new Error("Invalid Android X11 authorization");
    stage = "descriptor";
    id = bytes.subarray(0, 36).toString("ascii");
    const length = bytes[37];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
        || bytes[36] !== (mode === "trusted" ? 1 : 0) || length < 1
        || bytes.length !== 38 + length + 16) throw new Error("Invalid Android X11 authorization");
    stage = "endpoint";
    const socket = bytes.subarray(38, 38 + length).toString("utf8");
    // Only a native-owned UUID session may supply an endpoint. HTTP never supplies a path.
    const cache = path.join(path.dirname(String(process.env.HOME || "")), "cache");
    if (!path.isAbsolute(cache)) throw new Error("Invalid Android X11 endpoint");
    const parent = path.dirname(socket);
    const session = path.dirname(parent);
    const name = path.basename(session);
    const root = path.join(fs.realpathSync(cache), name);
    const uid = process.getuid?.();
    const sessionStat = fs.lstatSync(session);
    const parentStat = fs.lstatSync(parent);
    const stat = fs.lstatSync(socket);
    // Android Context and Node may use /data/user/0 and /data/data aliases above cache.
    // Below cache, reject every link, traversal spelling, extra component and wrong owner.
    if (!/^x11-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)
        || socket !== path.join(session, "run", "client.sock")
        || !Buffer.from(socket, "utf8").equals(bytes.subarray(38, 38 + length))
        || fs.realpathSync(session) !== root || fs.realpathSync(parent) !== path.join(root, "run")
        || fs.realpathSync(socket) !== path.join(root, "run", "client.sock")
        || !sessionStat.isDirectory() || !parentStat.isDirectory() || !stat.isSocket()
        || uid === undefined || [sessionStat, parentStat, stat].some(value =>
          value.uid !== uid || (value.mode & 0o077) !== 0)) throw new Error("Invalid Android X11 endpoint");
    cookie = Buffer.from(bytes.subarray(38 + length));
    const controller = new AbortController();
    let closed = false;
    const dispose = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      cookie!.fill(0);
      try { release(id); } finally { controller.abort(); }
    };
    const timer = setInterval(() => {
      try { if (!native.active(id)) dispose(); } catch { dispose(); }
    }, 200);
    timer.unref();
    return {socket_path:socket, display: ":91", display_number:91, screen:0, mode,
      cookie, signal:controller.signal, dispose};
  } catch (error) {
    process.emitWarning("Android X11 authorization validation failed (" + stage + ")", {code:"ANDROID_X11_AUTHORIZATION"});
    cookie?.fill(0);
    if (id) release(id);
    throw error;
  } finally { if (Buffer.isBuffer(bytes)) bytes.fill(0); }
}

/** The same descriptor, private-path and revocation checks apply to an exclusive native grant. */
export function androidXdmcpAuthorization(id: string, native = androidXdmcpBinding()) {
  if (!native || !/^[0-9a-f-]{36}$/.test(id)) throw Error("Android XDMCP is unavailable");
  return androidX11Authorization("trusted", {
    available:() => false,
    authorize:() => native.authorizeXdmcp(id),
    active:lease => native.active(lease),
    release:lease => native.release(lease)
  });
}
