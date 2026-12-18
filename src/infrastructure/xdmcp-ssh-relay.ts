import {EventEmitter} from "node:events";
import type {Duplex} from "node:stream";
import {XDMCP_MAX_PACKET_BYTES} from "./xdmcp-protocol";
const {buildRemotePosixCommand} = require("../remote-posix");
const {shellQuote} = require("../sftp-encoding");

// Isolated Python uses only the standard library. No install, root, file or public UDP listener.
const RELAY = String.raw`import os, selectors, socket, struct, sys, time
MAX_PACKET = 8192
LIMIT = 65536
port = int(sys.argv[1])
if not 1 <= port <= 65535:
    raise ValueError("port")
if len(sys.argv) == 3:
    display_port = int(sys.argv[2])
    if not 6100 <= display_port <= 6199 or not sys.platform.startswith("linux"):
        raise ValueError("loopback display unavailable")
    listeners = []
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        with open(table, "r", encoding="ascii") as records:
            next(records)
            for line in records:
                fields = line.split()
                address, value = fields[1].split(":")
                if fields[3] == "0A" and int(value, 16) == display_port:
                    listeners.append(address)
                    if len(listeners) > 1:
                        raise ValueError("loopback display unavailable")
    # Reject GatewayPorts=yes (wildcard), extra interfaces, IPv6 and missing listeners.
    if listeners != ["0100007F"]:
        raise ValueError("loopback display unavailable")
udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
udp.connect(("127.0.0.1", port))
udp.setblocking(False)
os.set_blocking(0, False)
os.set_blocking(1, False)
selector = selectors.DefaultSelector()
selector.register(0, selectors.EVENT_READ, "input")
selector.register(udp, selectors.EVENT_READ, "udp")
pending = bytearray(b"TERMA_XDMCP_V1\n")
incoming = bytearray()
output_registered = False
started = time.monotonic()
try:
    while time.monotonic() - started < 86400:
        if pending and not output_registered:
            selector.register(1, selectors.EVENT_WRITE, "output")
            output_registered = True
        for key, _ in selector.select(1):
            if key.data == "output":
                try:
                    count = os.write(1, pending)
                except BlockingIOError:
                    continue
                del pending[:count]
                if not pending:
                    selector.unregister(1)
                    output_registered = False
            elif key.data == "input":
                chunk = os.read(0, MAX_PACKET + 2)
                if not chunk:
                    if incoming:
                        raise ValueError("incomplete frame")
                    sys.exit(0)
                incoming.extend(chunk)
                while len(incoming) >= 2:
                    length = struct.unpack_from("!H", incoming)[0]
                    if length < 6 or length > MAX_PACKET:
                        raise ValueError("frame")
                    if len(incoming) < length + 2:
                        break
                    packet = bytes(incoming[2:length + 2])
                    del incoming[:length + 2]
                    version, opcode, payload = struct.unpack_from("!HHH", packet)
                    if version != 1 or opcode not in (2, 7, 10, 13) or payload != length - 6:
                        raise ValueError("request")
                    udp.send(packet)
            else:
                packet = udp.recv(MAX_PACKET + 1)
                if not 6 <= len(packet) <= MAX_PACKET:
                    raise ValueError("datagram")
                if len(pending) + len(packet) + 2 > LIMIT:
                    raise ValueError("output bound")
                pending.extend(struct.pack("!H", len(packet)))
                pending.extend(packet)
finally:
    selector.close()
    udp.close()
`;

export function xdmcpRelayCommand(port: number, displayPort?: number): string {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error("XDMCP_INVALID_PORT");
  if (displayPort !== undefined && (!Number.isSafeInteger(displayPort) || displayPort < 6100 || displayPort > 6199))
    throw Error("XDMCP_INVALID_DISPLAY");
  return buildRemotePosixCommand(`exec python3 -I -u -c ${shellQuote(RELAY)} ${port}` +
    (displayPort === undefined ? "" : ` ${displayPort}`));
}

export type Channel = Duplex & {close(): void; stderr: Duplex};
export interface SshClient {
  exec(command: string, callback: (error: Error | undefined, channel: Channel) => void): void;
}
const MAGIC = Buffer.from("TERMA_XDMCP_V1\n", "ascii");

