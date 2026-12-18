import type {IncomingMessage} from "node:http";
import type {Socket} from "node:net";
import {createTerminalAuthentication} from "./terminal-authentication-service";
import {publicErrorBody, publicErrorDetails} from "../public-error";
const {WebSocketFrameParser, closeWebSocket, sendWebSocketFrame, validateWebSocketUpgrade, websocketAccept} = require("../websocket");

let owners = 0;
interface SshOperation {
  requestType: string;
  resultType: string;
  errorType: string;
  errorMessage: string;
  validate(message: Record<string, unknown>): boolean;
  perform(message: Record<string, unknown>, authentication: ReturnType<typeof createTerminalAuthentication>,
    progress: (value: unknown) => void): Promise<unknown>;
}
/** Called after the shared Host, Origin and session authentication checks. */
export function handleSshOperationUpgrade(req: IncomingMessage, socket: Socket, operation: SshOperation) {
  if (owners >= 32) return socket.destroy();
  const key = validateWebSocketUpgrade(req);
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${websocketAccept(key)}`, "", ""].join("\r\n"));
  socket.setNoDelay(true);
  owners++;
  let closed = false, started = false;
  const emit = (value: unknown) => {
    if (socket.writableLength > 1024 * 1024) {dispose(); socket.destroy(); return;}
    sendWebSocketFrame(socket, JSON.stringify(value));
  };
  const authentication = createTerminalAuthentication(emit);
  const initialTimeout = setTimeout(() => {dispose(); closeWebSocket(socket, 1008);}, 10_000);
  const lifetime = setTimeout(() => {dispose(); closeWebSocket(socket, 1008);}, 20 * 60_000);
  initialTimeout.unref?.(); lifetime.unref?.();
  function dispose() {
    if (closed) return;
    closed = true; owners--;
    clearTimeout(initialTimeout); clearTimeout(lifetime);
    authentication.dispose();
  }
  async function connect(message: Record<string, unknown>) {
    try {
      const result = await operation.perform(message, authentication, emit);
      if (!closed) emit({type:operation.resultType, result});
    } catch (error) {
      if (!closed) {
        const details = publicErrorDetails(error);
        // SSH output and credentials never become WebSocket error text.
        emit({type:operation.errorType, ...publicErrorBody(details.code, operation.errorMessage, details.params)});
      }
    } finally {
      // The domain operation detaches its signal when committing a live session.
      // Closing an unfinished owner aborts only its own attempt.
      dispose(); closeWebSocket(socket);
    }
  }
  const parser = new WebSocketFrameParser({maxFrameSize:65536, maxMessageSize:65536});
  socket.on("data", chunk => {
    try {
      parser.push(chunk, (opcode: number, payload: Buffer) => {
        if (closed) return;
        if (opcode === 8) {dispose(); closeWebSocket(socket); return;}
        if (opcode === 9) {sendWebSocketFrame(socket, payload, 10); return;}
        if (opcode === 10) return;
        if (opcode !== 1) throw new Error("Invalid SSH operation message");
        const message = JSON.parse(payload.toString("utf8"));
        if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid message");
        if (!started) {
          if (message.type !== operation.requestType || !operation.validate(message)) throw new Error("Invalid operation");
          started = true; clearTimeout(initialTimeout);
          void connect(message);
        } else if (message.type === "terminal-auth-reply" || message.type === "terminal-host-trust-reply") {
          authentication.reply(message);
        } else throw new Error("Invalid authentication reply");
      });
    } catch {dispose(); closeWebSocket(socket, 1008);}
  });
  socket.on("end", () => {dispose(); socket.destroy();});
  socket.on("close", dispose); socket.on("error", dispose);
}
