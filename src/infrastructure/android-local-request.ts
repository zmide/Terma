import type {IncomingMessage} from "node:http";
import {isAndroidDistribution} from "./distribution-policy";
import {publicError} from "../public-error";

/** Additional capability gate after the common authentication and request checks. */
export function isAndroidLocalRequest(request: IncomingMessage): boolean {
  if (!isAndroidDistribution()) return false;
  const source = request.headers.origin;
  if (typeof source !== "string") return false;
  try {
    const origin = new URL(source);
    return source === origin.origin && origin.protocol === "http:"
      && origin.hostname === "127.0.0.1" && origin.host === request.headers.host;
  } catch {return false;}
}

export function requireAndroidLocalHardwareRequest(request: IncomingMessage): void {
  if (isAndroidDistribution() && !isAndroidLocalRequest(request)) {
    throw publicError("ANDROID_LOCAL_HARDWARE_REQUIRED", "Android 设备只能由应用自身的本地页面访问", {}, 403);
  }
}
