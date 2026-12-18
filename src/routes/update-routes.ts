import { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { isAndroidDistribution, isFnosDistribution } from "../infrastructure/distribution-policy";
import { fnosUpdateStatus, selectFnosUpdateAsset } from "../infrastructure/fnos-updates";
import type { UpdateAsset } from "../update-installer";
import { publicErrorBody } from "../public-error";
import {isAndroidLocalRequest} from "../infrastructure/android-local-request";
import {createReadStream} from "node:fs";
import {pipeline} from "node:stream/promises";

interface UpdateCheckerLike {
  packageInfo: { version?: string; releaseRevision?: number };
  status(): unknown;
  check(options: { force: boolean }): Promise<unknown>;
  setIgnoredCurrentVersion(enabled: boolean): Promise<unknown>;
}

interface UpdateInstallerLike {
  status(release?: any): unknown;
  download(release: any): Promise<unknown>;
  probeDownloadLinks(release: any): Promise<unknown>;
  probeAssetDownloadLinks(release: any, asset: UpdateAsset): Promise<unknown>;
  verifyDownloaded(release?: any): Promise<any>;
}

interface UpdateRouteDependencies {
  checker: UpdateCheckerLike;
  installer: UpdateInstallerLike;
  sendJson(response: ServerResponse, data: unknown, status?: number): void;
  isLocalRequest(request: IncomingMessage): boolean;
  canOpenPackage(): boolean;
  canOpenDirectory(): boolean;
  openPackage(file: string): Promise<unknown>;
  openDirectory(file: string): Promise<unknown>;
}

export async function handleUpdateRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  dependencies: UpdateRouteDependencies
): Promise<boolean> {
  const { checker, installer, sendJson } = dependencies;
  if (isAndroidDistribution() && pathname === "/api/updates/android-package" && request.method === "GET") {
    if (!isAndroidLocalRequest(request)) {
      sendJson(response, {error:"Android update requires the authenticated local app"}, 403);
      return true;
    }
    try {
      const state = await installer.verifyDownloaded(checker.status());
      if (state.package_type !== "apk") throw new Error("Android APK required");
      response.writeHead(200, {"Content-Type":"application/vnd.android.package-archive", "Cache-Control":"no-store"});
      await pipeline(createReadStream(state.file), response);
    } catch (error) {
      if (!response.headersSent) sendJson(response, {error:error instanceof Error ? error.message : String(error)}, 422);
      else response.destroy();
    }
    return true;
  }
  if (isAndroidDistribution() && pathname.startsWith("/api/updates/")
    && (pathname === "/api/updates/open" || pathname === "/api/updates/open-directory")) {
    sendJson(response, publicErrorBody("ANDROID_UPDATE_MANAGED", "请通过 Android 系统安装器升级 Terma"), 409);
    return true;
  }
  if (isFnosDistribution() && pathname.startsWith("/api/updates/")
    && (pathname.includes("/download") || pathname === "/api/updates/open" || pathname === "/api/updates/open-directory")) {
    if (request.method === "GET" && pathname === "/api/updates/download/status") sendJson(response, fnosUpdateStatus(checker.status()));
    else if (request.method === "POST" && pathname === "/api/updates/download/probe") {
      try {
        const release = await checker.check({ force:false });
        const asset = selectFnosUpdateAsset(release);
        if (!asset) throw new Error("当前 Release 没有适用于此 NAS 架构的飞牛 FPK 安装包");
        sendJson(response, await installer.probeAssetDownloadLinks(release, asset));
      } catch (error) {
        sendJson(response, {error:error instanceof Error ? error.message : String(error)}, 422);
      }
    }
    else sendJson(response, publicErrorBody("FNOS_UPDATE_MANAGED", "请通过飞牛应用中心或安装新版 FPK 升级 Terma"), 409);
    return true;
  }
  if (request.method === "GET" && pathname === "/api/updates/status") {
    sendJson(response, checker.status() || {
      current_version: String(checker.packageInfo.version || "").replace(/^v/i, ""),
      latest_version: "",
      update_available: false,
      republished_available: false,
      checked_at: "",
      from_cache: true,
      source: "github"
    });
    return true;
  }
  if (request.method === "GET" && pathname === "/api/updates/check") {
    const url = new URL(request.url || pathname, "http://terma.invalid");
    try {
      sendJson(response, await checker.check({ force: url.searchParams.get("force") === "1" }));
    } catch (error) {
      const message = error instanceof Error ? error.message : "检查更新失败，请稍后重试";
      sendJson(response, { error: message || "检查更新失败，请稍后重试" }, 502);
    }
    return true;
  }
  if (request.method === "POST" && pathname === "/api/updates/ignore") {
    const url = new URL(request.url || pathname, "http://terma.invalid");
    const enabled = url.searchParams.get("enabled");
    if (!["0", "1"].includes(String(enabled))) {
      sendJson(response, { error: "忽略更新设置无效" }, 400);
      return true;
    }
    try {
      sendJson(response, await checker.setIgnoredCurrentVersion(enabled === "1"));
    } catch (error) {
      sendJson(response, { error: error instanceof Error ? error.message : String(error) }, 422);
    }
    return true;
  }
  if (request.method === "GET" && pathname === "/api/updates/download/status") {
    sendJson(response, {
      ...(installer.status(checker.status()) as object),
      can_open: isAndroidDistribution() || dependencies.canOpenPackage(),
      can_open_directory: dependencies.canOpenDirectory()
    });
    return true;
  }
  if (request.method === "POST" && pathname === "/api/updates/download/probe") {
    try {
      const release = await checker.check({ force: false });
      sendJson(response, await installer.probeDownloadLinks(release));
    } catch (error) {
      sendJson(response, { error: error instanceof Error ? error.message : String(error) }, 422);
    }
    return true;
  }
  if (request.method === "POST" && pathname === "/api/updates/download") {
    try {
      const release = await checker.check({ force: false });
      sendJson(response, {
        ...(await installer.download(release) as object),
        can_open: isAndroidDistribution() || dependencies.canOpenPackage(),
        can_open_directory: dependencies.canOpenDirectory()
      });
    } catch (error) {
      sendJson(response, { error: error instanceof Error ? error.message : String(error) }, 422);
    }
    return true;
  }
  if (request.method === "POST" && pathname === "/api/updates/open") {
    if (!dependencies.isLocalRequest(request) || !dependencies.canOpenPackage()) {
      sendJson(response, { error: "只能在本机桌面版中打开更新安装包" }, 403);
      return true;
    }
    try {
      const state = await installer.verifyDownloaded(checker.status());
      if (state.package_type === "portable") {
        throw new Error("便携版不会直接启动，请打开下载目录并在关闭旧版本后手动替换");
      }
      await dependencies.openPackage(String(state.file || ""));
      sendJson(response, { ok: true, state: "opened", version: state.version });
    } catch (error) {
      sendJson(response, { error: error instanceof Error ? error.message : String(error) }, 422);
    }
    return true;
  }
  if (request.method === "POST" && pathname === "/api/updates/open-directory") {
    if (!dependencies.isLocalRequest(request) || !dependencies.canOpenDirectory()) {
      sendJson(response, { error: "只能在本机桌面版中打开更新下载目录" }, 403);
      return true;
    }
    try {
      const state = await installer.verifyDownloaded(checker.status());
      await dependencies.openDirectory(String(state.file || ""));
      sendJson(response, { ok: true, state: "directory_opened", version: state.version });
    } catch (error) {
      sendJson(response, { error: error instanceof Error ? error.message : String(error) }, 422);
    }
    return true;
  }
  return false;
}
