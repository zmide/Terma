import {timingSafeEqual} from "node:crypto";
import {readXdmcpResponse, requireXdmcpCookie, xdmcpKeepAlivePacket,
  xdmcpLoopbackRequest, xdmcpManagePacket, xdmcpQueryPacket} from "../infrastructure/xdmcp-protocol";

export type XdmcpPhase = "query" | "request" | "manage" | "running" | "closed";
interface XdmcpChannel {
  send(packet: Buffer): void;
  authorize(cookie: Buffer): void;
  close(): void;
}

/**
 * One explicit session, with bounded negotiation. The owner supplies a transport
 * already confined to its SSH host, and calls connected only after X11 authentication.
 */
export class XdmcpNegotiation {
  private phaseValue: XdmcpPhase = "query";
  private sessionId = 0;
  private cookie: Buffer | undefined;
  private timer: NodeJS.Timeout | undefined;
  private attempts = 0;
  private awaitingAlive = false;
  private started = false;
  private received = 0;
  constructor(private readonly display: number, private readonly channel: XdmcpChannel,
      private readonly ended: (reason: string) => void,
      private readonly interval = 2000, private readonly dormancy = 60_000) {
    // Validate before the first transport effect.
    xdmcpLoopbackRequest(display);
    if (!Number.isSafeInteger(interval) || interval < 10 || interval > 10_000 ||
        !Number.isSafeInteger(dormancy) || dormancy < interval || dormancy > 300_000)
      throw Error("XDMCP_INVALID_TIMING");
  }
  get phase() {return this.phaseValue;}
  start(): void {
    if (this.started || this.phaseValue === "closed") throw Error("XDMCP_ALREADY_STARTED");
    this.started = true;
    this.transmit();
  }
  receive(packet: Buffer): void {
    if (!this.started || this.phaseValue === "closed") return;
    let response: ReturnType<typeof readXdmcpResponse> | undefined;
    try {
      if (++this.received > 4096) throw Error("XDMCP_PACKET_LIMIT");
      response = readXdmcpResponse(packet);
      if (response.kind === "unwilling" || response.kind === "decline") {
        this.close("XDMCP_DECLINED"); return;
      }
      if (this.phaseValue === "query" && response.kind === "willing") {
        if (response.authentication.length) throw Error("XDMCP_AUTHENTICATION_UNSUPPORTED");
        this.transition("request"); return;
      }
      if (response.kind === "accept") {
        const cookie = requireXdmcpCookie(response);
        try {
          if (this.phaseValue === "request") {
            this.sessionId = response.sessionId;
            this.cookie = Buffer.from(cookie);
            this.channel.authorize(cookie);
            this.transition("manage");
          } else if (["manage", "running"].includes(this.phaseValue) && this.cookie &&
              this.sessionId === response.sessionId && timingSafeEqual(cookie, this.cookie)) {
            // A duplicate ACCEPT may be a reply to our retransmitted REQUEST.
            if (this.phaseValue === "manage") this.channel.send(xdmcpManagePacket(this.display, this.sessionId));
          } else throw Error("XDMCP_SESSION_CHANGED");
        } finally {cookie.fill(0);}
        return;
      }
      if ((response.kind === "refuse" || response.kind === "failed") && response.sessionId === this.sessionId) {
        this.close("XDMCP_MANAGE_FAILED"); return;
      }
      if (this.phaseValue === "running" && this.awaitingAlive && response.kind === "alive") {
        if (!response.running || response.sessionId !== this.sessionId) {
          this.close("XDMCP_SESSION_ENDED"); return;
        }
        this.awaitingAlive = false;
        this.attempts = 0;
        this.schedule(this.dormancy);
        return;
      }
      // Old replies cannot create another session, install another cookie or reset a timeout.
      if (response.kind === "willing" || response.kind === "refuse" || response.kind === "failed") return;
      throw Error("XDMCP_UNEXPECTED_PACKET");
    } catch (error) {
      const code = error instanceof Error && /^XDMCP_[A-Z_]+$/.test(error.message)
        ? error.message : "XDMCP_TRANSPORT_FAILED";
      this.close(code);
    } finally {if (response?.kind === "accept") response.cookie.fill(0);}
  }
  connected(): void {
    if (this.phaseValue !== "manage") return;
    this.phaseValue = "running";
    this.attempts = 0;
    this.schedule(this.dormancy);
  }
  close(reason = "XDMCP_STOPPED"): void {
    if (this.phaseValue === "closed") return;
    this.phaseValue = "closed";
    clearTimeout(this.timer);
    this.cookie?.fill(0);
    this.cookie = undefined;
    try {this.channel.close();} catch {reason = "XDMCP_CLEANUP_FAILED";}
    this.ended(reason);
  }
  private transition(phase: XdmcpPhase): void {
    if (this.phaseValue === "closed") return;
    clearTimeout(this.timer);
    this.phaseValue = phase;
    this.attempts = 0;
    this.transmit();
  }
  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.transmit(), delay);
    this.timer.unref();
  }
  private transmit(): void {
    if (this.phaseValue === "closed") return;
    const phase = this.phaseValue;
    if (++this.attempts > 3) {this.close("XDMCP_TIMEOUT"); return;}
    try {
      const bytes = this.phaseValue === "query" ? xdmcpQueryPacket()
        : this.phaseValue === "request" ? xdmcpLoopbackRequest(this.display)
        : this.phaseValue === "manage" ? xdmcpManagePacket(this.display, this.sessionId)
        : xdmcpKeepAlivePacket(this.display, this.sessionId);
      this.awaitingAlive = this.phaseValue === "running";
      this.channel.send(bytes);
      if (this.phaseValue === phase) this.schedule(this.interval);
    } catch {this.close("XDMCP_TRANSPORT_FAILED");}
  }
}
