import {randomInt} from "node:crypto";
import {EventEmitter} from "node:events";
import {createBuiltinX11ChannelOwner, type X11Authorization} from "../infrastructure/x11-forward-channel";
import {XdmcpSshRelay, type SshClient, type Channel} from "../infrastructure/xdmcp-ssh-relay";
import {XdmcpNegotiation} from "./xdmcp-negotiation";

interface ForwardInfo {destIP: string; destPort: number; srcIP: string; srcPort: number;}
interface SessionClient extends EventEmitter, SshClient {
  forwardIn(host: string, port: number, callback: (error?: Error, actual?: number) => void): void;
  unforwardIn(host: string, port: number, callback: (error?: Error) => void): void;
  end(): void;
  destroy(): void;
}

/**
 * Internal transport for one already-authenticated, dedicated SSH connection.
 * The caller retains authentication/host trust; this owner ends the connection.
 * Nothing listens on Android TCP. Query and the return display stay on the SSH host.
 */
export class XdmcpSshSession extends EventEmitter {
  private started = false;
  private closed = false;
  private bound = 0;
  private attempted = 0;
  private readonly first = randomInt(100);
  private timer: NodeJS.Timeout | undefined;
  private relay: XdmcpSshRelay | undefined;
  private negotiation: XdmcpNegotiation | undefined;
  private display: ReturnType<typeof createBuiltinX11ChannelOwner> | undefined;
  private primary = false;
  constructor(private readonly client: SessionClient, private readonly port: number,
      private readonly authorization: X11Authorization) {
    super();
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error("XDMCP_INVALID_PORT");
    if (!Buffer.isBuffer(authorization.cookie) || authorization.cookie.length !== 16
        || authorization.screen !== 0) throw Error("XDMCP_INVALID_AUTHORIZATION");
  }
  get phase() {return this.closed ? "closed" : this.negotiation?.phase || "starting";}
  start(): void {
    if (this.started || this.closed) throw Error("XDMCP_ALREADY_STARTED");
    this.started = true;
    this.client.on("tcp connection", this.accept);
    this.client.once("close", this.disconnected);
    this.client.on("error", this.disconnected);
    this.authorization.signal?.addEventListener("abort", this.cancelled, {once:true});
    if (this.authorization.signal?.aborted) {this.close("XDMCP_DISPLAY_ENDED"); return;}
    this.listen();
  }
  close(reason = "XDMCP_STOPPED"): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.authorization.signal?.removeEventListener("abort", this.cancelled);
    this.client.removeListener("tcp connection", this.accept);
    this.client.removeListener("close", this.disconnected);
    // Keep the error listener until close: a pending SSH callback may still fail.
    this.client.once("close", () => this.client.removeListener("error", this.disconnected));
    this.negotiation?.close(reason);
    this.relay?.close();
    try {this.display ? this.display.close() : this.authorization.dispose?.();}
    catch {reason = "XDMCP_CLEANUP_FAILED";}
    finally {
      if (this.bound) {
        try {this.client.unforwardIn("127.0.0.1", this.bound, () => {});}
        catch { /* Closing the dedicated connection also removes its remote listener. */ }
      }
      this.client.end();
      this.client.destroy();
    }
    this.emit("ended", reason);
  }
  private readonly cancelled = () => this.close("XDMCP_DISPLAY_ENDED");
  private readonly disconnected = () => this.close("XDMCP_SSH_ENDED");
  private readonly accept = (info: ForwardInfo, accept: () => Channel, reject: () => void) => {
    if (this.closed || !this.display || info.destIP !== "127.0.0.1" || info.destPort !== this.bound
        || info.srcIP !== "127.0.0.1" || !Number.isSafeInteger(info.srcPort)
        || info.srcPort < 1 || info.srcPort > 65535) {reject(); return;}
    this.display.accept(accept, reject);
  };
  private listen(): void {
    if (this.closed) return;
    if (this.attempted >= 8) {this.close("XDMCP_DISPLAY_UNAVAILABLE"); return;}
    const port = 6100 + ((this.first + this.attempted++) % 100);
    this.timer = setTimeout(() => this.close("XDMCP_DISPLAY_TIMEOUT"), 8000);
    this.timer.unref();
    try {
      this.client.forwardIn("127.0.0.1", port, (error, actual) => {
        if (this.closed) return; // Dedicated SSH destruction owns late listener cleanup.
        clearTimeout(this.timer);
        if (error) {this.listen(); return;}
        this.bound = port;
        if (actual !== port) {this.close("XDMCP_DISPLAY_UNAVAILABLE"); return;}
        this.begin();
      });
    } catch {this.close("XDMCP_DISPLAY_UNAVAILABLE");}
  }
  private begin(): void {
    const relay = this.relay = new XdmcpSshRelay(this.client, this.port, this.bound);
    const negotiation = this.negotiation = new XdmcpNegotiation(this.bound - 6000, {
      send:packet => relay.send(packet),
      authorize:cookie => {
        this.display = createBuiltinX11ChannelOwner(this.authorization, cookie, () => {
          if (this.closed || this.primary) return undefined;
          this.primary = true;
          negotiation.connected();
          try {this.emit("connected");}
          catch {this.close("XDMCP_CONSUMER_FAILED");}
          return () => this.close("XDMCP_SESSION_ENDED");
        });
      },
      // The negotiation's ended callback supplies the reason and owns all cleanup.
      close:() => undefined
    }, reason => this.close(reason));
    relay.once("ready", () => negotiation.start());
    relay.on("packet", packet => negotiation.receive(packet));
    relay.once("ended", reason => this.close(reason));
    relay.start();
  }
}
