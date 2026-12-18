import {randomBytes, timingSafeEqual} from "node:crypto";
import type {EventEmitter} from "node:events";
import {createConnection, type Socket} from "node:net";
import type {Duplex} from "node:stream";

export interface X11Authorization {
  screen: number;
  cookie: Buffer;
  socket_path?: string;
  host?: string;
  port?: number;
  signal?: AbortSignal;
  dispose?(): void;
}
type Channel = Duplex & {close(): void};
const HANDSHAKE_BYTES = 48;
const HANDSHAKE_TIMEOUT = 10_000;
const MAX_CHANNELS = 32;
const PROTOCOL = Buffer.from("MIT-MAGIC-COOKIE-1", "ascii");

/** One SSH connection owns its substitute cookie, channels and cleanup. */
export function attachBuiltinX11Forwarding(client: EventEmitter, authorization: X11Authorization) {
  const remoteCookie = randomBytes(16);
  let owner: ReturnType<typeof createBuiltinX11ChannelOwner>;
  try {owner = createBuiltinX11ChannelOwner(authorization, remoteCookie);}
  catch (error) {remoteCookie.fill(0); throw error;}
  const handler = (_info: unknown, accept: () => Channel, reject: () => void) => owner.accept(accept, reject);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    authorization.signal?.removeEventListener("abort", close);
    client.removeListener("x11", handler);
    client.removeListener("close", close);
    owner.close();
    remoteCookie.fill(0);
  };
  client.on("x11", handler);
  client.once("close", close);
  authorization.signal?.addEventListener("abort", close, {once:true});
  if (authorization.signal?.aborted) close();
  return {options:{screen:authorization.screen, cookie:remoteCookie}, close};
}

/** Shared SSH-X11/XDMCP gate. Only authenticated channels reach the private display. */
export function createBuiltinX11ChannelOwner(authorization: X11Authorization, substituteCookie: Buffer,
    authenticated?: () => (() => void) | undefined) {
  if (!Buffer.isBuffer(authorization.cookie) || authorization.cookie.length !== 16
      || !Buffer.isBuffer(substituteCookie) || substituteCookie.length !== 16
      || !Number.isInteger(authorization.screen) || authorization.screen < 0
      || authorization.screen > 0xffffffff) throw new Error("X11 authorization is invalid");
  if (authorization.signal?.aborted) {
    authorization.dispose?.();
    throw new Error("X11 authorization has ended");
  }
  const cookie = Buffer.from(authorization.cookie);
  const remoteCookie = Buffer.from(substituteCookie);
  const active = new Set<() => void>();
  let closed = false;
  const acceptChannel = (accept: () => Channel, reject: () => void) => {
    if (closed || active.size >= MAX_CHANNELS) {reject(); return;}
    let channel: Channel;
    try {channel = accept();} catch {reject(); return;}
    openBuiltinX11Channel(channel, authorization, remoteCookie, cookie, active, authenticated);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    authorization.signal?.removeEventListener("abort", close);
    for (const dispose of [...active]) dispose();
    cookie.fill(0);
    remoteCookie.fill(0);
    authorization.dispose?.();
  };
  authorization.signal?.addEventListener("abort", close, {once:true});
  if (authorization.signal?.aborted) close();
  return {accept:acceptChannel, close};
}

/** Authenticate before touching the local display; never buffer an unbounded first packet. */
function openBuiltinX11Channel(channel: Channel, authorization: X11Authorization,
    remoteCookie: Buffer, cookie: Buffer, active: Set<() => void>,
    authenticated?: () => (() => void) | undefined): void {
  const header = Buffer.alloc(HANDSHAKE_BYTES);
  const reply = Buffer.alloc(8);
  let count = 0;
  let replyCount = 0;
  let little = false;
  let ended: (() => void) | undefined;
  let disposed = false;
  let socket: Socket | undefined;
  const timer = setTimeout(() => dispose(), HANDSHAKE_TIMEOUT);
  timer.unref();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    active.delete(dispose);
    channel.removeListener("data", onData);
    channel.unpipe();
    socket?.unpipe();
    socket?.destroy();
    header.fill(0);
    reply.fill(0);
    channel.close();
    channel.destroy();
    ended?.();
  };
  active.add(dispose);
  channel.once("close", dispose);
  channel.once("error", dispose);
  channel.once("end", () => {if (!socket) dispose();});
  const onData = (chunk: Buffer) => {
    if (disposed) return;
    const copied = Math.min(chunk.length, HANDSHAKE_BYTES - count);
    chunk.copy(header, count, 0, copied);
    count += copied;
    if (count < 12) return;
    if (!validHeader(header) || (count === HANDSHAKE_BYTES &&
        (!header.subarray(12, 30).equals(PROTOCOL) ||
         !timingSafeEqual(header.subarray(32, 48), remoteCookie)))) {dispose(); return;}
    if (count < HANDSHAKE_BYTES) return;
    channel.removeListener("data", onData);
    channel.pause();
    little = header[0] === 0x6c;
    cookie.copy(header, 32);
    try {
      socket = createConnection(authorization.socket_path
        ? {path:authorization.socket_path}
        : {host:authorization.host, port:authorization.port!});
    } catch {dispose(); return;}
    const local = socket;
    if (authenticated) local.on("data", onReply);
    local.once("error", dispose);
    local.once("close", dispose);
    local.once("connect", () => {
      if (disposed) return;
      if (!authenticated) clearTimeout(timer);
      local.write(header, () => header.fill(0));
      const writable = local.write(chunk.subarray(copied));
      local.pipe(channel);
      const forward = () => {if (!disposed) channel.pipe(local);};
      if (writable) forward(); else local.once("drain", forward);
    });
  };
  const onReply = (chunk: Buffer) => {
    const copied = Math.min(chunk.length, reply.length - replyCount);
    chunk.copy(reply, replyCount, 0, copied);
    replyCount += copied;
    if (replyCount < reply.length) return;
    socket?.removeListener("data", onReply);
    const read = (offset: number) => little ? reply.readUInt16LE(offset) : reply.readUInt16BE(offset);
    if (reply[0] !== 1 || read(2) !== 11 || read(4) !== 0 || read(6) < 8) {dispose(); return;}
    clearTimeout(timer);
    reply.fill(0);
    try {
      const finished = authenticated?.();
      if (disposed) finished?.(); else ended = finished;
    }
    catch {dispose();}
  };
  channel.on("data", onData);
}

function validHeader(header: Buffer): boolean {
  const little = header[0] === 0x6c;
  if (!little && header[0] !== 0x42) return false;
  const read = (offset: number) => little ? header.readUInt16LE(offset) : header.readUInt16BE(offset);
  return read(2) === 11 && read(4) === 0 && read(6) === PROTOCOL.length && read(8) === 16;
}
