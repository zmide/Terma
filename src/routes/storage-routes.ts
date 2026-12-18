import { IncomingMessage, ServerResponse } from "node:http";
import { URL } from "node:url";
import { isAndroidDistribution, isManagedAppDistribution, assertDistributionListenSettings } from "../infrastructure/distribution-policy";
import { publicErrorBody } from "../public-error";

interface StorageRouteDependencies {
  dataDir: string;
  projectSshDir: string;
  baseDir: string;
  runtimeSettingsFile: string;
  getDesktopIntegration(): any;
  isDesktopRequest(request: IncomingMessage): boolean;
  isDirectLoopbackRequest(request: IncomingMessage): boolean;
  authRequired(request: IncomingMessage): boolean;
  readJson(request: IncomingMessage): Promise<any>;
  sendJson(response: ServerResponse, data: unknown, status?: number): void;
  storageSettingsView(): unknown;
  saveWebStorageSettings(data: unknown): unknown;
  listLocalDirectories(path: string): unknown;
  runtimeSettingsView(): unknown;
  programCacheView(): any;
  clearProgramCache(category?: string): any;
  readRuntimeSettings(file: string): any;
  normalizeRuntimeSettings(data: unknown): any;
  checkRuntimeSettings(data: unknown): Promise<any>;
  writeRuntimeSettings(file: string, data: unknown): void;
}

