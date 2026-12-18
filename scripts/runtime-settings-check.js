const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { transpileModule, ModuleKind, ScriptTarget } = require("typescript-legacy");
const { spawn } = require("node:child_process");
const {
  DEFAULT_NOTIFICATION_DISPLAY,
  DEFAULT_UI_REFRESH_INTERVAL_MS,
  DEFAULT_SFTP_ACTIVE_STATUS_POLL_INTERVAL_MS,
  DEFAULT_SFTP_BACKGROUND_STATUS_POLL_INTERVAL_MS,
  DEFAULT_VNC_LOCAL_IMAGE_POLL_INTERVAL_MS,
  DEFAULT_VNC_REMOTE_IMAGE_POLL_INTERVAL_MS,
  DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS,
  DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS,
  DEFAULT_TERMINAL_SETTINGS,
  DEFAULT_AI_SETTINGS,
  DEFAULT_WORKSPACE_TOOLBAR_PLACEMENT,
  normalizeListenHosts,
  normalizeListenPort,
  normalizeRuntimeSettings,
  readRuntimeSettings,
  normalizeTerminalSettings,
  normalizeWorkspaceToolbarPlacement
} = require("../dist/runtime-settings");

const root = path.resolve(__dirname, "..");
const temporaryRoots = [];

function closeServer(server) {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise(resolve => server.close(() => resolve()));
}

function listen(host, port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host, port }, () => {
      server.removeListener("error", reject);
      resolve({ server, port: server.address().port });
    });
  });
}

async function freePort() {
  const { server, port } = await listen("127.0.0.1");
  await closeServer(server);
  return port;
}

async function listenWithAvailableFallback(hosts) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const occupied = await listen(hosts[0]);
    const probes = [];
    try {
      if (occupied.port === 65535) continue;
      for (const host of hosts) {
        probes.push((await listen(host, occupied.port + 1)).server);
      }
      return occupied;
    } catch (error) {
      if (!["EADDRINUSE", "EACCES"].includes(error?.code)) throw error;
    } finally {
      await Promise.all(probes.map(closeServer));
      if (probes.length !== hosts.length) await closeServer(occupied.server);
    }
  }
  throw new Error("Could not reserve an occupied port with an available fallback");
}

async function bindableLoopbackHosts() {
  const hosts = ["127.0.0.1"];
  try {
    const { server } = await listen("127.0.0.2");
    await closeServer(server);
    hosts.push("127.0.0.2");
  } catch (error) {
    if (error?.code !== "EADDRNOTAVAIL") throw error;
  }
  return hosts;
}

