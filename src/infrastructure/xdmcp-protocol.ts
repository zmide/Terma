/** X.Org libXdmcp wire format; no host, socket, credentials or retry policy lives here. */
export const XDMCP_MAX_PACKET_BYTES = 8192;
const MIT_COOKIE = Buffer.from("MIT-MAGIC-COOKIE-1", "ascii");

export type XdmcpResponse =
  | {kind:"willing"; authentication:Buffer; hostname:Buffer; status:Buffer}
  | {kind:"unwilling"; hostname:Buffer; status:Buffer}
  | {kind:"accept"; sessionId:number; authentication:Buffer; authenticationData:Buffer;
      authorization:Buffer; cookie:Buffer}
  | {kind:"decline"; status:Buffer; authentication:Buffer; authenticationData:Buffer}
  | {kind:"refuse"; sessionId:number}
  | {kind:"failed"; sessionId:number; status:Buffer}
  | {kind:"alive"; running:boolean; sessionId:number};

class Reader {
  private offset = 6;
  constructor(private readonly packet: Buffer) {}
  private take(length: number): Buffer {
    if (this.offset + length > this.packet.length) throw Error("XDMCP_INVALID_PACKET");
    const bytes = this.packet.subarray(this.offset, this.offset + length);
    this.offset += length;
    return bytes;
  }
  byte() {return this.take(1)[0];}
  word() {return this.take(2).readUInt16BE();}
  cardinal() {return this.take(4).readUInt32BE();}
  array() {return Buffer.from(this.take(this.word()));}
  end() {if (this.offset !== this.packet.length) throw Error("XDMCP_INVALID_PACKET");}
}

/** Every field must fit the declared datagram exactly. Never retain the caller's backing buffer. */
export function readXdmcpResponse(packet: Buffer): XdmcpResponse {
  if (!Buffer.isBuffer(packet) || packet.length < 6 || packet.length > XDMCP_MAX_PACKET_BYTES
      || packet.readUInt16BE(0) !== 1 || packet.readUInt16BE(4) !== packet.length - 6)
    throw Error("XDMCP_INVALID_PACKET");
  const reader = new Reader(packet);
  let response: XdmcpResponse;
  switch (packet.readUInt16BE(2)) {
    case 5: response = {kind:"willing", authentication:reader.array(),
      hostname:reader.array(), status:reader.array()}; break;
    case 6: response = {kind:"unwilling", hostname:reader.array(), status:reader.array()}; break;
    case 8: response = {kind:"accept", sessionId:reader.cardinal(), authentication:reader.array(),
      authenticationData:reader.array(), authorization:reader.array(), cookie:reader.array()}; break;
    case 9: response = {kind:"decline", status:reader.array(), authentication:reader.array(),
      authenticationData:reader.array()}; break;
    case 11: response = {kind:"refuse", sessionId:reader.cardinal()}; break;
    case 12: response = {kind:"failed", sessionId:reader.cardinal(), status:reader.array()}; break;
    case 14: {
      const running = reader.byte();
      if (running > 1) throw Error("XDMCP_INVALID_PACKET");
      response = {kind:"alive", running:running === 1, sessionId:reader.cardinal()};
      break;
    }
    default: throw Error("XDMCP_UNEXPECTED_PACKET");
  }
  try {reader.end();} catch (error) {
    if (response.kind === "accept") response.cookie.fill(0);
    throw error;
  }
  return response;
}

function word(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw Error("XDMCP_INVALID_NUMBER");
  const bytes = Buffer.alloc(2); bytes.writeUInt16BE(value); return bytes;
}
function cardinal(value: number): Buffer {
  if (!Number.isInteger(value) || value < 1 || value > 0xffffffff) throw Error("XDMCP_INVALID_NUMBER");
  const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes;
}
function array(value: Buffer): Buffer {return Buffer.concat([word(value.length), value]);}
function packet(opcode: number, fields: Buffer[]): Buffer {
  const body = Buffer.concat(fields);
  if (body.length + 6 > XDMCP_MAX_PACKET_BYTES) throw Error("XDMCP_INVALID_PACKET");
  return Buffer.concat([word(1), word(opcode), word(body.length), body]);
}
export function xdmcpQueryPacket(): Buffer {return packet(2, [Buffer.from([0])]);}

/** Only advertises the SSH host's loopback display; it cannot expose the phone's network interfaces. */
export function xdmcpLoopbackRequest(display: number): Buffer {
  return packet(7, [word(display), Buffer.from([1]), word(0), Buffer.from([1]),
    array(Buffer.from([127, 0, 0, 1])), array(Buffer.alloc(0)), array(Buffer.alloc(0)),
    Buffer.from([1]), array(MIT_COOKIE), array(Buffer.from("Terma", "ascii"))]);
}
export function xdmcpManagePacket(display: number, sessionId: number): Buffer {
  return packet(10, [cardinal(sessionId), word(display), array(Buffer.from("Terma", "ascii"))]);
}
export function xdmcpKeepAlivePacket(display: number, sessionId: number): Buffer {
  return packet(13, [word(display), cardinal(sessionId)]);
}

/** No unauthenticated X11 fallback, alternative authentication or empty-cookie sessions. */
export function requireXdmcpCookie(response: Extract<XdmcpResponse, {kind:"accept"}>): Buffer {
  if (!response.sessionId || response.authentication.length || response.authenticationData.length
      || !response.authorization.equals(MIT_COOKIE) || response.cookie.length !== 16)
    throw Error("XDMCP_AUTHORIZATION_UNSUPPORTED");
  return Buffer.from(response.cookie);
}