/** One owned SSH exec channel; incoming UDP is framed and bounded before negotiation sees it. */
export class XdmcpSshRelay extends EventEmitter {
  private channel: Channel | undefined;
  private closed = false;
  private ready = false;
  private buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | undefined;
  private outputBytes = 0;
  private diagnosticBytes = 0;
  constructor(private readonly client: SshClient, private readonly port: number,
      private readonly displayPort?: number) {
    super();
    xdmcpRelayCommand(port, displayPort);
  }
  start(): void {
    if (this.timer || this.channel || this.closed) throw Error("XDMCP_ALREADY_STARTED");
    this.timer = setTimeout(() => this.close("XDMCP_RELAY_TIMEOUT"), 8000);
    this.timer.unref();
    try {
      this.client.exec(xdmcpRelayCommand(this.port, this.displayPort), (error, channel) => {
        if (error) {this.close("XDMCP_RELAY_UNAVAILABLE"); return;}
        channel.once("error", () => this.close("XDMCP_RELAY_FAILED"));
        channel.stderr.once("error", () => this.close("XDMCP_RELAY_FAILED"));
        if (this.closed) {channel.close(); channel.destroy(); return;}
        this.channel = channel;
        channel.on("data", (bytes: Buffer) => this.read(bytes));
        channel.once("close", () => this.close("XDMCP_RELAY_ENDED"));
        channel.stderr.on("data", (bytes: Buffer) => {
          this.diagnosticBytes += bytes.length;
          if (this.diagnosticBytes > 4096) this.close("XDMCP_RELAY_FAILED");
        });
      });
    } catch {this.close("XDMCP_RELAY_UNAVAILABLE");}
  }
  send(packet: Buffer): void {
    if (!this.ready || this.closed || !this.channel) throw Error("XDMCP_RELAY_UNAVAILABLE");
    if (!Buffer.isBuffer(packet) || packet.length < 6 || packet.length > XDMCP_MAX_PACKET_BYTES
        || packet.readUInt16BE(0) !== 1 || packet.readUInt16BE(4) !== packet.length - 6 ||
        ![2, 7, 10, 13].includes(packet.readUInt16BE(2))) throw Error("XDMCP_INVALID_PACKET");
    const size = Buffer.alloc(2); size.writeUInt16BE(packet.length);
    const framed = Buffer.concat([size, packet]);
    if (this.outputBytes + framed.length > 65536) {this.close("XDMCP_RELAY_BACKPRESSURE"); return;}
    this.outputBytes += framed.length;
    this.channel.write(framed, () => {this.outputBytes -= framed.length;});
  }
  close(reason = "XDMCP_STOPPED"): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.buffer.fill(0); this.buffer = Buffer.alloc(0);
    try {this.channel?.close();}
    catch {reason = "XDMCP_RELAY_CLEANUP_FAILED";}
    finally {this.channel?.destroy();}
    this.emit("ended", reason);
  }
  private read(bytes: Buffer): void {
    if (this.closed) return;
    if (!Buffer.isBuffer(bytes) || bytes.length > 65536) {this.close("XDMCP_RELAY_FRAME"); return;}
    const previous = this.buffer;
    this.buffer = Buffer.concat([previous, bytes]);
    previous.fill(0);
    if (!this.ready) {
      if (this.buffer.length < MAGIC.length) return;
      if (!this.buffer.subarray(0, MAGIC.length).equals(MAGIC)) {this.close("XDMCP_RELAY_FRAME"); return;}
      this.buffer = this.buffer.subarray(MAGIC.length);
      this.ready = true;
      clearTimeout(this.timer);
      try {this.emit("ready");}
      catch {this.close("XDMCP_RELAY_CONSUMER_FAILED"); return;}
    }
    while (!this.closed && this.buffer.length >= 2) {
      const size = this.buffer.readUInt16BE(0);
      if (size < 6 || size > XDMCP_MAX_PACKET_BYTES) {this.close("XDMCP_RELAY_FRAME"); return;}
      if (this.buffer.length < size + 2) break;
      const consumed = this.buffer.subarray(0, size + 2);
      const packet = Buffer.from(consumed.subarray(2));
      this.buffer = this.buffer.subarray(size + 2);
      consumed.fill(0);
      try {this.emit("packet", packet);}
      catch {this.close("XDMCP_RELAY_CONSUMER_FAILED");}
      finally {packet.fill(0);}
    }
    if (this.buffer.length > XDMCP_MAX_PACKET_BYTES + 2) this.close("XDMCP_RELAY_FRAME");
  }
}