async function waitForFile(file, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

async function waitForExit(child, timeoutMs = 8000) {
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function request(base, pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : {} };
}

async function main() {
  const navigationSource = fs.readFileSync(path.join(root, "frontend/src/features/settings/settings-navigation-controller.ts"), "utf8");
  const navigationModule = {exports:{}, require(name) {
    if(name === '@/features/settings/installed-services')return {settingsServices:{}};
    if(name === '@/shared/application-state')return {applicationState:{}};
    if(['@/shared/i18n/workspace-bootstrap','@/shared/browser-ui','@/shared/workspace-dom'].includes(name))return {};
    assert.ok([
      './managed-key-settings',
      '@/features/workspace/workspace-pane-scope',
      '@/features/workspace/workspace-shell-controller'
    ].includes(name), `Unexpected settings navigation dependency: ${name}`);
    return {};
  }};
  vm.runInNewContext(transpileModule(navigationSource, {compilerOptions:{module:ModuleKind.CommonJS, target:ScriptTarget.ES2022}}).outputText, navigationModule);
  for (const changed of ["activity", "tab", "section", "none"]) {
    let release, active = "terminal", sequence = 1;
    const shown = [];
    const pending = new Promise(resolve => { release = resolve; });
    const navigation = navigationModule.exports.createSettingsNavigation({
      capturePane:() => action => action(), activitySequence:() => sequence,
      inSettings:() => active === "settings", tr:key => key,
      openSettings:() => { active = "settings"; return pending; },
      paintSelection:section => shown.push(section)
    });
    const selection = navigation.open("settings-about");
    if (changed === "activity") sequence += 1;
    if (changed === "tab") active = "sftp";
    if (changed === "section") await navigation.open("settings-advanced");
    release();
    await selection;
    assert.deepEqual(shown, changed === "none" ? ["settings-about"] : changed === "section" ? ["settings-basic"] : [],
      `late settings selection respects ${changed} navigation`);
  }
  console.log("PASS late settings loads preserve the selected activity and workspace tab");
  const settingsView = ["SettingsPage.ts","ai-view.ts","AiProviderSettings.tsx","WorkspacePreferences.tsx"].map(file=>fs.readFileSync(path.join(root,"frontend/src/features/settings",file),"utf8")).join('\n');
  for (const controlId of [
    "toolbarPlacementUnsplitTerminal",
    "toolbarPlacementUnsplitSftp",
    "toolbarPlacementSplitTerminal",
    "toolbarPlacementSplitSftp",
    "generalRemoteDesktopQuickOpen",
    "generalVncQuickOpenNewWindow",
    "generalUiRefreshIntervalSeconds",
    "generalSftpActiveStatusIntervalSeconds",
    "generalSftpBackgroundStatusIntervalSeconds",
    "generalVncLocalImageIntervalSeconds",
    "generalVncRemoteImageIntervalSeconds"
    ,"terminalAiEnabled"
    ,"terminalAiEndpoint"
    ,"terminalAiModel"
    ,"terminalAiSaveBtn"
  ]) assert.equal(settingsView.includes(`"${controlId}"`) || settingsView.includes(`'${controlId}'`), true, `${controlId} setting is missing`);
  assert.equal(settingsView.includes("workspaceServices.termaWorkspaceToolbar?.sync()"), true);
  assert.equal(DEFAULT_TERMINAL_SETTINGS.url_links_enabled, true);
  assert.equal(DEFAULT_TERMINAL_SETTINGS.auto_copy_selection, false);
  assert.equal(DEFAULT_TERMINAL_SETTINGS.copy_include_trailing_newline, false);
  assert.equal(DEFAULT_TERMINAL_SETTINGS.background_mode, "theme");
  assert.equal(DEFAULT_TERMINAL_SETTINGS.background_color, "#0f1720");
  assert.equal(DEFAULT_TERMINAL_SETTINGS.font_size, 13);
  assert.match(DEFAULT_TERMINAL_SETTINGS.font_family, /monospace/);
  assert.deepEqual(DEFAULT_AI_SETTINGS.skills_enabled, ["linux-diagnostics", "security-audit", "log-analysis", "service-troubleshooting"]);
  assert.equal(Array.isArray(DEFAULT_AI_SETTINGS.providers), true);
  assert.equal(DEFAULT_AI_SETTINGS.active_provider_id, "default");
  for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(normalizeRuntimeSettings({ai:{reasoning_effort:effort}}).ai.reasoning_effort, effort);
  }
  assert.equal(normalizeRuntimeSettings({ai:{reasoning_effort:"unsupported"}}).ai.reasoning_effort, "none");
  const multipleAi = normalizeRuntimeSettings({ai:{
    enabled:true,
    active_provider_id:"anthropic",
    providers:[
      {id:"openai", name:"OpenAI", endpoint:"https://api.openai.com/v1", model:"gpt-test", api_key:"secret-openai"},
      {id:"anthropic", name:"Anthropic", endpoint:"https://api.anthropic.com/v1", model:"claude-test", api_type:"completions", api_key:"secret-anthropic"}
    ]
  }}).ai;
  assert.equal(multipleAi.active_provider_id, "anthropic");
  assert.equal(multipleAi.endpoint, "https://api.anthropic.com/v1");
  assert.equal(multipleAi.model, "claude-test");
  assert.equal(multipleAi.api_type, "completions");
  assert.equal(multipleAi.api_key, "secret-anthropic");
  assert.equal(multipleAi.providers[0].api_key, "secret-openai");
  assert.equal(multipleAi.providers[1].api_key, "secret-anthropic");
  assert.deepEqual(normalizeRuntimeSettings({ai:{skills_enabled:["security-audit", "invalid-skill", "security-audit"]}}).ai.skills_enabled, ["security-audit"]);
  assert.deepEqual(normalizeListenHosts(["127.0.0.1", "0.0.0.0", "127.0.0.1"]), ["0.0.0.0"]);
  assert.deepEqual(normalizeRuntimeSettings({ listen_hosts: "127.0.0.1,127.0.0.2", listen_port: "8123" }), {
    schema_version: 22,
    language: "zh-CN",
    language_onboarding_version: 0,
    vnc_fullscreen_toolbar: "always",
    ui_refresh_interval_ms: DEFAULT_UI_REFRESH_INTERVAL_MS,
    sftp_active_status_poll_interval_ms: DEFAULT_SFTP_ACTIVE_STATUS_POLL_INTERVAL_MS,
    sftp_background_status_poll_interval_ms: DEFAULT_SFTP_BACKGROUND_STATUS_POLL_INTERVAL_MS,
    vnc_local_image_poll_interval_ms: DEFAULT_VNC_LOCAL_IMAGE_POLL_INTERVAL_MS,
    vnc_remote_image_poll_interval_ms: DEFAULT_VNC_REMOTE_IMAGE_POLL_INTERVAL_MS,
    host_performance_refresh_interval_ms: DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS,
    host_performance_history_hours: DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS,
    listen_hosts: ["127.0.0.1", "127.0.0.2"],
    listen_port: 8123,
    sftp_recycle_bin_enabled: false,
    sftp_floating_progress_enabled: true,
    desktop_notifications_enabled: true,
    notification_display: {
      info:{...DEFAULT_NOTIFICATION_DISPLAY.info},
      success:{...DEFAULT_NOTIFICATION_DISPLAY.success},
      error:{...DEFAULT_NOTIFICATION_DISPLAY.error},
      progress:{...DEFAULT_NOTIFICATION_DISPLAY.progress}
    },
    sftp_max_open_file_size_mb: 50,
    sftp_text_editor_mode: "ace",
    sftp_double_click_file_action: "internal",
    sftp_light_editor_threshold_mb: 10,
    sftp_external_edit_save_rule: "prompt",
    sftp_external_edit_backup_enabled: true,
    sftp_download_concurrency: 3,
    sftp_upload_concurrency: 3,
    sftp_download_directory: "",
    restore_workspace_tabs: true,
    remote_desktop_quick_open_enabled: false,
    vnc_quick_open_new_window: true,
    workspace_toolbar_placement: {
      unsplit: {terminal:"header", sftp:"header"},
      split: {terminal:"header", sftp:"header"}
    },
    terminal: {...DEFAULT_TERMINAL_SETTINGS, url_prefixes:[...DEFAULT_TERMINAL_SETTINGS.url_prefixes]},
    ai: {...DEFAULT_AI_SETTINGS}
  });
  assert.equal(normalizeRuntimeSettings({ sftp_recycle_bin_enabled: true }).sftp_recycle_bin_enabled, true);
  assert.equal(DEFAULT_HOST_PERFORMANCE_REFRESH_INTERVAL_MS, 1000, "performance refresh defaults to one second");
  for (const interval of [1000, 2000, 5000, 10000, 30000])
    assert.equal(normalizeRuntimeSettings({host_performance_refresh_interval_ms:interval}).host_performance_refresh_interval_ms, interval);
  for (const invalid of [500, 1500, 60000, "fast", 1.5])
    assert.throws(() => normalizeRuntimeSettings({host_performance_refresh_interval_ms:invalid}), /主机性能刷新间隔/);
  assert.equal(normalizeRuntimeSettings({}, {host_performance_refresh_interval_ms:5000}).host_performance_refresh_interval_ms, 5000);
  assert.equal(DEFAULT_HOST_PERFORMANCE_HISTORY_RETENTION_HOURS, 2, "performance history defaults to two hours");
  for (const hours of [1, 2, 4, 8, 12, 24])
    assert.equal(normalizeRuntimeSettings({host_performance_history_hours:hours}).host_performance_history_hours, hours);
  for (const invalid of [0, 3, 48, "forever", 1.5])
    assert.throws(() => normalizeRuntimeSettings({host_performance_history_hours:invalid}), /主机性能趋势保留时长/);
  assert.equal(normalizeRuntimeSettings({}, {host_performance_history_hours:8}).host_performance_history_hours, 8);
  assert.equal(normalizeRuntimeSettings({}, { sftp_recycle_bin_enabled: true }).sftp_recycle_bin_enabled, true);
  assert.equal(normalizeRuntimeSettings({ sftp_floating_progress_enabled: false }).sftp_floating_progress_enabled, false);
  assert.equal(normalizeRuntimeSettings({}, { sftp_floating_progress_enabled: false }).sftp_floating_progress_enabled, false);
  assert.equal(normalizeRuntimeSettings({ desktop_notifications_enabled: false }).desktop_notifications_enabled, false);
  assert.equal(normalizeRuntimeSettings({}, { desktop_notifications_enabled: false }).desktop_notifications_enabled, false);
  assert.deepEqual(normalizeRuntimeSettings({ notification_display:{
    info:{enabled:false, duration_ms:1200},
    progress:{enabled:false, success_duration_ms:5000, error_duration_ms:9000}
  }}).notification_display, {
    info:{enabled:false, duration_ms:1200},
    success:{enabled:true, duration_ms:3500},
    error:{enabled:true, duration_ms:8000},
    progress:{enabled:false, success_duration_ms:5000, error_duration_ms:9000}
  });
  assert.equal(normalizeRuntimeSettings({language:"en-US"}).language, "en-US");
  assert.equal(normalizeRuntimeSettings({language:"invalid"}).language, "zh-CN");
  assert.equal(normalizeRuntimeSettings({vnc_fullscreen_toolbar:"edge"}).vnc_fullscreen_toolbar, "edge");
  assert.equal(normalizeRuntimeSettings({vnc_fullscreen_toolbar:"invalid"}).vnc_fullscreen_toolbar, "always");
  assert.equal(normalizeRuntimeSettings({vnc_remote_image_poll_interval_ms:3000}).vnc_remote_image_poll_interval_ms, 3000);
  assert.equal(normalizeRuntimeSettings({vnc_local_image_poll_interval_ms:9000}).vnc_local_image_poll_interval_ms, 9000);
  assert.throws(() => normalizeRuntimeSettings({ui_refresh_interval_ms:500}), /全局数据检查间隔/);
  assert.throws(() => normalizeRuntimeSettings({sftp_background_status_poll_interval_ms:61000}), /SFTP 后台标签状态检查间隔/);
  assert.equal(normalizeRuntimeSettings(
    {notification_display:{progress:{success_duration_ms:null}}},
    {notification_display:{progress:{enabled:true, success_duration_ms:5000, error_duration_ms:8000}}}
  ).notification_display.progress.success_duration_ms, null);
  assert.throws(() => normalizeRuntimeSettings({notification_display:{error:{duration_ms:200}}}), /通知显示时长/);
  assert.equal(normalizeRuntimeSettings({ sftp_max_open_file_size_mb: 12 }).sftp_max_open_file_size_mb, 12);
  assert.equal(normalizeRuntimeSettings({ sftp_text_editor_mode: "light" }).sftp_text_editor_mode, "light");
  assert.equal(normalizeRuntimeSettings({ sftp_double_click_file_action: "external" }).sftp_double_click_file_action, "external");
  assert.equal(normalizeRuntimeSettings({ sftp_light_editor_threshold_mb: 24 }).sftp_light_editor_threshold_mb, 24);
  assert.equal(normalizeRuntimeSettings({ sftp_external_edit_save_rule: "overwrite" }).sftp_external_edit_save_rule, "overwrite");
  assert.equal(normalizeRuntimeSettings({ sftp_external_edit_backup_enabled: false }).sftp_external_edit_backup_enabled, false);
  assert.equal(normalizeRuntimeSettings({ sftp_download_concurrency: 6 }).sftp_download_concurrency, 6);
  assert.equal(normalizeRuntimeSettings({ sftp_upload_concurrency: 2 }).sftp_upload_concurrency, 2);
  assert.throws(() => normalizeRuntimeSettings({sftp_download_concurrency:9}), /并发数/);
  assert.equal(normalizeRuntimeSettings({ restore_workspace_tabs: false }).restore_workspace_tabs, false);
  assert.deepEqual(normalizeRuntimeSettings({}).workspace_toolbar_placement, DEFAULT_WORKSPACE_TOOLBAR_PLACEMENT);
  assert.deepEqual(normalizeWorkspaceToolbarPlacement({
    unsplit:{terminal:"tab", sftp:"invalid"},
    split:{sftp:"tab"}
  }), {
    unsplit:{terminal:"tab", sftp:"header"},
    split:{terminal:"header", sftp:"tab"}
  });
  assert.deepEqual(normalizeTerminalSettings({
    background_mode: "custom",
    background_color: "#ABCDEF",
    middle_mouse_action: "send_enter",
    right_mouse_action: "invalid",
    url_prefixes: "https:// | ssh:// | javascript://",
    multiline_paste_mode: "single_line"
  }), {
    ...DEFAULT_TERMINAL_SETTINGS,
    background_mode: "custom",
    background_color: "#abcdef",
    middle_mouse_action: "send_enter",
    right_mouse_action: "context_menu",
    url_prefixes: ["https://", "ssh://"],
    multiline_paste_mode: "single_line"
  });
  assert.deepEqual(normalizeTerminalSettings({background_mode:"invalid", background_color:"not-a-color"}), DEFAULT_TERMINAL_SETTINGS);
  assert.equal(normalizeTerminalSettings({font_family:"Cascadia Mono", font_size:16}).font_family, "Cascadia Mono");
  assert.equal(normalizeTerminalSettings({font_family:"Cascadia Mono", font_size:16}).font_size, 16);
  assert.throws(() => normalizeTerminalSettings({font_family:"bad\nfont"}), /终端字体/);
  assert.throws(() => normalizeTerminalSettings({font_size:33}), /10-32/);
  const invalidCustomBackground = normalizeTerminalSettings({background_mode:"custom", background_color:"not-a-color"});
  assert.equal(invalidCustomBackground.background_mode, "custom");
  assert.equal(invalidCustomBackground.background_color, DEFAULT_TERMINAL_SETTINGS.background_color);
  assert.throws(() => normalizeListenPort(0), /1-65535/);
  assert.throws(() => normalizeListenHosts(["not-an-ip"]), /IPv4/);
  assert.throws(() => normalizeRuntimeSettings({sftp_download_directory:"bad\0path"}), /下载目录无效/);
  console.log("PASS runtime listener normalization");

  const startupHosts = await bindableLoopbackHosts();

  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-runtime-settings-check-"));
  temporaryRoots.push(temporaryRoot);
  const dataDir = path.join(temporaryRoot, "data");
  const sshDir = path.join(temporaryRoot, ".ssh");
  const runtimeFile = path.join(dataDir, "runtime-settings.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });

  const legacyRuntimeFile = path.join(temporaryRoot, "runtime-settings-v7.json");
  fs.writeFileSync(legacyRuntimeFile, JSON.stringify({schema_version:7, sftp_max_open_file_size_mb:5}), "utf8");
  assert.equal(readRuntimeSettings(legacyRuntimeFile).sftp_max_open_file_size_mb, 50);
  fs.writeFileSync(legacyRuntimeFile, JSON.stringify({schema_version:8, sftp_max_open_file_size_mb:5}), "utf8");
  assert.equal(readRuntimeSettings(legacyRuntimeFile).sftp_max_open_file_size_mb, 5);
  console.log("PASS legacy defaults migrate without overriding explicit v8 choices");

  fs.writeFileSync(legacyRuntimeFile, JSON.stringify({schema_version:20, ai:{...DEFAULT_AI_SETTINGS, context_tokens:4000, context_default_version:0}}), "utf8");
  assert.equal(readRuntimeSettings(legacyRuntimeFile).ai.context_tokens, 1000000);
  assert.equal(readRuntimeSettings(legacyRuntimeFile).ai.model, "");
  assert.equal(readRuntimeSettings(legacyRuntimeFile).ai.terminal_ai_permission, "confirm");
  console.log("PASS legacy AI 4K default migrates to 1M while the default model remains empty");

  let child = null;
  let startupBlocker = null;
  let checkBlocker = null;
  try {
    const occupied = await listenWithAvailableFallback(startupHosts);
    startupBlocker = occupied.server;
    fs.writeFileSync(runtimeFile, JSON.stringify({
      listen_hosts: startupHosts,
      listen_port: occupied.port,
      sftp_recycle_bin_enabled: true,
      terminal: {
        ...DEFAULT_TERMINAL_SETTINGS,
        right_mouse_action: "paste_clipboard",
        url_links_enabled: true
      }
    }, null, 2), "utf8");

    child = spawn(process.execPath, [path.join(root, "dist", "server.js")], {
      cwd: root,
      env: {
        ...process.env,
        TERMA_DATA_DIR: dataDir,
        TERMA_SSH_DIR: sshDir,
        TERMA_DISABLE_UPDATE_CHECK: "1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let childOutput = "";
    child.stdout.on("data", chunk => { childOutput += chunk; });
    child.stderr.on("data", chunk => { childOutput += chunk; });

    const info = await waitForFile(path.join(dataDir, "web.json")).catch(error => {
      throw new Error(`${error.message}\nRuntime child exit: ${child.exitCode}\n${childOutput.slice(-6000)}`);
    });
    assert.equal(info.requested_port, occupied.port);
    assert.ok(info.actual_port > occupied.port);
    assert.equal(info.fallback_count, info.actual_port - occupied.port);
    assert.ok(info.fallback_count >= 1);
    assert.deepEqual(info.actual_hosts, startupHosts);
    assert.equal(info.urls.includes(info.local_url), true);
    const persistedAfterFallback = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
    assert.equal(persistedAfterFallback.language, "zh-CN");
    assert.equal(persistedAfterFallback.listen_port, info.actual_port);
    assert.equal(persistedAfterFallback.sftp_recycle_bin_enabled, true);
    assert.equal(persistedAfterFallback.sftp_floating_progress_enabled, true);
    assert.equal(persistedAfterFallback.desktop_notifications_enabled, true);
    assert.deepEqual(persistedAfterFallback.notification_display, {
      info:{...DEFAULT_NOTIFICATION_DISPLAY.info},
      success:{...DEFAULT_NOTIFICATION_DISPLAY.success},
      error:{...DEFAULT_NOTIFICATION_DISPLAY.error},
      progress:{...DEFAULT_NOTIFICATION_DISPLAY.progress}
    });
    assert.equal(persistedAfterFallback.sftp_max_open_file_size_mb, 50);
    assert.equal(persistedAfterFallback.sftp_text_editor_mode, "ace");
    assert.equal(persistedAfterFallback.sftp_light_editor_threshold_mb, 10);
    assert.equal(persistedAfterFallback.sftp_external_edit_save_rule, "prompt");
    assert.equal(persistedAfterFallback.sftp_external_edit_backup_enabled, true);
    assert.equal(persistedAfterFallback.sftp_download_concurrency, 3);
    assert.equal(persistedAfterFallback.sftp_upload_concurrency, 3);
    assert.equal(persistedAfterFallback.sftp_download_directory, "");
    assert.equal(persistedAfterFallback.restore_workspace_tabs, true);
    assert.deepEqual(persistedAfterFallback.workspace_toolbar_placement, DEFAULT_WORKSPACE_TOOLBAR_PLACEMENT);
    assert.equal(persistedAfterFallback.terminal.right_mouse_action, "paste_clipboard");
    console.log("PASS multi-address startup uses one fallback port and persists it");

    const base = info.local_url;
    const currentCheck = await request(base, "/api/runtime-settings/check", {
      method: "POST",
      body: JSON.stringify({ listen_hosts: info.actual_hosts, listen_port: info.actual_port })
    });
    assert.equal(currentCheck.response.ok, true);
    assert.equal(currentCheck.body.available, true);
    assert.equal(currentCheck.body.occupied_by_current, true);
    assert.equal(currentCheck.body.requested_port, info.actual_port);

    const settings = await request(base, "/api/runtime-settings");
    assert.equal(settings.response.ok, true);
    assert.deepEqual(settings.body.saved.listen_hosts, startupHosts);
    assert.equal(settings.body.saved.listen_port, info.actual_port);
    assert.equal(settings.body.saved.language, "zh-CN");
    assert.equal(settings.body.saved.sftp_recycle_bin_enabled, true);
    assert.equal(settings.body.saved.sftp_floating_progress_enabled, true);
    assert.equal(settings.body.saved.desktop_notifications_enabled, true);
    assert.deepEqual(settings.body.saved.notification_display, persistedAfterFallback.notification_display);
    assert.equal(settings.body.saved.sftp_max_open_file_size_mb, 50);
    assert.equal(settings.body.saved.sftp_text_editor_mode, "ace");
    assert.equal(settings.body.saved.sftp_light_editor_threshold_mb, 10);
    assert.equal(settings.body.saved.sftp_external_edit_save_rule, "prompt");
    assert.equal(settings.body.saved.sftp_external_edit_backup_enabled, true);
    assert.equal(settings.body.saved.sftp_download_concurrency, 3);
    assert.equal(settings.body.saved.sftp_upload_concurrency, 3);
    assert.equal(settings.body.saved.sftp_download_directory, "");
    assert.equal(settings.body.saved.restore_workspace_tabs, true);
    assert.deepEqual(settings.body.saved.workspace_toolbar_placement, DEFAULT_WORKSPACE_TOOLBAR_PLACEMENT);
    assert.equal(settings.body.saved.terminal.right_mouse_action, "paste_clipboard");
    assert.equal(settings.body.saved.terminal.url_links_enabled, true);
    assert.equal(settings.body.effective.listen_port, info.actual_port);
    assert.equal(settings.body.local_url, base);
    assert.deepEqual(settings.body.actual_hosts, startupHosts);
    console.log("PASS runtime settings API reports saved and actual listener state");

    const languageSaved = await request(base, "/api/runtime-settings", {
      method:"PUT",
      body:JSON.stringify({language:"en-US"})
    });
    assert.equal(languageSaved.response.ok, true);
    assert.equal(languageSaved.body.saved.language, "en-US");
    assert.equal(JSON.parse(fs.readFileSync(runtimeFile, "utf8")).language, "en-US");
    console.log("PASS interface language persists independently");

    const terminalSaved = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ terminal: {
        background_mode: "custom",
        background_color: "#34ABCD",
        middle_mouse_action: "open_settings",
        right_mouse_action: "context_menu",
        ctrl_left_click_moves_cursor: false,
        url_links_enabled: true,
        url_prefixes: ["https://", "ssh://"],
        multiline_paste_mode: "single_line",
        shortcut_keys:[{key:"F5", ctrl:true, label:"Logs"}, {key:"Tab", shift:true, enabled:false}]
      } })
    });
    assert.equal(terminalSaved.response.ok, true);
    assert.equal(terminalSaved.body.saved.terminal.background_mode, "custom");
    assert.equal(terminalSaved.body.saved.terminal.background_color, "#34abcd");
    assert.equal(terminalSaved.body.saved.terminal.middle_mouse_action, "open_settings");
    assert.equal(terminalSaved.body.saved.terminal.ctrl_left_click_moves_cursor, false);
    assert.deepEqual(terminalSaved.body.saved.terminal.url_prefixes, ["https://", "ssh://"]);
    assert.equal(terminalSaved.body.saved.terminal.multiline_paste_mode, "single_line");
    assert.deepEqual(terminalSaved.body.saved.listen_hosts, startupHosts);
    const persistedTerminalSettings = JSON.parse(fs.readFileSync(runtimeFile, "utf8")).terminal;
    assert.equal(persistedTerminalSettings.background_mode, "custom");
    assert.equal(persistedTerminalSettings.background_color, "#34abcd");
    assert.equal(persistedTerminalSettings.shortcut_keys[0].label, "Logs");
    assert.equal(persistedTerminalSettings.shortcut_keys[0].ctrl, true);
    assert.equal(persistedTerminalSettings.shortcut_keys[1].enabled, false);
    const invalidShortcuts = await request(base, "/api/runtime-settings", {
      method:"PUT", body:JSON.stringify({terminal:{shortcut_keys:[{key:"bad\nkey"}]}})
    });
    assert.equal(invalidShortcuts.response.ok, false);
    assert.equal(invalidShortcuts.body.error_code, "terminal_shortcuts_invalid");
    assert.deepEqual(JSON.parse(fs.readFileSync(runtimeFile, "utf8")).terminal.shortcut_keys, persistedTerminalSettings.shortcut_keys);
    console.log("PASS global terminal settings save independently and are normalized");

    const recycleDisabled = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ sftp_recycle_bin_enabled: false })
    });
    assert.equal(recycleDisabled.response.ok, true);
    assert.equal(recycleDisabled.body.saved.sftp_recycle_bin_enabled, false);
    assert.deepEqual(recycleDisabled.body.saved.listen_hosts, startupHosts);
    assert.equal(recycleDisabled.body.saved.listen_port, info.actual_port);
    assert.equal(recycleDisabled.body.saved.terminal.background_mode, "custom");
    assert.equal(recycleDisabled.body.saved.terminal.background_color, "#34abcd");
    assert.equal(recycleDisabled.body.saved.terminal.middle_mouse_action, "open_settings");
    assert.deepEqual(recycleDisabled.body.saved.terminal.shortcut_keys, persistedTerminalSettings.shortcut_keys);
    console.log("PASS SFTP recycle setting saves independently without listener validation");

    const floatingProgressDisabled = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ sftp_floating_progress_enabled: false })
    });
    assert.equal(floatingProgressDisabled.response.ok, true);
    assert.equal(floatingProgressDisabled.body.saved.sftp_floating_progress_enabled, false);
    assert.equal(floatingProgressDisabled.body.saved.sftp_recycle_bin_enabled, false);
    assert.equal(floatingProgressDisabled.body.saved.terminal.background_mode, "custom");
    console.log("PASS SFTP floating progress preference saves independently and defaults on");

    const notificationDisplaySaved = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ notification_display:{
        info:{enabled:false, duration_ms:1500},
        success:{enabled:true, duration_ms:4200},
        error:{enabled:true, duration_ms:12000},
        progress:{enabled:false, success_duration_ms:null, error_duration_ms:10000}
      } })
    });
    assert.equal(notificationDisplaySaved.response.ok, true);
    assert.deepEqual(notificationDisplaySaved.body.saved.notification_display, {
      info:{enabled:false, duration_ms:1500},
      success:{enabled:true, duration_ms:4200},
      error:{enabled:true, duration_ms:12000},
      progress:{enabled:false, success_duration_ms:null, error_duration_ms:10000}
    });
    assert.equal(notificationDisplaySaved.body.saved.sftp_floating_progress_enabled, false);
    assert.equal(notificationDisplaySaved.body.saved.desktop_notifications_enabled, true);
    console.log("PASS notification category visibility and durations persist independently");

    const desktopNotificationsDisabled = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ desktop_notifications_enabled: false })
    });
    assert.equal(desktopNotificationsDisabled.response.ok, true);
    assert.equal(desktopNotificationsDisabled.body.saved.desktop_notifications_enabled, false);
    assert.deepEqual(desktopNotificationsDisabled.body.saved.notification_display, notificationDisplaySaved.body.saved.notification_display);
    const desktopNotificationsEnabled = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ desktop_notifications_enabled: true })
    });
    assert.equal(desktopNotificationsEnabled.response.ok, true);
    assert.equal(desktopNotificationsEnabled.body.saved.desktop_notifications_enabled, true);
    assert.deepEqual(desktopNotificationsEnabled.body.saved.notification_display, notificationDisplaySaved.body.saved.notification_display);
    console.log("PASS desktop notification switch persists independently from page notification settings");

    const editorPolicySaved = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({
        sftp_text_editor_mode: "auto",
        sftp_double_click_file_action: "external",
        sftp_light_editor_threshold_mb: 18,
        sftp_external_edit_save_rule: "overwrite",
        sftp_external_edit_backup_enabled: false,
        sftp_download_concurrency: 5,
        sftp_upload_concurrency: 2
      })
    });
    assert.equal(editorPolicySaved.response.ok, true);
    assert.equal(editorPolicySaved.body.saved.sftp_text_editor_mode, "auto");
    assert.equal(editorPolicySaved.body.saved.sftp_double_click_file_action, "external");
    assert.equal(editorPolicySaved.body.saved.sftp_light_editor_threshold_mb, 18);
    assert.equal(editorPolicySaved.body.saved.sftp_external_edit_save_rule, "overwrite");
    assert.equal(editorPolicySaved.body.saved.sftp_external_edit_backup_enabled, false);
    assert.equal(editorPolicySaved.body.saved.sftp_download_concurrency, 5);
    assert.equal(editorPolicySaved.body.saved.sftp_upload_concurrency, 2);
    assert.equal(editorPolicySaved.body.saved.sftp_floating_progress_enabled, false);
    console.log("PASS SFTP editor and external-save policies persist independently");

    const generalSaved = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({
        sftp_max_open_file_size_mb: 12,
        sftp_download_directory:path.join(temporaryRoot, "downloads"),
        restore_workspace_tabs: false,
        ui_refresh_interval_ms:6000,
        sftp_active_status_poll_interval_ms:7000,
        sftp_background_status_poll_interval_ms:18000,
        vnc_local_image_poll_interval_ms:4000,
        vnc_remote_image_poll_interval_ms:3000
        ,host_performance_refresh_interval_ms:5000
        ,host_performance_history_hours:4
      })
    });
    assert.equal(generalSaved.response.ok, true);
    assert.equal(generalSaved.body.saved.sftp_max_open_file_size_mb, 12);
    assert.equal(generalSaved.body.saved.sftp_download_directory, path.join(temporaryRoot, "downloads"));
    assert.equal(generalSaved.body.saved.restore_workspace_tabs, false);
    assert.equal(generalSaved.body.saved.ui_refresh_interval_ms, 6000);
    assert.equal(generalSaved.body.saved.sftp_active_status_poll_interval_ms, 7000);
    assert.equal(generalSaved.body.saved.sftp_background_status_poll_interval_ms, 18000);
    assert.equal(generalSaved.body.saved.vnc_local_image_poll_interval_ms, 4000);
    assert.equal(generalSaved.body.saved.vnc_remote_image_poll_interval_ms, 3000);
    assert.equal(generalSaved.body.saved.host_performance_refresh_interval_ms, 5000);
    assert.equal(generalSaved.body.saved.host_performance_history_hours, 4);
    assert.equal(generalSaved.body.saved.sftp_recycle_bin_enabled, false);
    assert.equal(generalSaved.body.saved.sftp_floating_progress_enabled, false);
    console.log("PASS workspace restore and SFTP open limit save independently");
    const otherSaved = await request(base, "/api/runtime-settings", {method:"PUT", body:JSON.stringify({desktop_notifications_enabled:false})});
    assert.equal(otherSaved.body.saved.host_performance_refresh_interval_ms, 5000, "unrelated saves preserve the performance interval");
    assert.equal(otherSaved.body.saved.host_performance_history_hours, 4, "unrelated saves preserve the performance history window");
    const reread = await request(base, "/api/runtime-settings");
    assert.equal(reread.body.saved.host_performance_refresh_interval_ms, 5000, "the interval survives a fresh read");
    assert.equal(reread.body.saved.host_performance_history_hours, 4, "the history window survives a fresh read");

    const workspaceSaved = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({
        remote_desktop_quick_open_enabled: true,
        vnc_quick_open_new_window: false,
        workspace_toolbar_placement: {
          unsplit:{terminal:"tab", sftp:"header"},
          split:{terminal:"header", sftp:"tab"}
        }
      })
    });
    assert.equal(workspaceSaved.response.ok, true);
    assert.equal(workspaceSaved.body.saved.remote_desktop_quick_open_enabled, true);
    assert.equal(workspaceSaved.body.saved.vnc_quick_open_new_window, false);
    assert.deepEqual(workspaceSaved.body.saved.workspace_toolbar_placement, {
      unsplit:{terminal:"tab", sftp:"header"},
      split:{terminal:"header", sftp:"tab"}
    });
    assert.equal(workspaceSaved.body.saved.restore_workspace_tabs, false);
    assert.equal(workspaceSaved.body.saved.sftp_max_open_file_size_mb, 12);
    assert.equal(workspaceSaved.body.saved.sftp_floating_progress_enabled, false);
    console.log("PASS four workspace toolbar placements persist independently");

    const blocked = await listenWithAvailableFallback(["127.0.0.1"]);
    checkBlocker = blocked.server;
    const unavailable = await request(base, "/api/runtime-settings/check", {
      method: "POST",
      body: JSON.stringify({ listen_hosts: ["127.0.0.1"], listen_port: blocked.port })
    });
    assert.equal(unavailable.response.ok, true);
    assert.equal(unavailable.body.available, false);
    assert.equal(unavailable.body.occupied_by_current, false);
    assert.equal(unavailable.body.requested_port, blocked.port);
    assert.ok(unavailable.body.suggested_port > blocked.port);

    const rejectedSave = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ listen_hosts: ["127.0.0.1"], listen_port: blocked.port })
    });
    assert.equal(rejectedSave.response.status, 409);
    assert.equal(rejectedSave.body.available, false);
    console.log("PASS occupied external port is reported and rejected on save");

    const nextPort = await freePort();
    const saved = await request(base, "/api/runtime-settings", {
      method: "PUT",
      body: JSON.stringify({ listen_hosts: ["127.0.0.1"], listen_port: nextPort })
    });
    assert.equal(saved.response.ok, true);
    assert.deepEqual(saved.body.saved.listen_hosts, ["127.0.0.1"]);
    assert.equal(saved.body.saved.listen_port, nextPort);
    assert.equal(saved.body.saved.language, "en-US");
    assert.equal(saved.body.saved.sftp_recycle_bin_enabled, false);
    assert.equal(saved.body.saved.sftp_floating_progress_enabled, false);
    assert.equal(saved.body.saved.sftp_max_open_file_size_mb, 12);
    assert.equal(saved.body.saved.sftp_text_editor_mode, "auto");
    assert.equal(saved.body.saved.sftp_light_editor_threshold_mb, 18);
    assert.equal(saved.body.saved.sftp_external_edit_save_rule, "overwrite");
    assert.equal(saved.body.saved.sftp_external_edit_backup_enabled, false);
    assert.equal(saved.body.saved.sftp_download_concurrency, 5);
    assert.equal(saved.body.saved.sftp_upload_concurrency, 2);
    assert.equal(saved.body.saved.sftp_download_directory, path.join(temporaryRoot, "downloads"));
    assert.equal(saved.body.saved.restore_workspace_tabs, false);
    assert.deepEqual(saved.body.saved.workspace_toolbar_placement, {
      unsplit:{terminal:"tab", sftp:"header"},
      split:{terminal:"header", sftp:"tab"}
    });
    assert.equal(saved.body.saved.terminal.middle_mouse_action, "open_settings");
    assert.equal(saved.body.saved.terminal.background_mode, "custom");
    assert.equal(saved.body.saved.terminal.background_color, "#34abcd");
    assert.equal(saved.body.restart_required, true);
    console.log("PASS valid listener configuration saves for the next restart");

    const downloadSettings = await request(base, "/api/sftp/download-settings");
    assert.equal(downloadSettings.response.ok, true);
    assert.equal(downloadSettings.body.delivery_mode, "browser");
    assert.equal(downloadSettings.body.effective_directory, "");
    const cacheBefore = await request(base, "/api/cache");
    assert.equal(cacheBefore.response.ok, true);
    assert.equal(Number.isFinite(cacheBefore.body.bytes), true);
    const cacheCleared = await request(base, "/api/cache", {method:"DELETE", body:"{}"});
    assert.equal(cacheCleared.response.ok, true);
    assert.equal(cacheCleared.body.ok, true);
    console.log("PASS browser download delivery and cache management APIs are available without desktop integration");

    const shutdown = await request(base, "/api/shutdown", { method: "POST", body: "{}" });
    assert.equal(shutdown.response.ok, true);
    await waitForExit(child);
    assert.notEqual(child.exitCode, null, `Server did not exit. Output: ${childOutput}`);
  } finally {
    if (child && child.exitCode === null) child.kill();
    if (child) await waitForExit(child, 2000);
    await closeServer(checkBlocker);
    await closeServer(startupBlocker);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  for (const directory of temporaryRoots) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
  }
});
