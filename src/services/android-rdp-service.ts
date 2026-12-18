import {isAndroidDistribution} from "../infrastructure/distribution-policy";
import {publicError} from "../public-error";
const {validateRemoteHost} = require("../remote-host");

export interface AndroidRdpBinding {
  request(metadata: string, password: Buffer): number;
  validDimensions(width: unknown, height: unknown): boolean;
}
interface RdpProfile {
  protocol: string; host: string; port?: number; username?: string; password?: string;
  options?: Record<string, unknown>;
}
function binding(): AndroidRdpBinding | null {
  if (!isAndroidDistribution()) return null;
  try {
    return (process as NodeJS.Process & {_linkedBinding(name: string): AndroidRdpBinding})._linkedBinding("terma_rdp_launch");
  } catch { return null; }
}
export function androidRdpAvailable(): boolean { return binding() !== null; }

/** Called only after common authentication and the exact Android loopback capability gate. */
export function launchAndroidRdp(profile: RdpProfile, native: AndroidRdpBinding | null = binding()) {
  const invalid = () => publicError("ANDROID_RDP_INVALID", "Android RDP 配置无效或尺寸超出 4K 像素上限", {}, 400);
  if (!isAndroidDistribution() || !native || typeof native.validDimensions !== "function")
    throw publicError("ANDROID_RDP_UNAVAILABLE", "Android 内置 RDP 当前不可用", {}, 503);
  if (profile.protocol !== "rdp") throw invalid();
  let host: string;
  try { host = validateRemoteHost(profile.host); } catch { throw invalid(); }
  const options = profile.options || {};
  const username = profile.username || "", domain = options.domain ?? "";
  const port = profile.port ?? 3389, width = options.width ?? 1440, height = options.height ?? 900;
  const adminSession = options.admin_session ?? false, clipboard = options.clipboard ?? true;
  const audio = options.audio ?? "local";
  // The shared profile repository already normalizes display_mode and legacy fullscreen.
  const fullscreen = options.fullscreen ?? false;
  const dynamicDisplay = options.display_mode === "dynamic";
  if (Buffer.byteLength(host) > 253 || /[?#]/.test(host) || typeof username !== "string"
      || Buffer.byteLength(username) > 1024 || /[\0\r\n]/.test(username)
      || typeof domain !== "string" || Buffer.byteLength(domain) > 253 || /[\0\r\n]/.test(domain)
      || !Number.isInteger(port) || port < 1 || port > 65535
      || !native.validDimensions(width, height)
      || typeof adminSession !== "boolean" || typeof clipboard !== "boolean" || typeof fullscreen !== "boolean"
      || (options.display_mode !== undefined && !["dynamic", "fullscreen", "fixed"].includes(options.display_mode as string))
      || (dynamicDisplay && fullscreen)
      || (audio !== "local" && audio !== "remote" && audio !== "off")) throw invalid();
  // Honor the existing explicit password-transfer consent. Otherwise the native page prompts.
  const password = options.allow_password_transfer === true ? profile.password || "" : "";
  if (typeof password !== "string" || Buffer.byteLength(password) > 8192 || password.includes("\0")) throw invalid();
  const bytes = Buffer.from(password, "utf8");
  let result: number;
  try { result = native.request(JSON.stringify({host, port, username, domain, width, height, adminSession, clipboard, audio, fullscreen, dynamicDisplay}), bytes); }
  catch { throw publicError("ANDROID_RDP_UNAVAILABLE", "Android 内置 RDP 当前不可用", {}, 503); }
  finally { bytes.fill(0); }
  if (result === 1) throw publicError("ANDROID_RDP_BUSY", "请先关闭当前 RDP 页面", {}, 409);
  if (result === 2) throw publicError("ANDROID_RDP_FOREGROUND", "请返回应用工作区后重新打开 RDP", {}, 409);
  if (result === 3) throw invalid();
  if (result !== 0) throw publicError("ANDROID_RDP_UNAVAILABLE", "Android 内置 RDP 当前不可用", {}, 503);
  return {protocol:"rdp", client:"Terma Android RDP", native_android:true, queued:true};
}