export async function handleStorageRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  dependencies: StorageRouteDependencies
): Promise<boolean> {
  const method = request.method || "GET";
  const desktopIntegration = dependencies.getDesktopIntegration();
  if (isManagedAppDistribution() && ((method === "PUT" && pathname === "/api/desktop-settings")
    || pathname === "/api/storage/directories")) {
    dependencies.sendJson(response, isAndroidDistribution()
      ? publicErrorBody("ANDROID_STORAGE_MANAGED", "Android 应用的数据保存在应用私有目录中")
      : publicErrorBody("FNOS_STORAGE_MANAGED", "飞牛应用的数据目录由应用中心管理"), 403);
    return true;
  }

  if (method === "GET" && pathname === "/api/desktop-settings") {
    const desktopRequest = dependencies.isDesktopRequest(request);
    const storageManagementAvailable = desktopRequest
      || (!desktopIntegration && (dependencies.isDirectLoopbackRequest(request) || dependencies.authRequired(request)));
    if (!storageManagementAvailable) {
      dependencies.sendJson(response, { available:false, storage_management_available:false });
      return true;
    }
    if (!desktopIntegration?.getSettings) {
      dependencies.sendJson(response, {
        available:false,
        storage_management_available:true,
        settings:{
          dataMode:process.env.TERMA_DATA_DIR || process.env.TERMA_SSH_DIR || process.env.TUNNELDESK_DATA_DIR || process.env.TUNNELDESK_SSH_DIR
            ? "environment"
            : "project",
          customDataDir:String(process.env.TERMA_DATA_DIR || process.env.TUNNELDESK_DATA_DIR || "")
        },
        paths:{ dataDir:dependencies.dataDir, sshDir:dependencies.projectSshDir },
        project_mode_available:true,
        project_mode_label:"项目所在文件夹",
        base_dir:dependencies.baseDir,
        storage:dependencies.storageSettingsView()
      });
      return true;
    }
    dependencies.sendJson(response, {
      available:true,
      storage_management_available:true,
      ...(await Promise.resolve(desktopIntegration.getSettings())),
      storage:dependencies.storageSettingsView()
    });
    return true;
  }

  if (method === "PUT" && pathname === "/api/desktop-settings") {
    if (!dependencies.isDesktopRequest(request)
      && (desktopIntegration || (!dependencies.isDirectLoopbackRequest(request) && !dependencies.authRequired(request)))) {
      dependencies.sendJson(response, { error:"远程修改数据路径需要启用 Web 密码并登录" }, 403);
      return true;
    }
    const data = await dependencies.readJson(request);
    dependencies.sendJson(response, desktopIntegration?.saveSettings
      ? await Promise.resolve(desktopIntegration.saveSettings(data))
      : dependencies.saveWebStorageSettings(data));
    return true;
  }

  if (method === "POST" && pathname === "/api/desktop-settings/choose-data-dir") {
    if (!dependencies.isDesktopRequest(request) || !desktopIntegration?.chooseDataDir) {
      dependencies.sendJson(response, { error:"目录选择仅能在本机桌面版中使用" }, 403);
      return true;
    }
    dependencies.sendJson(response, { path:await Promise.resolve(desktopIntegration.chooseDataDir()) });
    return true;
  }

  if (method === "POST" && pathname === "/api/desktop-settings/choose-vnc-client") {
    if (!dependencies.isDesktopRequest(request) || !desktopIntegration?.chooseVncClient) {
      dependencies.sendJson(response, { error:"VNC 客户端选择仅能在本机桌面版中使用" }, 403);
      return true;
    }
    dependencies.sendJson(response, await Promise.resolve(desktopIntegration.chooseVncClient()));
    return true;
  }

  if (method === "GET" && pathname === "/api/storage/directories") {
    if (!dependencies.isDesktopRequest(request)
      && (desktopIntegration || (!dependencies.isDirectLoopbackRequest(request) && !dependencies.authRequired(request)))) {
      dependencies.sendJson(response, { error:"远程浏览目录需要启用 Web 密码并登录" }, 403);
      return true;
    }
    const url = new URL(request.url || pathname, "http://terma.invalid");
    dependencies.sendJson(response, dependencies.listLocalDirectories(url.searchParams.get("path") || ""));
    return true;
  }

  if (method === "GET" && pathname === "/api/runtime-settings") {
    dependencies.sendJson(response, dependencies.runtimeSettingsView());
    return true;
  }

  if (method === "GET" && pathname === "/api/cache") {
    dependencies.sendJson(response, dependencies.programCacheView());
    return true;
  }

  if (method === "DELETE" && pathname === "/api/cache") {
    const url = new URL(request.url || pathname, "http://terma.invalid");
    const category = String(url.searchParams.get("category") || "").trim();
    dependencies.sendJson(response, { ok:true, ...dependencies.clearProgramCache(category) });
    return true;
  }

  if (method === "PUT" && pathname === "/api/runtime-settings") {
    const current = dependencies.readRuntimeSettings(dependencies.runtimeSettingsFile);
    const data = await dependencies.readJson(request);
    const next = dependencies.normalizeRuntimeSettings({
      language:data.language ?? current.language,
      language_onboarding_version:data.language_onboarding_version ?? current.language_onboarding_version,
      vnc_fullscreen_toolbar:data.vnc_fullscreen_toolbar ?? current.vnc_fullscreen_toolbar,
      ui_refresh_interval_ms:data.ui_refresh_interval_ms ?? current.ui_refresh_interval_ms,
      sftp_active_status_poll_interval_ms:data.sftp_active_status_poll_interval_ms ?? current.sftp_active_status_poll_interval_ms,
      sftp_background_status_poll_interval_ms:data.sftp_background_status_poll_interval_ms ?? current.sftp_background_status_poll_interval_ms,
      vnc_local_image_poll_interval_ms:data.vnc_local_image_poll_interval_ms ?? current.vnc_local_image_poll_interval_ms,
      vnc_remote_image_poll_interval_ms:data.vnc_remote_image_poll_interval_ms ?? current.vnc_remote_image_poll_interval_ms,
      host_performance_refresh_interval_ms:data.host_performance_refresh_interval_ms ?? current.host_performance_refresh_interval_ms,
      host_performance_history_hours:data.host_performance_history_hours ?? current.host_performance_history_hours,
      listen_hosts:data.listen_hosts ?? current.listen_hosts,
      listen_port:data.listen_port ?? current.listen_port,
      sftp_recycle_bin_enabled:data.sftp_recycle_bin_enabled ?? current.sftp_recycle_bin_enabled,
      sftp_floating_progress_enabled:data.sftp_floating_progress_enabled ?? current.sftp_floating_progress_enabled,
      desktop_notifications_enabled:data.desktop_notifications_enabled ?? current.desktop_notifications_enabled,
      notification_display:data.notification_display ?? current.notification_display,
      sftp_max_open_file_size_mb:data.sftp_max_open_file_size_mb ?? current.sftp_max_open_file_size_mb,
      sftp_text_editor_mode:data.sftp_text_editor_mode ?? current.sftp_text_editor_mode,
      sftp_double_click_file_action:data.sftp_double_click_file_action ?? current.sftp_double_click_file_action,
      sftp_light_editor_threshold_mb:data.sftp_light_editor_threshold_mb ?? current.sftp_light_editor_threshold_mb,
      sftp_external_edit_save_rule:data.sftp_external_edit_save_rule ?? current.sftp_external_edit_save_rule,
      sftp_external_edit_backup_enabled:data.sftp_external_edit_backup_enabled ?? current.sftp_external_edit_backup_enabled,
      sftp_download_concurrency:data.sftp_download_concurrency ?? current.sftp_download_concurrency,
      sftp_upload_concurrency:data.sftp_upload_concurrency ?? current.sftp_upload_concurrency,
      sftp_download_directory:data.sftp_download_directory ?? current.sftp_download_directory,
      restore_workspace_tabs:data.restore_workspace_tabs ?? current.restore_workspace_tabs,
      remote_desktop_quick_open_enabled:data.remote_desktop_quick_open_enabled ?? current.remote_desktop_quick_open_enabled,
      vnc_quick_open_new_window:data.vnc_quick_open_new_window ?? current.vnc_quick_open_new_window,
      workspace_toolbar_placement:data.workspace_toolbar_placement ?? current.workspace_toolbar_placement,
      terminal: data.terminal ?? current.terminal,
      ai: current.ai
    });
    assertDistributionListenSettings(next, current);
    if (data.sftp_download_directory !== undefined && desktopIntegration) {
      if (!dependencies.isDesktopRequest(request) || !desktopIntegration?.validateDownloadDirectory) {
        dependencies.sendJson(response, { error:"下载目录只能在本机桌面端中修改" }, 403);
        return true;
      }
      await Promise.resolve(desktopIntegration.validateDownloadDirectory(next.sftp_download_directory));
    }
    if (data.listen_hosts !== undefined || data.listen_port !== undefined) {
      const availability = await dependencies.checkRuntimeSettings(next);
      if (!availability.available) {
        dependencies.sendJson(response, {
          error:availability.error || "监听地址或端口不可用",
          ...availability
        }, 409);
        return true;
      }
    }
    dependencies.writeRuntimeSettings(dependencies.runtimeSettingsFile, next);
    try { require("../sftp-jobs").refreshSftpTransferQueues?.(); } catch {}
    dependencies.sendJson(response, dependencies.runtimeSettingsView());
    return true;
  }

  if (method === "POST" && pathname === "/api/runtime-settings/check") {
    dependencies.sendJson(response, await dependencies.checkRuntimeSettings(await dependencies.readJson(request)));
    return true;
  }

  return false;
}
