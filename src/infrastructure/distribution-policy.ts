import { publicError } from "../public-error";

export function isFnosDistribution(): boolean {
  return process.env.TERMA_DISTRIBUTION === "fnos";
}
export function isAndroidDistribution(): boolean {
  return process.platform === "android" && process.env.TERMA_DISTRIBUTION === "android";
}
export function isManagedAppDistribution(): boolean {
  return isFnosDistribution() || isAndroidDistribution();
}
export function distributionPolicy() {
  return {
    distribution:isFnosDistribution() ? "fnos" : isAndroidDistribution() ? "android" : "standard",
    listen_locked:isManagedAppDistribution(),
    storage_locked:isManagedAppDistribution(),
    updates_managed_by:isFnosDistribution() ? "fnos" : isAndroidDistribution() ? "android" : ""
  };
}

export function assertDistributionSecurityOptions(data: Record<string, unknown>): void {
  if (!isManagedAppDistribution()) return;
  if ((data.auth_mode !== undefined && data.auth_mode !== "always")
    || data.lan_auth_enabled === false || data.allow_disable_lan_auth === true
    || data.local_direct_desktop_integration_enabled === true
    || data.manage_user_ssh_keys_enabled === true) {
    if (isAndroidDistribution()) throw publicError("ANDROID_SECURITY_MANAGED", "Android 应用必须保持本地服务认证，且不能启用宿主桌面权限");
    throw publicError("FNOS_SECURITY_MANAGED", "飞牛应用必须保持所有访问经过登录验证，且不能启用宿主桌面权限");
  }
}

export function assertDistributionListenSettings(data: Record<string, unknown>, current: Record<string, unknown>): void {
  if (!isManagedAppDistribution()) return;
  const hosts = (value: unknown) => [...(Array.isArray(value) ? value : String(value).split(/[\s,]+/))].sort().join(",");
  if ((data.listen_port !== undefined && Number(data.listen_port) !== Number(current.listen_port))
    || (data.listen_hosts !== undefined && hosts(data.listen_hosts) !== hosts(current.listen_hosts))) {
    if (isAndroidDistribution()) throw publicError("ANDROID_LISTEN_MANAGED", "Android 应用的本地监听地址和端口由应用管理");
    throw publicError("FNOS_LISTEN_MANAGED", "飞牛应用的监听地址和端口由应用包管理");
  }
}

export function assertAndroidRuntimeBoundary(hosts: string[], credential: string | undefined): void {
  if (!isAndroidDistribution()) return;
  if (hosts.length !== 1 || hosts[0] !== "127.0.0.1" || !/^[a-f0-9]{64}$/.test(credential || "")) {
    throw new Error("Android runtime requires authenticated IPv4 loopback access");
  }
}
