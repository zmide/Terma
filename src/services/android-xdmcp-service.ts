import {isAndroidDistribution} from "../infrastructure/distribution-policy";
import {androidXdmcpBinding, androidXdmcpAuthorization, type AndroidXdmcpBinding} from "../infrastructure/android-x11-authorization";
import {publicError} from "../public-error";
import {XdmcpSshSession} from "./xdmcp-ssh-session";
import type {createTerminalAuthentication} from "./terminal-authentication-service";
const {validateRemoteHost} = require("../remote-host");
const {connectSsh} = require("../ssh2-client");

interface Profile {id: number; name: string; protocol: string; host: string; port: number; options: Record<string, unknown>;}
interface Connection extends Record<string, unknown> {id: number; name: string; ssh_host: string; ssh_port: number; ssh_user: string;}
type Authentication = ReturnType<typeof createTerminalAuthentication>;
type Client = ConstructorParameters<typeof XdmcpSshSession>[0];
interface LaunchPort {
  native(): AndroidXdmcpBinding | null;
  connect(connection: Connection, options: Pick<Authentication, "authenticate" | "confirmHost" | "signal">): Promise<Client>;
  authorize: typeof androidXdmcpAuthorization;
  session(client: Client, port: number, authorization: ReturnType<typeof androidXdmcpAuthorization>): XdmcpSshSession;
}
const defaultPort: LaunchPort = {
  native:androidXdmcpBinding, connect:connectSsh, authorize:androidXdmcpAuthorization,
  session:(client, port, authorization) => new XdmcpSshSession(client, port, authorization)
};
const failure = (code: string, status = 409) => publicError(code, "Android XDMCP could not continue", {}, status);
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Saved metadata only. No credential, Cookie, path or native lease is returned to the page. */
function metadata(profile: Profile, connection: Connection) {
  const options = profile.options || {};
  let host: string, sshHost: string;
  try {host = validateRemoteHost(profile.host); sshHost = validateRemoteHost(connection.ssh_host);}
  catch {throw failure("ANDROID_XDMCP_INVALID", 400);}
  const validText = (value: unknown, max: number): value is string => typeof value === "string" &&
    Buffer.byteLength(value) <= max && !/[\0\r\n]/.test(value);
  if (profile.protocol !== "xdmcp" || !Number.isSafeInteger(profile.id) || profile.id < 1 ||
      !Number.isSafeInteger(connection.id) || connection.id < 1 ||
      Number(options.ssh_connection_id) !== connection.id ||
      host.toLowerCase() !== sshHost.toLowerCase() || Buffer.byteLength(host) > 253 || /[?#]/.test(host) ||
      !validText(profile.name, 1024) || !validText(connection.name, 1024) || !validText(connection.ssh_user, 1024) ||
      !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535 ||
      !Number.isInteger(connection.ssh_port) || connection.ssh_port < 1 || connection.ssh_port > 65535)
    throw failure("ANDROID_XDMCP_INVALID", 400);
  const width = options.width ?? 1440, height = options.height ?? 900, windowMode = options.window_mode ?? "resizable";
  // Bound framebuffer memory before any native request; never replace a saved choice silently.
  if ((options.mode ?? "query") !== "query" || typeof windowMode !== "string" ||
      !["resizable", "fixed", "fullscreen"].includes(windowMode) ||
      typeof width !== "number" || !Number.isInteger(width) || width < 640 || width > 8192 ||
      typeof height !== "number" || !Number.isInteger(height) || height < 480 || height > 8192 ||
      width * height > 16_777_216 || (options.local_address ?? "") !== "")
    throw failure("ANDROID_XDMCP_OPTIONS", 400);
  return JSON.stringify({profileId:profile.id, name:profile.name, host, port:profile.port,
    sshId:connection.id, sshName:connection.name, sshHost, sshPort:connection.ssh_port, username:connection.ssh_user,
    width, height, windowMode});
}

export async function launchAndroidXdmcp(profile: Profile, connection: Connection, authentication: Authentication,
    progress: (stage: "confirmation" | "authentication" | "display") => void, port = defaultPort) {
  if (!isAndroidDistribution()) throw failure("ANDROID_XDMCP_UNAVAILABLE", 503);
  if (authentication.signal.aborted) throw failure("ANDROID_XDMCP_CANCELLED");
  const source = metadata(profile, connection), native = port.native();
  if (!native) throw failure("ANDROID_XDMCP_UNAVAILABLE", 503);
  let id: string;
  try {id = native.requestXdmcp(source);}
  catch {throw failure("ANDROID_XDMCP_UNAVAILABLE", 503);}
  if (id === "busy") throw failure("ANDROID_XDMCP_BUSY");
  if (id === "foreground") throw failure("ANDROID_XDMCP_FOREGROUND");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
    throw failure("ANDROID_XDMCP_INVALID", 400);
  let client: Client | undefined, authorization: ReturnType<typeof androidXdmcpAuthorization> | undefined;
  let session: XdmcpSshSession | undefined, closed = false, committed = false;
  let poll: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  const close = (result: number) => {
    if (closed) return;
    closed = true;
    clearInterval(poll);
    authentication.signal.removeEventListener("abort", cancel);
    controller.abort();
    try {session?.close(); authorization?.dispose(); client?.end(); client?.destroy();}
    finally {
      try {native.finishXdmcp(id, result);}
      catch {process.emitWarning("Failed to close Android XDMCP", {code:"ANDROID_XDMCP_CLEANUP"});}
    }
  };
  const cancel = () => close(0);
  const check = () => {
    if (closed || controller.signal.aborted) throw failure("ANDROID_XDMCP_CANCELLED");
    let state: number;
    try {state = native.xdmcpStatus(id);}
    catch {close(2); throw failure("ANDROID_XDMCP_UNAVAILABLE", 503);}
    if (!Number.isInteger(state) || state < 0 || state > 4) {
      close(0); throw failure("ANDROID_XDMCP_CANCELLED");
    }
    return state;
  };
  authentication.signal.addEventListener("abort", cancel, {once:true});
  if (authentication.signal.aborted) cancel();
  // Native closure must abort even a pending keyboard-interactive or host-trust challenge.
  if (!closed) {
    poll = setInterval(() => {try {check();} catch {close(0);}}, 100);
    poll.unref();
  }
  try {
    check();
    progress("confirmation");
    const confirmationDeadline = Date.now() + 61_000;
    while (check() === 0) {
      if (Date.now() >= confirmationDeadline) throw failure("ANDROID_XDMCP_TIMEOUT");
      await wait(100);
    }
    if (check() !== 1) throw failure("ANDROID_XDMCP_CANCELLED");
    progress("authentication");
    client = await port.connect(connection, {authenticate:authentication.authenticate,
      confirmHost:authentication.confirmHost, signal:controller.signal});
    // An SSH ready callback may already be queued when the native/page owner cancels.
    // close() has run by then; explicitly dispose the newly returned connection.
    if (closed) {
      try {client.end();} finally {client.destroy();}
      throw failure("ANDROID_XDMCP_CANCELLED");
    }
    check();
    if (!native.prepareXdmcp(id)) throw failure("ANDROID_XDMCP_UNAVAILABLE", 503);
    progress("display");
    const displayDeadline = Date.now() + 26_000;
    while (check() === 2) {
      if (Date.now() >= displayDeadline) throw failure("ANDROID_XDMCP_TIMEOUT");
      await wait(100);
    }
    if (check() !== 3) throw failure("ANDROID_XDMCP_CANCELLED");
    authorization = port.authorize(id, native);
    session = port.session(client, profile.port, authorization);
    await new Promise<void>((resolve, reject) => {
      const onEnd = () => {close(1); reject(failure("ANDROID_XDMCP_ENDED"));};
      session!.once("ended", onEnd);
      session!.once("connected", () => {
        try {
          check();
          if (!native.connectedXdmcp(id)) throw failure("ANDROID_XDMCP_CANCELLED");
          committed = true;
          // The live native owner replaces the short WebSocket authentication owner.
          authentication.signal.removeEventListener("abort", cancel);
          resolve();
        } catch (error) {close(2); reject(error);}
      });
      session!.start();
    });
    return {result:{protocol:"xdmcp", client:"Terma Android XDMCP", native_android:true, connected:true},
      close:() => close(2)};
  } catch (error) {
    close(2);
    throw error;
  } finally {if (!committed) close(2);}
}
