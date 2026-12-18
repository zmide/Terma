import {isAndroidDistribution} from "./infrastructure/distribution-policy";
import {isAndroidLocalRequest} from "./infrastructure/android-local-request";
import {createAndroidLocalTerminals, type AndroidPtyBinding} from "./services/android-local-terminal-service";
import type {IncomingMessage} from "node:http";
import type {Socket} from "node:net";
const {WebSocketFrameParser, closeWebSocket, sendWebSocketFrame, validateWebSocketUpgrade, websocketAccept} = require("./websocket");

let owners = 0;
/** Called only after the common Host, Origin and authentication gates. */
export function handleAndroidLocalTerminalUpgrade(req: IncomingMessage, socket: Socket) {
  if (!isAndroidDistribution() || owners >= 4 || !isAndroidLocalRequest(req)) return socket.destroy();
  // Unlike remote SSH, local process access never accepts a configured relay origin.
  const native = (process as unknown as {_linkedBinding(name: string): AndroidPtyBinding})._linkedBinding("terma_pty");
  const key = validateWebSocketUpgrade(req);
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${websocketAccept(key)}`, "", ""].join("\r\n"));
  socket.setNoDelay(true);
  owners++;
  let closed = false;
  const emit = (value: unknown) => {
    if (socket.writableLength > 1024 * 1024) {dispose(); socket.destroy(); return;}
    sendWebSocketFrame(socket, JSON.stringify(value));
  };
  const terminals = createAndroidLocalTerminals(native, event => emit({event}));
  function dispose() {
    if (closed) return;
    closed = true; owners--; terminals.dispose();
  }
  const parser = new WebSocketFrameParser({maxFrameSize:262144, maxMessageSize:262144});
  socket.on("data", chunk => {
    try {
      parser.push(chunk, (opcode: number, payload: Buffer) => {
        if (closed) return;
        if (opcode === 8) {dispose(); closeWebSocket(socket); return;}
        if (opcode === 9) {sendWebSocketFrame(socket, payload, 10); return;}
        if (opcode !== 1) throw new Error("LOCAL_TERMINAL_INVALID");
        const message = JSON.parse(payload.toString("utf8"));
        if (!Number.isSafeInteger(message.request) || message.request < 1 || !message.value
          || typeof message.value !== "object" || Array.isArray(message.value)) throw new Error("LOCAL_TERMINAL_INVALID");
        try {emit({request:message.request, result:terminals.request(message.action, message.value)});}
        catch (error) {
          const code = error instanceof Error ? error.message : "";
          emit({request:message.request, error:/^LOCAL_TERMINAL_(INVALID|NOT_FOUND)$/.test(code) ? code : "LOCAL_TERMINAL_FAILED"});
        }
      });
    } catch {dispose(); closeWebSocket(socket, 1008, "LOCAL_TERMINAL_INVALID");}
  });
  socket.on("end", () => {dispose(); socket.destroy();});
  socket.on("close", dispose); socket.on("error", dispose);
}
