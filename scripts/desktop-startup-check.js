const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createDesktopStorageTransition } = require("../desktop/storage-migration");

const root = path.resolve(__dirname, "..");
const desktopMainPath = path.join(root, "desktop", "main.js");
const desktopMainSource = fs.readFileSync(desktopMainPath, "utf8");
const desktopPreloadSource = fs.readFileSync(path.join(root, "desktop", "preload.js"), "utf8");
const workspaceBootstrap = fs.readFileSync(path.join(root, "frontend/src/shared/workspace-bootstrap.ts"), "utf8");
const readyMarker = "app.whenReady().then";
const readyIndex = desktopMainSource.indexOf(readyMarker);

assert.notEqual(readyIndex, -1, "desktop/main.js must contain the app.whenReady startup block");
assert.match(desktopMainSource, /org\.freedesktop\.Notifications/, "Linux notifications must verify the D-Bus service before showing");
assert.match(desktopMainSource, /desktopNotificationsAvailable\(\)/, "desktop notifications must use the availability probe");
assert.match(desktopMainSource, /startDesktopNotificationBridge\(\)/, "desktop startup must keep a main-process notification bridge active");
assert.match(desktopMainSource, /terma:notification-event/, "desktop notification events must be forwarded to the renderer");
assert.match(desktopPreloadSource, /onNotification\(callback\)/, "preload must expose the notification event bridge");
assert.match(desktopPreloadSource, /onNotificationAction\(callback\)/, "preload must expose notification actions without Node access");
assert.match(desktopPreloadSource, /setWindowTitle\(title\)[\s\S]*?terma:set-window-title/, "preload must expose the current resource title to the desktop window");
assert.match(desktopMainSource, /terma:set-window-title[\s\S]*?window !== mainWindow[\s\S]*?normalizeMainWindowTitle\(value\)[\s\S]*?window\.setTitle\(title\)/, "desktop window titles must stay scoped to the main renderer and normalize structural duplicates");
assert.match(workspaceBootstrap, /pollNotifications:\s*window\.termaDesktop\s*\?\s*undefined\s*:\s*\(\)\s*=>\s*pollNotifications\(\)/, "desktop startup must omit renderer notification polling from its TS background port");
assert.match(desktopMainSource, /termaDisplaySession:\s*localLinuxDisplaySession/, "Linux second launches must report their graphical session with the Terma field");
assert.match(desktopMainSource, /additionalData\?\.termaDisplaySession\s*\|\|\s*additionalData\?\.tunneldeskDisplaySession/, "Linux second launches must still accept the legacy TunnelDesk field");
assert.match(desktopMainSource, /stdio:\s*\["ignore",\s*"ignore",\s*"ignore",\s*"ipc"\]/, "display clients must keep an IPC focus channel");
assert.match(desktopMainSource, /function createStartupWindow\(/, "packaged startup must provide an immediate startup window");
assert.match(desktopMainSource, /if \(!app\.isPackaged \|\| shouldStartInTray\(settings\)/, "the startup window must stay limited to packaged foreground launches");
assert.match(desktopMainSource, /createStartupWindow\([\s\S]*?configureWindowsWindowIdentity\(window\)/, "the startup window must use the branded Windows app identity");
assert.match(desktopMainSource, /await window\.webContents\.capturePage\(\);[\s\S]*?window\.show\(\);\s*await window\.webContents\.capturePage\(\);/, "the startup window must confirm hidden and visible frames before backend loading");
assert.match(desktopMainSource, /mainWindow\.once\("show", closeStartupWindow\)/, "the splash must remain until the main window is shown");
assert.match(
  desktopMainSource.slice(readyIndex),
  /createStartupWindow\(readSettings\(\)\);[\s\S]*?try\s*\{\s*[\s\S]*?await startupWindowReady;[\s\S]*?ensureDesktopSettingsFile\(\);[\s\S]*?prepareRuntimeSettings\(\);[\s\S]*?loadBackend\(startupDesktopSettings\);[\s\S]*?\}\s*catch\s*\(error\)/,
  "desktop startup must paint the splash before storage preparation and backend imports, and catch failures"
);

const testableSource = `${desktopMainSource.slice(0, readyIndex)}
globalThis.__desktopStartupTestApi = {
  START_IN_TRAY_ARG,
  DISPLAY_CLIENT_ARG,
  DISPLAY_CLIENT_URL_ENV,
  DESKTOP_TOKEN_ENV,
  DISPLAY_CLIENT_AUTH_MESSAGE,
  DISPLAY_CLIENT_AUTH_TIMEOUT_MS,
  displayClientMode,
  PRODUCT_NAME,
  PRODUCT_ID,
  applyLoginSetting,
  shouldStartInTray,
  relaunchInForeground,
  createStartupWindow,
  getStartupWindowReady: () => startupWindowReady,
  closeStartupWindow,
  createWindow,
  configureWindowsWindowIdentity,
  configureWindowsShortcutIdentity,
  bringMainWindowToFront,
  showWindow,
  normalizeLinuxDisplaySession,
  captureLinuxDisplaySession,
  linuxDisplaySessionKey,
  displayClientEnvironment,
  requestDisplayClient,
  flushPendingDisplayClients,
  handleSecondInstance,
  handleDisplayClientControlMessage,
  startDisplayClient,
  buildAppMenu,
  registerDesktopClipboardHandlers,
  initializeDesktopSettingsFile,
  ensureDesktopSettingsFile,
  setDesktopInterfaceLanguage,
  handleDesktopInterfaceLanguage,
  getDesktopInterfaceLanguage: () => desktopInterfaceLanguage,
  isWindowsPortable,
  desktopStartupFailurePresentation,
  desktopNotificationAllowed,
  pollDesktopNotifications,
  startDesktopNotificationBridge,
  stopDesktopNotificationBridge,
  getDesktopNotificationCursor: () => desktopNotificationCursor,
  setDesktopNotificationFetch: handler => { globalThis.fetch = handler; },
  normalizeMainWindowTitle,
  userRuntimeRoot,
  legacyPackagedRoot,
  resolveRuntimePaths,
  prepareRuntimeSettings,
  desktopSettingsView,
  normalizeDesktopSettings,
  saveDesktopSettings,
  recoverPendingDesktopStorageMigration,
  setWebUrl: value => { webUrl = String(value || ""); },
  getWebUrl: () => webUrl,
  getPendingDisplayClientKeys: () => [...pendingDisplayClientSessions.keys()],
  getDisplayClientProcessKeys: () => [...displayClientProcesses.keys()],
  getDesktopAuthToken: () => desktopAuthToken,
  getPendingDisplayClientUrl: () => pendingDisplayClientUrl,
  getPendingStorageMigrationNotice: () => pendingStorageMigrationNotice
};`;

const temporaryRoots = [];
process.on("exit", () => {
  for (const directory of temporaryRoots) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
  }
});

function createHarness({
  platform = "win32",
  argv = null,
  settings = { startMinimizedToTray: true },
  isPackaged = true,
  wasOpenedAtLogin = false,
  env = {},
  persistSettings = true,
  singleInstanceLock = true,
  prepareFilesystem = null,
  startupIconError = null,
  startupLoadError = null,
  manualStartupPaint = false,
  startupFrameError = null,
  darkTheme = false,
  browserWindowClass = null
} = {}) {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-desktop-check-"));
  temporaryRoots.push(temporaryRoot);
  const userData = path.join(temporaryRoot, "user-data");
  const defaultExecPath = platform === "darwin"
    ? path.join(temporaryRoot, "Applications", "Terma.app", "Contents", "MacOS", "terma")
    : path.join(temporaryRoot, "installed", platform === "win32" ? "terma.exe" : "terma");
  const processArgv = argv || [defaultExecPath];
  fs.mkdirSync(path.dirname(processArgv[0]), { recursive: true });
  const state = {
    loginSettings: [],
    relaunchOptions: [],
    windows: [],
    appEvents: new Map(),
    processEvents: new Map(),
    appFocusCalls: [],
    appUserModelIds: [],
    shortcutWrites: [],
    shortcuts: new Map(),
    applicationMenus: [],
    ipcListeners: new Map(),
    ipcHandlers: new Map(),
    singleInstanceRequests: [],
    appExitCalls: [],
    appQuitCount: 0,
    errorBoxes: [],
    appPathOverrides: new Map(),
    spawnCalls: [],
    scheduledTimeouts: [],
    desktopCookies: [],
    startupPaintSteps: [],
    startupPaintWaiters: [],
    xServerRuntimeCreateCount: 0,
    temporaryRoot,
    userData,
    execPath: processArgv[0],
    settingsFile: path.join(userData, "desktop-settings.json")
  };
  state.startupLoadError = startupLoadError;
  const startupPaintStep = step => {
    state.startupPaintSteps.push(step);
    if (startupFrameError === step) return Promise.reject(new Error(`fixture ${step} failure`));
    if (manualStartupPaint) return new Promise(resolve => state.startupPaintWaiters.push(resolve));
    return Promise.resolve();
  };
  if (typeof prepareFilesystem === "function") prepareFilesystem(state);
  if (persistSettings) {
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(state.settingsFile, JSON.stringify(settings, null, 2), "utf8");
  }

  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.visible = false;
      this.showCount = 0;
      this.hideCount = 0;
      this.restoreCount = 0;
      this.focusCount = 0;
      this.moveTopCount = 0;
      this.alwaysOnTop = false;
      this.alwaysOnTopCalls = [];
      this.visibleOnAllWorkspacesCalls = [];
      this.minimized = false;
      this.destroyed = false;
      this.loadedUrl = "";
      this.onceHandlers = new Map();
      this.handlers = new Map();
      this.webContentsOnceHandlers = new Map();
      this.webContents = {
        id: 1,
        session: {
          on() {},
          cookies: {
            set: details => {
              state.desktopCookies.push(details);
              return Promise.resolve();
            }
          }
        },
        once: (event, handler) => {
          this.webContentsOnceHandlers.set(event, handler);
        },
        on() {},
        getURL: () => this.loadedUrl || "",
        executeJavaScript: () => startupPaintStep("prepare-frame"),
        capturePage: () => startupPaintStep(this.visible ? "visible-frame" : "hidden-frame"),
        setWindowOpenHandler: handler => {
          this.windowOpenHandler = handler;
        }
      };
      state.windows.push(this);
    }

    setAppDetails(details) {
      this.appDetails = details;
    }

    loadURL(url) {
      this.loadedUrl = url;
      if (state.startupLoadError === "sync") throw new Error("fixture synchronous startup load failure");
      if (state.startupLoadError === "async") return Promise.reject(new Error("fixture asynchronous startup load failure"));
      if (String(url).startsWith("data:text/html")) return startupPaintStep("load");
    }

    once(event, handler) {
      this.onceHandlers.set(event, handler);
    }

    on(event, handler) {
      this.handlers.set(event, handler);
    }

    emitOnce(event) {
      const handler = this.onceHandlers.get(event);
      assert.ok(handler, `missing ${event} handler`);
      this.onceHandlers.delete(event);
      handler();
    }

    emitWebContentsOnce(event) {
      const handler = this.webContentsOnceHandlers.get(event);
      assert.ok(handler, `missing webContents ${event} handler`);
      this.webContentsOnceHandlers.delete(event);
      handler();
    }

    show() {
      this.visible = true;
      this.showCount += 1;
      if (this.onceHandlers.has("show")) this.emitOnce("show");
    }

    hide() {
      this.visible = false;
      this.hideCount += 1;
    }

    isMinimized() {
      return this.minimized;
    }

    restore() {
      this.minimized = false;
      this.restoreCount += 1;
    }

    focus() {
      this.focusCount += 1;
    }

    isAlwaysOnTop() {
      return this.alwaysOnTop;
    }

    setAlwaysOnTop(value) {
      this.alwaysOnTop = Boolean(value);
      this.alwaysOnTopCalls.push(this.alwaysOnTop);
    }

    setVisibleOnAllWorkspaces(value) {
      this.visibleOnAllWorkspacesCalls.push(Boolean(value));
    }

    moveTop() {
      this.moveTopCount += 1;
    }

    isDestroyed() {
      return this.destroyed;
    }

    destroy() {
      this.destroyed = true;
      this.visible = false;
      if (this.onceHandlers.has("closed")) this.emitOnce("closed");
    }
  }

  const app = {
    isPackaged,
    setName() {},
    setPath: (name, value) => state.appPathOverrides.set(name, value),
    setAppUserModelId: value => state.appUserModelIds.push(value),
    setToastActivatorCLSID() {},
    requestSingleInstanceLock: value => {
      state.singleInstanceRequests.push(value);
      return singleInstanceLock;
    },
    on: (event, handler) => {
      const handlers = state.appEvents.get(event) || [];
      handlers.push(handler);
      state.appEvents.set(event, handlers);
    },
    exit: code => state.appExitCalls.push(code),
    quit: () => { state.appQuitCount += 1; },
    getPath: name => state.appPathOverrides.get(name) || (name === "userData" ? userData : path.join(temporaryRoot, name)),
    getLoginItemSettings: () => ({ wasOpenedAtLogin }),
    setLoginItemSettings: value => state.loginSettings.push(value),
    relaunch: value => state.relaunchOptions.push(value),
    focus: value => state.appFocusCalls.push(value)
  };

  const electron = {
    app,
    BrowserWindow: browserWindowClass || FakeBrowserWindow,
    Menu: {
      buildFromTemplate: template => template,
      setApplicationMenu: menu => state.applicationMenus.push(menu)
    },
    Notification: { isSupported: () => false },
    Tray: class {},
    dialog: {
      showErrorBox: (title, message) => state.errorBoxes.push({title, message})
    },
    ipcMain: {
      handle: (event, handler) => state.ipcHandlers.set(event, handler),
      on: (event, handler) => state.ipcListeners.set(event, handler)
    },
    nativeImage: {},
    nativeTheme: {shouldUseDarkColors:darkTheme},
    screen: {},
    shell: {
      openExternal() {},
      readShortcutLink(shortcutPath) {
        if (!state.shortcuts.has(shortcutPath)) throw new Error("fixture shortcut not found");
        return state.shortcuts.get(shortcutPath);
      },
      writeShortcutLink(shortcutPath, operation, details) {
        state.shortcutWrites.push({shortcutPath, operation, details});
        state.shortcuts.set(shortcutPath, details);
        fs.writeFileSync(shortcutPath, "fixture shortcut");
        return true;
      }
    }
  };

  const context = vm.createContext({
    Buffer,
    URL,
    console,
    clearInterval,
    clearTimeout: timerId => {
      const timer = state.scheduledTimeouts[timerId - 1];
      if (timer) timer.cancelled = true;
    },
    setInterval,
    fetch: async () => { throw new Error("unexpected desktop startup fixture fetch"); },
    setImmediate,
    setTimeout: (handler, delay) => {
      state.scheduledTimeouts.push({handler, delay, cancelled:false});
      return state.scheduledTimeouts.length;
    },
    __dirname: path.dirname(desktopMainPath),
    process: {
      argv: [...processArgv],
      env: { ...env },
      execPath: processArgv[0],
      platform,
      pid: process.pid,
      on: (event, handler) => state.processEvents.set(event, handler)
    },
    require(id) {
      if (id === "electron") return electron;
      if (id === "node:crypto") return { ...require("node:crypto"), randomBytes: size => Buffer.alloc(size, 0x5a) };
      if (id === "node:fs") return startupIconError ? {
        ...fs,
        readFileSync(file, ...args) {
          if (file === path.join(root, "desktop", "assets", "icon.png")) throw startupIconError;
          return fs.readFileSync(file, ...args);
        }
      } : fs;
      if (id === "node:path") return path;
      if (id === "node:child_process") return {
        spawn: (command, args, options) => {
          const handlers = new Map();
          const child = {
            exitCode: null,
            killed: false,
            killCount: 0,
            messages: [],
            once(event, handler) { handlers.set(event, handler); },
            send(message, callback) {
              this.messages.push(message);
              if (typeof callback === "function") callback(null);
            },
            kill() {
              this.killed = true;
              this.killCount += 1;
            },
            emit(event, value) {
              const handler = handlers.get(event);
              if (handler) handler(value);
            }
          };
          state.spawnCalls.push({ command, args, options, child });
          return child;
        },
        spawnSync: (command, args) => {
          return {status:1, stdout:"", stderr:""};
        }
      };
      if (id === "./browser-authorization-prompt") return require(path.join(root, "desktop", "browser-authorization-prompt.js"));
      if (id === "./local-terminal") return require(path.join(root, "desktop", "local-terminal.js"));
      if (id === "./native-sftp-drag") return {
        createNativeSftpDrag: () => ({
          probe: {available:false},
          capabilities: () => ({platform, sftpExternalDrag:"staged"}),
          dispose() {}
        })
      };
      if (id === "./remote-clients") return {
        createRemoteClientAdapter: () => ({
          diagnostics: () => ({platform, rdp:{available:false}, vnc:{available:false}}),
          open: async () => ({ok:true})
        })
      };
      if (id === "./xserver-runtime") return {
        createXServerRuntime: () => {
          state.xServerRuntimeCreateCount += 1;
          return {
            diagnostics: () => ({platform, installed:false, running:false}),
            start: async () => ({ok:true}),
            stop: async () => ({ok:true}),
            installXQuartz: async () => ({ok:true}),
            openXdmcp: async () => ({ok:true}),
            testXdmcp: async () => ({ok:true}),
            dispose: async () => {}
          };
        }
      };
      if (id === "./storage-migration") return require(path.join(root, "desktop", "storage-migration.js"));
      if (id === "./download-names") return require(path.join(root, "desktop", "download-names.js"));
      if (id === "../dist/shared/notification-id") return require(path.join(root, "dist", "shared", "notification-id.js"));
      throw new Error(`unexpected require in desktop startup check: ${id}`);
    }
  });

  vm.runInContext(testableSource, context, { filename: desktopMainPath });
  if (!context.__desktopStartupTestApi.displayClientMode) context.__desktopStartupTestApi.initializeDesktopSettingsFile();
  return { api: context.__desktopStartupTestApi, state };
}

if (require.main !== module) {
  module.exports = { createHarness };
  return;
}

function check(name, callback) {
  callback();
  console.log(`PASS ${name}`);
}

check("Windows source and packaged windows keep distinct branded identities and complete taskbar details", () => {
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma source checkout-"));
  temporaryRoots.push(sourceRoot);
  const sourceExecutable = path.join(sourceRoot, "node_modules", "electron", "dist", "electron.exe");
  for (const isPackaged of [false, true]) {
    const {api, state} = createHarness({isPackaged, argv:isPackaged ? null : [sourceExecutable, root]});
    api.createWindow();
    const window = state.windows[0];
    const appId = isPackaged ? "com.zmide.terma"
      : `com.zmide.terma.source.${require("node:crypto").createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0,16)}`;
    assert.equal(state.appUserModelIds.at(-1), appId);
    assert.equal(window.appDetails.appId, appId);
    assert.equal(window.appDetails.appIconPath, isPackaged ? state.execPath : path.join(root, "desktop", "assets", "icon.ico"));
    assert.equal(window.appDetails.appIconIndex, 0);
    assert.equal(window.appDetails.relaunchDisplayName, "Terma");
    assert.equal(window.appDetails.relaunchCommand, `"${state.execPath}"${isPackaged ? "" : ` "${root}"`}`);
    const auxiliary = {setAppDetails(details) { this.appDetails = details; }};
    api.configureWindowsWindowIdentity(auxiliary);
    assert.deepEqual(auxiliary.appDetails, window.appDetails);
  }
  assert.match(desktopMainSource, /createDetachedVncWindow[\s\S]*?configureWindowsWindowIdentity\(window\)/);
  for (const platform of ["darwin", "linux"]) {
    const {api, state} = createHarness({platform});
    api.createWindow();
    assert.equal(state.appUserModelIds.length, 0);
    assert.equal(state.windows[0].appDetails, undefined);
  }
  const portableRoot = path.join(sourceRoot, "portable folder");
  const portableExecutable = path.join(portableRoot, "Terma Portable.exe");
  for (const file of [portableExecutable, "relative.exe", `${portableExecutable}\" --invalid`, ""]) {
    const {api, state} = createHarness({env:{PORTABLE_EXECUTABLE_DIR:portableRoot, PORTABLE_EXECUTABLE_FILE:file}});
    api.createWindow();
    const details = state.windows[0].appDetails;
    const valid = file === portableExecutable;
    assert.equal(details.relaunchCommand, `"${valid ? portableExecutable : state.execPath}"`);
    assert.equal(details.appIconPath, valid ? portableExecutable : state.execPath);
  }
});

check("Windows notification shortcuts keep the Terma icon without changing unrelated or portable shortcuts", () => {
  for (const isPackaged of [false, true]) {
    const {api, state} = createHarness({isPackaged});
    const shortcutPath = path.join(state.temporaryRoot, "appData", "Microsoft", "Windows", "Start Menu", "Programs",
      isPackaged ? "Terma.lnk" : "Electron.lnk");
    api.configureWindowsShortcutIdentity();
    assert.equal(state.shortcutWrites.length, isPackaged ? 0 : 1);
    const appId = state.appUserModelIds.at(-1);
    fs.mkdirSync(path.dirname(shortcutPath), {recursive:true});
    fs.writeFileSync(shortcutPath, "fixture shortcut");
    state.shortcuts.set(shortcutPath, {target:state.execPath, appUserModelId:appId, args:"--keep-existing"});
    api.configureWindowsShortcutIdentity();
    const write = state.shortcutWrites.at(-1);
    assert.equal(write.operation, "update");
    assert.equal(write.details.icon, isPackaged ? state.execPath : path.join(root, "desktop", "assets", "icon.ico"));
    assert.equal(write.details.appUserModelId, appId);
    assert.equal(write.details.cwd, path.dirname(state.execPath));
    assert.equal(write.details.args, isPackaged ? "--keep-existing" : `"${root}"`);
    assert.equal(write.details.toastActivatorClsid, "{75F75A3C-FD87-47D7-B50D-15D5C636B26E}");
    const writeCount = state.shortcutWrites.length;
    for (const target of [
      {target:path.join(state.temporaryRoot, "other.exe"), appUserModelId:appId},
      {target:state.execPath, appUserModelId:"another.application"}
    ]) {
      state.shortcuts.set(shortcutPath, target);
      api.configureWindowsShortcutIdentity();
      assert.equal(state.shortcutWrites.length, writeCount, "another application's shortcut must be preserved");
    }
  }
  for (const options of [
    {platform:"linux"}, {platform:"darwin"},
    {env:{PORTABLE_EXECUTABLE_DIR:path.join(os.tmpdir(), "portable")}}
  ]) {
    const {api, state} = createHarness(options);
    api.configureWindowsShortcutIdentity();
    assert.equal(state.shortcutWrites.length, 0);
  }
});

check("Local terminal IPC accepts only the trusted desktop main frame", () => {
  const {api, state} = createHarness();
  api.setWebUrl("http://127.0.0.1:8099");
  api.createWindow();
  api.registerDesktopClipboardHandlers();
  const sender = state.windows[0].webContents;
  sender.mainFrame = {url:"http://127.0.0.1:8099/"};
  const start = state.ipcHandlers.get("terma:local-terminal-start");
  assert.throws(() => start({sender,senderFrame:sender.mainFrame}, {}), /LOCAL_TERMINAL_INVALID/);
  assert.throws(() => start({sender,senderFrame:{url:sender.mainFrame.url}}, {}), /SOURCE_DENIED/,
    "same-origin iframes do not inherit the main frame's execution capability");
  assert.throws(() => start({sender,senderFrame:{url:"https://untrusted.invalid/"}}, {}), /SOURCE_DENIED/);
  const other = {mainFrame:sender.mainFrame};
  assert.throws(() => start({sender:other,senderFrame:other.mainFrame}, {}), /SOURCE_DENIED/);
  const display = createHarness({platform:"linux",argv:["terma","--terma-display-client"]});
  display.api.setWebUrl("http://127.0.0.1:8099");
  display.api.createWindow({displayClient:true});
  display.api.registerDesktopClipboardHandlers();
  const displaySender = display.state.windows[0].webContents;
  displaySender.mainFrame = {url:"http://127.0.0.1:8099/"};
  assert.throws(() => display.state.ipcHandlers.get("terma:local-terminal-start")(
    {sender:displaySender,senderFrame:displaySender.mainFrame}, {}), /SOURCE_DENIED/);
});

check("Windows login startup receives the tray-only argument", () => {
  const { api, state } = createHarness();
  api.applyLoginSetting({ openAtLogin: true, startMinimizedToTray: true });
  assert.equal(state.loginSettings.length, 1);
  assert.equal(state.loginSettings[0].openAtLogin, true);
  assert.equal(state.loginSettings[0].path, state.execPath);
  assert.deepEqual(Array.from(state.loginSettings[0].args), [api.START_IN_TRAY_ARG]);
});

check("Windows foreground login startup omits the tray-only argument", () => {
  const { api, state } = createHarness();
  api.applyLoginSetting({ openAtLogin: true, startMinimizedToTray: false });
  assert.deepEqual(Array.from(state.loginSettings[0].args), []);
});

check("Existing Windows login settings are migrated during normal startup setup", () => {
  const { api, state } = createHarness({ settings: { openAtLogin: true, startMinimizedToTray: true } });
  api.buildAppMenu();
  assert.equal(state.loginSettings.length, 1);
  assert.equal(state.loginSettings[0].openAtLogin, true);
  assert.deepEqual(Array.from(state.loginSettings[0].args), [api.START_IN_TRAY_ARG]);
});

check("Packaged startup window waits for rendered content before becoming visible", () => {
  const { api, state } = createHarness({ settings:{startMinimizedToTray:false} });
  const window = api.createStartupWindow({startMinimizedToTray:false});
  assert.ok(window);
  assert.equal(window.options.show, false);
  assert.equal(window.options.title, "Terma");
  assert.equal(window.options.skipTaskbar, false);
  assert.equal(window.options.icon, path.join(root, "desktop", "assets", "icon.ico"));
  assert.equal(window.appDetails.appId, "com.zmide.terma");
  assert.equal(window.appDetails.appIconPath, state.execPath);
  assert.equal(window.appDetails.appIconIndex, 0);
  assert.equal(window.appDetails.relaunchDisplayName, "Terma");
  assert.equal(window.visible, false);
  assert.equal(window.showCount, 0);
  assert.match(window.loadedUrl, /^data:text\/html/);
  const html = decodeURIComponent(String(window.loadedUrl).split(",", 2)[1] || "");
  const embeddedIcon = html.match(/<img\b[^>]*\bsrc="data:image\/png;base64,([^"]+)"/);
  assert.ok(embeddedIcon, "the first startup frame must contain the bundled Terma image");
  assert.deepEqual(
    Buffer.from(embeddedIcon[1], "base64"),
    fs.readFileSync(path.join(root, "desktop", "assets", "icon.png")),
    "startup branding must use the same Terma image as the application"
  );
  assert.doesNotMatch(html, /<div class="mark">T<\/div>/);
  assert.equal(window.onceHandlers.has("ready-to-show"), false, "an early ready-to-show must not reveal a blank frame");
  assert.equal(window.options.webPreferences.backgroundThrottling, false);
  assert.equal(state.windows.length, 1);
});

check("Missing startup branding does not prevent the application from starting", () => {
  const { api, state } = createHarness({startupIconError:new Error("fixture missing startup icon")});
  assert.equal(api.createStartupWindow({startMinimizedToTray:false}), null);
  assert.equal(state.windows.length, 0);
  api.createWindow();
  assert.equal(state.windows.length, 1, "the main window must remain available when the splash cannot load");
});

check("Packaged startup window follows the persisted interface language", () => {
  const { api, state } = createHarness({
    settings:{startMinimizedToTray:false, interfaceLanguage:"en-US"}
  });
  api.setDesktopInterfaceLanguage("en-US", true);
  assert.equal(api.getDesktopInterfaceLanguage(), "en-US");
  const window = api.createStartupWindow({startMinimizedToTray:false, interfaceLanguage:"en-US"});
  assert.equal(window.options.title, "Terma");
  const html = decodeURIComponent(String(window.loadedUrl).split(",", 2)[1] || "");
  assert.match(html, />Terma is starting</);
  assert.match(html, /<title>Terma<\/title>/);
  assert.match(html, />Preparing services and workspace\.\.\.</);
  assert.equal(JSON.parse(fs.readFileSync(state.settingsFile, "utf8")).interfaceLanguage, "en-US");
});

check("Desktop application menu is hidden without changing tray menu setup", () => {
  const { api, state } = createHarness();
  api.buildAppMenu();
  assert.deepEqual(state.applicationMenus, [null]);
});

check("First desktop startup persists defaults so settings opens only once", () => {
  const { api, state } = createHarness({ platform:"linux", isPackaged:false, persistSettings:false });
  assert.equal(fs.existsSync(state.settingsFile), false);
  assert.equal(api.ensureDesktopSettingsFile(), true);
  assert.equal(fs.existsSync(state.settingsFile), true);
  assert.equal(JSON.parse(fs.readFileSync(state.settingsFile, "utf8")).dataMode, "project");
  assert.equal(api.ensureDesktopSettingsFile(), false);
});

check("Manual Windows launch remains visible even when login startup is configured for the tray", () => {
  const { api, state } = createHarness({
    argv: ["terma.exe"],
    settings: { startMinimizedToTray: true }
  });
  assert.equal(api.shouldStartInTray({ startMinimizedToTray: true }), false);
  api.createWindow();
  const window = state.windows[0];
  window.emitOnce("ready-to-show");
  assert.equal(window.visible, true);
  assert.equal(window.showCount, 1);
  assert.equal(window.hideCount, 0);
  assert.equal(window.restoreCount, 0);
  assert.equal(window.moveTopCount, 1);
  assert.equal(window.focusCount, 1);
  assert.equal(state.appFocusCalls.length, 1);
});

check("Desktop window uses the isolated native-theme bridge", () => {
  const { api, state } = createHarness();
  api.createWindow();
  const window = state.windows[0];
  assert.equal(window.options.webPreferences.contextIsolation, true);
  assert.equal(window.options.webPreferences.nodeIntegration, false);
  assert.equal(window.options.webPreferences.backgroundThrottling, false);
  assert.equal(window.options.webPreferences.preload, path.join(root, "desktop", "preload.js"));
});

check("Desktop interface language follows the trusted renderer immediately", () => {
  const { api, state } = createHarness({settings:{interfaceLanguage:"zh-CN"}});
  api.setWebUrl("http://127.0.0.1:8088");
  api.createWindow();
  api.handleDesktopInterfaceLanguage({
    senderFrame:{url:"http://127.0.0.1:8088/settings"}
  }, "en-US");
  assert.equal(api.getDesktopInterfaceLanguage(), "en-US");
  assert.equal(JSON.parse(fs.readFileSync(state.settingsFile, "utf8")).interfaceLanguage, "en-US");
  api.handleDesktopInterfaceLanguage({
    senderFrame:{url:"https://example.invalid/settings"}
  }, "zh-CN");
  assert.equal(api.getDesktopInterfaceLanguage(), "en-US");
});

check("Explicit Windows login launch starts in the tray", () => {
  const argv = ["terma.exe", "--start-in-tray"];
  const { api, state } = createHarness({ argv });
  assert.equal(api.shouldStartInTray({ startMinimizedToTray: true }), true);
  api.createWindow();
  const window = state.windows[0];
  window.emitOnce("ready-to-show");
  assert.equal(window.visible, false);
  assert.equal(window.showCount, 0);
  assert.equal(window.hideCount, 1);
  assert.equal(window.moveTopCount, 0);
  assert.equal(window.focusCount, 0);
  assert.equal(state.appFocusCalls.length, 0);
});

check("Foreground activation restores a minimized desktop window before focusing it", () => {
  const { api, state } = createHarness({ argv: ["terma.exe"] });
  api.createWindow();
  const window = state.windows[0];
  window.minimized = true;
  assert.equal(api.bringMainWindowToFront(), true);
  assert.equal(window.minimized, false);
  assert.equal(window.restoreCount, 1);
  assert.equal(window.showCount, 1);
  assert.equal(window.moveTopCount, 1);
  assert.equal(window.focusCount, 1);
});

check("Linux foreground activation raises a hidden window without leaving it always on top", () => {
  const { api, state } = createHarness({ platform: "linux", argv: ["terma"] });
  api.createWindow();
  const window = state.windows[0];
  window.hide();
  assert.equal(api.bringMainWindowToFront(), true);
  assert.equal(window.visible, true);
  assert.deepEqual(window.alwaysOnTopCalls, [true, false]);
  assert.deepEqual(window.visibleOnAllWorkspacesCalls, [true, false]);
  assert.equal(state.appFocusCalls.length, 0);
});

check("Linux single-instance registration includes the current DISPLAY session", () => {
  const { state } = createHarness({
    platform: "linux",
    env: {
      DISPLAY: ":0",
      XAUTHORITY: "/run/user/1000/xauth-main",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus"
    }
  });
  assert.equal(state.singleInstanceRequests.length, 1);
  const session = state.singleInstanceRequests[0].termaDisplaySession;
  assert.equal(session.DISPLAY, ":0");
  assert.equal(session.XAUTHORITY, "/run/user/1000/xauth-main");
  assert.equal(session.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
});

check("A second launch on the same Linux DISPLAY focuses the existing window", () => {
  const { api, state } = createHarness({ platform:"linux", argv:["terma"], env:{DISPLAY:":0"} });
  api.setWebUrl("http://127.0.0.1:8088");
  api.createWindow();
  const window = state.windows[0];
  assert.equal(state.desktopCookies.length, 1);
  assert.equal(state.desktopCookies[0].name, "td_desktop");
  assert.equal(state.desktopCookies[0].httpOnly, true);
  assert.equal(state.desktopCookies[0].sameSite, "strict");
  window.emitOnce("ready-to-show");
  window.hide();
  const secondInstance = state.appEvents.get("second-instance")?.[0];
  secondInstance(null, [], "", {tunneldeskDisplaySession:{DISPLAY:":0"}});
  assert.equal(window.visible, true);
  assert.equal(state.spawnCalls.length, 0);
  assert.equal(state.appFocusCalls.length, 0);
});

check("A second launch on another Linux DISPLAY queues one isolated display client until the backend is ready", () => {
  const { api, state } = createHarness({
    platform:"linux",
    env:{
      DISPLAY:":0",
      XAUTHORITY:"/run/user/1000/xauth-main",
      DBUS_SESSION_BUS_ADDRESS:"unix:path=/run/user/1000/main-bus",
      XDG_SESSION_ID:"4"
    }
  });
  const secondInstance = state.appEvents.get("second-instance")?.[0];
  const targetSession = {
    DISPLAY:":3",
    XAUTHORITY:"/run/user/1000/xauth-xdmcp",
    DBUS_SESSION_BUS_ADDRESS:"unix:path=/run/user/1000/xdmcp-bus",
    XDG_SESSION_ID:"8",
    XDG_SESSION_TYPE:"x11"
  };
  secondInstance(null, [], "", {termaDisplaySession:targetSession});
  assert.deepEqual(Array.from(api.getPendingDisplayClientKeys()), ["x11::3"]);
  assert.equal(state.spawnCalls.length, 0);

  api.setWebUrl("http://127.0.0.1:8088");
  assert.equal(api.flushPendingDisplayClients(), 1);
  assert.equal(state.spawnCalls.length, 1);
  const spawned = state.spawnCalls[0];
  assert.equal(spawned.command, state.execPath);
  assert.equal(spawned.args.includes(api.DISPLAY_CLIENT_ARG), true);
  assert.deepEqual(Array.from(spawned.options.stdio), ["ignore", "ignore", "ignore", "ipc"]);
  assert.equal(spawned.options.env.DISPLAY, ":3");
  assert.equal(spawned.options.env.XAUTHORITY, "/run/user/1000/xauth-xdmcp");
  assert.equal(spawned.options.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/xdmcp-bus");
  assert.equal(spawned.options.env[api.DISPLAY_CLIENT_URL_ENV], "http://127.0.0.1:8088/");
  assert.equal(spawned.options.env[api.DESKTOP_TOKEN_ENV], undefined);
  assert.equal(spawned.options.env.TUNNELDESK_DESKTOP_AUTH_TOKEN, undefined);
  assert.equal(spawned.child.messages.length, 1);
  assert.equal(spawned.child.messages[0].type, api.DISPLAY_CLIENT_AUTH_MESSAGE);
  assert.equal(spawned.child.messages[0].token, api.getDesktopAuthToken());

  secondInstance(null, [], "", {termaDisplaySession:targetSession});
  assert.equal(state.spawnCalls.length, 1);
  assert.equal(state.spawnCalls[0].child.messages.length, 2);
  assert.equal(state.spawnCalls[0].child.messages[1].type, "show");
  assert.deepEqual(Array.from(api.getDisplayClientProcessKeys()), ["x11::3"]);
});

check("Linux display-client mode skips the backend profile and handles an early focus request", () => {
  const { api, state } = createHarness({
    platform:"linux",
    argv:["terma", "--terma-display-client"],
    env:{
      DISPLAY:":3",
      TERMA_DISPLAY_CLIENT_URL:"http://127.0.0.1:8088",
      TERMA_DESKTOP_AUTH_TOKEN:"must-not-be-used"
    },
    persistSettings:false
  });
  assert.equal(api.displayClientMode, true);
  assert.equal(state.singleInstanceRequests.length, 0);
  assert.equal(state.xServerRuntimeCreateCount, 0);
  assert.notEqual(state.appPathOverrides.get("userData"), state.userData);
  assert.equal(state.appPathOverrides.get("sessionData"), state.appPathOverrides.get("userData"));
  assert.equal(fs.existsSync(state.settingsFile), false);

  const message = state.processEvents.get("message");
  assert.equal(typeof message, "function");
  message({type:"show"});
  assert.equal(state.windows.length, 0);
  assert.equal(api.startDisplayClient(), true);
  assert.equal(api.getWebUrl(), "");
  assert.equal(api.getDesktopAuthToken(), "");
  assert.equal(api.getPendingDisplayClientUrl(), "http://127.0.0.1:8088/");
  assert.equal(state.windows.length, 0);
  message({type:api.DISPLAY_CLIENT_AUTH_MESSAGE, token:"a".repeat(43)});
  assert.equal(api.getWebUrl(), "http://127.0.0.1:8088/");
  assert.equal(state.windows.length, 1);
  assert.equal(state.ipcListeners.has("terma:capabilities"), true);
  assert.equal(state.ipcListeners.has("terma:set-theme"), true);
  const window = state.windows[0];
  window.emitWebContentsOnce("did-finish-load");
  const revealTimer = state.scheduledTimeouts.find(timer => timer.delay === 120 && !timer.cancelled);
  assert.ok(revealTimer, "display client must schedule a did-finish-load reveal fallback");
  revealTimer.handler();
  assert.equal(window.visible, true);
  assert.equal(state.appFocusCalls.length, 0);
  assert.equal(fs.existsSync(state.settingsFile), false);
});

check("Linux display-client mode still accepts legacy TunnelDesk arguments and environment", () => {
  const { api, state } = createHarness({
    platform:"linux",
    argv:["tunneldesk", "--tunneldesk-display-client"],
    env:{
      DISPLAY:":4",
      TUNNELDESK_DISPLAY_CLIENT_URL:"http://127.0.0.1:8090",
      TUNNELDESK_DESKTOP_AUTH_TOKEN:"legacy-token-must-not-be-used"
    },
    persistSettings:false
  });
  assert.equal(api.displayClientMode, true);
  assert.equal(api.startDisplayClient(), true);
  assert.equal(state.windows.length, 0);
  state.processEvents.get("message")({type:api.DISPLAY_CLIENT_AUTH_MESSAGE, token:"b".repeat(43)});
  assert.equal(api.getWebUrl(), "http://127.0.0.1:8090/");
  assert.equal(state.windows.length, 1);
  assert.equal(state.xServerRuntimeCreateCount, 0);
});

check("Linux display-client mode rejects an invalid IPC token before opening a window", () => {
  const { api, state } = createHarness({
    platform:"linux",
    argv:["terma", "--terma-display-client"],
    env:{TERMA_DISPLAY_CLIENT_URL:"http://127.0.0.1:8088"},
    persistSettings:false
  });
  assert.equal(api.startDisplayClient(), true);
  state.processEvents.get("message")({type:api.DISPLAY_CLIENT_AUTH_MESSAGE, token:"short"});
  assert.equal(state.windows.length, 0);
  assert.deepEqual(state.appExitCalls, [1]);
  assert.match(state.errorBoxes[0].message, /认证令牌无效/);
});

check("Linux display-client mode exits when the IPC token does not arrive", () => {
  const { api, state } = createHarness({
    platform:"linux",
    argv:["terma", "--terma-display-client"],
    env:{TERMA_DISPLAY_CLIENT_URL:"http://127.0.0.1:8088"},
    persistSettings:false
  });
  assert.equal(api.startDisplayClient(), true);
  const timeout = state.scheduledTimeouts.find(timer => timer.delay === api.DISPLAY_CLIENT_AUTH_TIMEOUT_MS && !timer.cancelled);
  assert.ok(timeout, "display client must fail closed when the IPC token never arrives");
  timeout.handler();
  assert.equal(state.windows.length, 0);
  assert.deepEqual(state.appExitCalls, [1]);
  assert.match(state.errorBoxes[0].message, /等待桌面认证令牌超时/);
});

check("Second launch before the first window exists waits for ready-to-show", () => {
  const { api, state } = createHarness({ platform: "linux", argv: ["terma"] });
  const secondInstance = state.appEvents.get("second-instance")?.[0];
  assert.equal(typeof secondInstance, "function");
  secondInstance();
  assert.equal(state.windows.length, 0);
  api.createWindow();
  const window = state.windows[0];
  window.emitOnce("ready-to-show");
  assert.equal(window.visible, true);
  assert.equal(window.loadedUrl, "");
});

check("Second launch reveals a hidden Linux window", () => {
  const { api, state } = createHarness({ platform: "linux", argv: ["terma"] });
  api.createWindow();
  const window = state.windows[0];
  window.emitOnce("ready-to-show");
  window.hide();
  const secondInstance = state.appEvents.get("second-instance")?.[0];
  secondInstance();
  assert.equal(window.visible, true);
  assert.equal(window.alwaysOnTop, false);
});

check("macOS only starts in the tray for an actual login launch", () => {
  const loginLaunch = createHarness({ platform: "darwin", wasOpenedAtLogin: true });
  const manualLaunch = createHarness({ platform: "darwin", wasOpenedAtLogin: false });
  assert.equal(loginLaunch.api.shouldStartInTray({ startMinimizedToTray: true }), true);
  assert.equal(manualLaunch.api.shouldStartInTray({ startMinimizedToTray: true }), false);
});

check("macOS manual launch reveals after page load when ready-to-show is missing", () => {
  const { api, state } = createHarness({
    platform: "darwin",
    wasOpenedAtLogin: false,
    settings: { startMinimizedToTray: false }
  });
  api.createWindow();
  const window = state.windows[0];
  window.emitWebContentsOnce("did-finish-load");
  const revealTimer = state.scheduledTimeouts.find(timer => timer.delay === 120 && !timer.cancelled);
  assert.ok(revealTimer, "manual macOS launch must schedule a page-load reveal fallback");
  revealTimer.handler();
  assert.equal(window.visible, true);
  assert.equal(window.showCount, 1);
  assert.equal(state.appFocusCalls.length, 1);
  assert.equal(state.appFocusCalls[0].steal, true);
});

check("macOS login launch stays hidden when page load precedes ready-to-show", () => {
  const { api, state } = createHarness({
    platform: "darwin",
    wasOpenedAtLogin: true,
    settings: { startMinimizedToTray: true }
  });
  api.createWindow();
  const window = state.windows[0];
  window.emitWebContentsOnce("did-finish-load");
  assert.equal(state.scheduledTimeouts.some(timer => timer.delay === 120 && !timer.cancelled), false);
  assert.equal(window.visible, false);
  window.emitOnce("ready-to-show");
  assert.equal(window.hideCount, 1);
  assert.equal(window.visible, false);
});

check("Relaunch removes every tray-only argument and preserves other arguments", () => {
  const { api, state } = createHarness({
    argv: ["terma.exe", "app.asar", "--start-in-tray", "--inspect=9229", "--start-in-tray"]
  });
  api.relaunchInForeground();
  assert.equal(state.relaunchOptions.length, 1);
  assert.deepEqual(Array.from(state.relaunchOptions[0].args), ["app.asar", "--inspect=9229"]);
});

check("Unpackaged desktop keeps the repository runtime directories", () => {
  const { api } = createHarness({ isPackaged: false, persistSettings: false });
  const paths = api.resolveRuntimePaths({ dataMode: "project", customDataDir: "" });
  assert.equal(paths.dataDir, path.join(root, "data"));
  assert.equal(paths.sshDir, path.join(root, ".ssh"));
});

check("Packaged desktop defaults to the user runtime directory", () => {
  const { api, state } = createHarness({ platform: "linux", persistSettings: false });
  const settings = api.prepareRuntimeSettings();
  const paths = api.resolveRuntimePaths(settings);
  assert.equal(settings.dataMode, "user");
  assert.equal(paths.dataDir, path.join(state.userData, "runtime", "data"));
  assert.equal(paths.sshDir, path.join(state.userData, "runtime", ".ssh"));
  assert.equal(api.desktopSettingsView().project_mode_available, false);
});

check("Packaged desktop preserves an explicitly configured custom runtime directory", () => {
  const customRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-custom-runtime-check-"));
  temporaryRoots.push(customRoot);
  const { api } = createHarness({
    platform: "linux",
    settings: { dataMode: "custom", customDataDir: customRoot }
  });
  const settings = api.prepareRuntimeSettings();
  const paths = api.resolveRuntimePaths(settings);
  assert.equal(settings.dataMode, "custom");
  assert.equal(settings.customDataDir, customRoot);
  assert.equal(paths.dataDir, path.join(customRoot, "data"));
  assert.equal(paths.sshDir, path.join(customRoot, ".ssh"));
});

check("Desktop startup completes an interrupted data path migration before opening the database", () => {
  const { api, state } = createHarness({platform:"win32", settings:{dataMode:"custom", customDataDir:"C:\\placeholder"}});
  const sourceRoot = path.join(state.temporaryRoot, "source-runtime");
  const targetRoot = path.join(state.temporaryRoot, "target-runtime");
  const sourceSettings = {dataMode:"custom", customDataDir:sourceRoot, minimizeToTray:true};
  const targetSettings = {dataMode:"custom", customDataDir:targetRoot, minimizeToTray:true};
  fs.mkdirSync(path.join(sourceRoot, "data"), {recursive:true});
  fs.mkdirSync(path.join(sourceRoot, ".ssh"), {recursive:true});
  fs.writeFileSync(path.join(sourceRoot, "data", "tunnels.db"), "active database", "utf8");
  fs.writeFileSync(path.join(sourceRoot, ".ssh", "id_ed25519"), "active key", "utf8");
  const transition = createDesktopStorageTransition(
    sourceSettings,
    targetSettings,
    api.resolveRuntimePaths(sourceSettings),
    api.resolveRuntimePaths(targetSettings)
  );
  fs.writeFileSync(state.settingsFile, JSON.stringify({...sourceSettings, pendingStorageMigration:transition}, null, 2), "utf8");

  const recovered = api.prepareRuntimeSettings();
  const persisted = JSON.parse(fs.readFileSync(state.settingsFile, "utf8"));
  assert.equal(recovered.dataMode, "custom");
  assert.equal(recovered.customDataDir, targetRoot);
  assert.equal(recovered.lastStorageMigration.status, "migrated");
  assert.equal(Object.hasOwn(recovered, "pendingStorageMigration"), false);
  assert.equal(Object.hasOwn(persisted, "pendingStorageMigration"), false);
  assert.equal(fs.readFileSync(path.join(targetRoot, "data", "tunnels.db"), "utf8"), "active database");
  assert.equal(fs.readFileSync(path.join(targetRoot, ".ssh", "id_ed25519"), "utf8"), "active key");
  assert.equal(fs.readFileSync(path.join(sourceRoot, "data", "tunnels.db"), "utf8"), "active database");
  assert.match(api.getPendingStorageMigrationNotice(), /原目录仍保留|original directory was preserved/i);
});

check("Windows portable uses PORTABLE_EXECUTABLE_DIR instead of its temporary executable", () => {
  const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-portable-check-"));
  temporaryRoots.push(portableRoot);
  const { api, state } = createHarness({
    platform: "win32",
    env: { PORTABLE_EXECUTABLE_DIR: portableRoot },
    settings: { dataMode: "project" }
  });
  const settings = api.prepareRuntimeSettings();
  const paths = api.resolveRuntimePaths(settings);
  assert.equal(api.isWindowsPortable(), true);
  assert.equal(paths.dataDir, path.join(portableRoot, "data"));
  assert.equal(paths.sshDir, path.join(portableRoot, ".ssh"));
  assert.notEqual(path.dirname(state.execPath), portableRoot);
  assert.equal(api.desktopSettingsView().project_mode_available, true);
});

check("Windows portable explains unsupported ACL storage without hiding the safety stop", () => {
  const portableRoot = fs.mkdtempSync(path.join(os.tmpdir(), "terma-portable-acl-check-"));
  temporaryRoots.push(portableRoot);
  const { api } = createHarness({
    platform:"win32",
    env:{PORTABLE_EXECUTABLE_DIR:portableRoot},
    settings:{dataMode:"project"}
  });
  const dataDir = path.join(portableRoot, "data");
  const presentation = api.desktopStartupFailurePresentation({
    code:"INSECURE_STORAGE_PERMISSIONS",
    path:dataDir,
    detail:"The file system does not support ACLs.",
    failure_kind:"unsupported-acl",
    message:`无法收紧 Terma 数据权限：${dataDir}`
  }, {dataDir});
  assert.match(presentation.title, /数据目录权限不受支持|data-directory permissions are unsupported/i);
  assert.match(presentation.message, /Windows 便携版|Windows portable edition/i);
  assert.match(presentation.message, /NTFS/);
  assert.match(presentation.message, /FAT32(?:、|,\s*)exFAT/);
  assert.match(presentation.message, /没有修改或删除现有连接数据|did not modify or delete existing connection data/i);
  assert.match(presentation.message, new RegExp(dataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

check("Windows ACL startup errors follow the persisted English interface language", () => {
  const { api } = createHarness({
    platform:"win32",
    settings:{dataMode:"project", interfaceLanguage:"en-US"}
  });
  const presentation = api.desktopStartupFailurePresentation({
    code:"INSECURE_STORAGE_PERMISSIONS",
    detail:"The file system does not support ACLs.",
    failure_kind:"unsupported-acl",
    message:"The data directory permissions could not be restricted"
  }, {dataDir:"C:\\Terma\\data", language:"en-US"});
  assert.match(presentation.title, /permissions are unsupported/);
  assert.match(presentation.message, /Windows desktop edition/);
  assert.match(presentation.message, /Use a local NTFS path/);
  assert.doesNotMatch(presentation.message, /处理方法|便携版/);
});

check("macOS migrates legacy app data before selecting the user runtime", () => {
  const { api, state } = createHarness({ platform: "darwin", settings: { dataMode: "project" } });
  const legacyRoot = api.legacyPackagedRoot();
  const legacyData = path.join(legacyRoot, "data");
  const legacySsh = path.join(legacyRoot, ".ssh");
  fs.mkdirSync(legacyData, { recursive: true });
  fs.mkdirSync(legacySsh, { recursive: true });
  fs.writeFileSync(path.join(legacyData, "tunnels.db"), "legacy database", "utf8");
  fs.writeFileSync(path.join(legacyData, "security.json"), "legacy security", "utf8");
  fs.writeFileSync(path.join(legacyData, "web.pid"), "123", "utf8");
  fs.writeFileSync(path.join(legacyData, "web.url"), "http://old", "utf8");
  fs.writeFileSync(path.join(legacyData, "web.json"), "{}", "utf8");
  fs.writeFileSync(path.join(legacySsh, "id_ed25519"), "legacy key", "utf8");

  const settings = api.prepareRuntimeSettings();
  const targetRoot = path.join(state.userData, "runtime");
  assert.equal(settings.dataMode, "user");
  assert.equal(settings.storageMigrationVersion, 2);
  assert.equal(settings.lastStorageMigration.status, "migrated");
  assert.equal(fs.readFileSync(path.join(targetRoot, "data", "tunnels.db"), "utf8"), "legacy database");
  assert.equal(fs.readFileSync(path.join(targetRoot, "data", "security.json"), "utf8"), "legacy security");
  assert.equal(fs.readFileSync(path.join(targetRoot, ".ssh", "id_ed25519"), "utf8"), "legacy key");
  assert.equal(fs.existsSync(path.join(targetRoot, "data", "web.pid")), false);
  assert.equal(fs.existsSync(path.join(targetRoot, "data", "web.url")), false);
  assert.equal(fs.existsSync(path.join(targetRoot, "data", "web.json")), false);
  assert.equal(fs.existsSync(path.join(legacyData, "tunnels.db")), true);
  assert.equal(JSON.parse(fs.readFileSync(state.settingsFile, "utf8")).dataMode, "user");
  assert.match(api.getPendingStorageMigrationNotice(), /已从旧程序目录迁移|migrated from the old program directory/i);
});

check("Migration conflict keeps user data and backs up the complete legacy runtime", () => {
  const { api, state } = createHarness({ platform: "darwin", settings: { dataMode: "project" } });
  const legacyRoot = api.legacyPackagedRoot();
  const targetRoot = path.join(state.userData, "runtime");
  fs.mkdirSync(path.join(legacyRoot, "data", "logs"), { recursive: true });
  fs.mkdirSync(path.join(legacyRoot, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(targetRoot, "data"), { recursive: true });
  fs.writeFileSync(path.join(legacyRoot, "data", "tunnels.db"), "legacy database", "utf8");
  fs.writeFileSync(path.join(legacyRoot, "data", "logs", "legacy.log"), "legacy log", "utf8");
  fs.writeFileSync(path.join(legacyRoot, "data", "web.pid"), "456", "utf8");
  fs.writeFileSync(path.join(legacyRoot, ".ssh", "id_rsa"), "legacy key", "utf8");
  fs.writeFileSync(path.join(targetRoot, "data", "tunnels.db"), "current user database", "utf8");

  const settings = api.prepareRuntimeSettings();
  const backupRoot = settings.lastStorageMigration.backupRoot;
  assert.equal(settings.dataMode, "user");
  assert.equal(settings.lastStorageMigration.status, "conflict-backed-up");
  assert.equal(fs.readFileSync(path.join(targetRoot, "data", "tunnels.db"), "utf8"), "current user database");
  assert.equal(fs.readFileSync(path.join(backupRoot, "data", "tunnels.db"), "utf8"), "legacy database");
  assert.equal(fs.readFileSync(path.join(backupRoot, "data", "logs", "legacy.log"), "utf8"), "legacy log");
  assert.equal(fs.readFileSync(path.join(backupRoot, ".ssh", "id_rsa"), "utf8"), "legacy key");
  assert.equal(fs.existsSync(path.join(backupRoot, "data", "web.pid")), false);
  assert.equal(fs.existsSync(path.join(legacyRoot, "data", "tunnels.db")), true);
  assert.match(path.basename(backupRoot), /^migration-conflict-backup-/);
  assert.match(api.getPendingStorageMigrationNotice(), /继续使用用户目录|continue using the user directory/i);
});

check("Desktop background notifications respect global mode and severity switches", () => {
  const { api } = createHarness();
  assert.equal(api.desktopNotificationAllowed({level:"success"}, {mode:"on", success:true}), true);
  assert.equal(api.desktopNotificationAllowed({level:"error"}, {mode:"on", error:false}), false);
  assert.equal(api.desktopNotificationAllowed({level:"info"}, {mode:"muted", info:true}), false);
  assert.equal(api.desktopNotificationAllowed({level:"success"}, {mode:"off", success:true}), false);
});

check("Desktop resource titles remove only structural endpoint and protocol duplication", () => {
  const { api } = createHarness();
  assert.equal(
    api.normalizeMainWindowTitle("Terma · 210.10.1.134:22 · SFTP · 210.10.1.134 · SFTP"),
    "210.10.1.134:22 · SFTP · Terma"
  );
  assert.equal(
    api.normalizeMainWindowTitle("Terma · server.example:22 · SFTP · Production · SFTP #2"),
    "server.example:22 · SFTP #2 · Production · Terma"
  );
  assert.equal(
    api.normalizeMainWindowTitle("Terma · 210.10.1.134:5900 · VNC · 210.10.1.134"),
    "210.10.1.134:5900 · VNC · Terma"
  );
  assert.equal(
    api.normalizeMainWindowTitle("Terma · server.example:22 · Terminal · Backup Backup"),
    "server.example:22 · Terminal · Backup Backup · Terma"
  );
  assert.equal(
    api.normalizeMainWindowTitle("server.example:22 · SFTP · Production · Terma"),
    "server.example:22 · SFTP · Production · Terma"
  );
});

async function checkStartupPaintGate() {
  const foreground = createHarness({settings:{startMinimizedToTray:false}, manualStartupPaint:true});
  const window = foreground.api.createStartupWindow({startMinimizedToTray:false});
  let ready = false;
  const painted = foreground.api.getStartupWindowReady().then(() => { ready = true; });
  await Promise.resolve();
  assert.equal(ready, false, "backend startup must wait while the splash has not painted");
  for (const step of ["load", "prepare-frame", "hidden-frame"]) {
    assert.equal(window.visible, false, `the splash must remain hidden during ${step}`);
    assert.equal(foreground.state.startupPaintSteps.at(-1), step);
    foreground.state.startupPaintWaiters.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(window.visible, true);
  assert.equal(ready, false, "the native window must be shown before backend startup resumes");
  assert.equal(foreground.state.startupPaintSteps.at(-1), "visible-frame");
  foreground.state.startupPaintWaiters.shift()();
  await painted;
  assert.equal(ready, true);
  assert.equal(foreground.state.scheduledTimeouts.find(timer => timer.delay === 3000).cancelled, true);
  console.log("PASS Packaged startup yields until the splash has painted and been shown");

  const handoff = createHarness();
  const splash = handoff.api.createStartupWindow();
  await handoff.api.getStartupWindowReady();
  handoff.api.setWebUrl("http://127.0.0.1:8088");
  handoff.api.createWindow();
  const main = handoff.state.windows[1];
  main.emitWebContentsOnce("did-finish-load");
  assert.equal(splash.isDestroyed(), false, "page load must not remove the splash before the main window appears");
  main.emitOnce("ready-to-show");
  assert.equal(main.visible, true);
  assert.equal(splash.isDestroyed(), true);
  console.log("PASS The main window replaces the splash only when it is visible");

  for (const failure of ["closed", "render-process-gone", "timeout"]) {
    const {api, state} = createHarness();
    const splash = api.createStartupWindow();
    const completed = api.getStartupWindowReady();
    if (failure === "closed") splash.emitOnce("closed");
    else if (failure === "render-process-gone") splash.emitWebContentsOnce("render-process-gone");
    else state.scheduledTimeouts.find(timer => timer.delay === 3000).handler();
    await completed;
    assert.equal(splash.visible, false);
    console.log(`PASS Startup continues when the splash cannot paint: ${failure}`);
  }

  for (const mode of ["sync", "async"]) {
    const {api, state} = createHarness({startupLoadError:mode});
    const splash = api.createStartupWindow();
    await api.getStartupWindowReady();
    assert.equal(splash.visible, false);
    assert.equal(state.scheduledTimeouts.find(timer => timer.delay === 3000).cancelled, true);
    console.log(`PASS Startup continues after ${mode} splash load failure`);
  }

  for (const step of ["prepare-frame", "hidden-frame", "visible-frame"]) {
    const {api, state} = createHarness({startupFrameError:step});
    const splash = api.createStartupWindow();
    await api.getStartupWindowReady();
    assert.equal(splash.isDestroyed(), true);
    assert.equal(state.scheduledTimeouts.find(timer => timer.delay === 3000).cancelled, true);
    console.log(`PASS Startup continues after ${step} failure`);
  }

  for (const platform of ["win32", "darwin", "linux"]) {
    const {api} = createHarness({platform, darkTheme:true});
    const splash = api.createStartupWindow();
    assert.equal(splash.options.backgroundColor, "#17202a");
    await api.getStartupWindowReady();
    assert.equal(splash.visible, true);
  }
  console.log("PASS Desktop platforms use the dark startup background before the page renders");

  const stalled = createHarness({manualStartupPaint:true});
  const stalledSplash = stalled.api.createStartupWindow();
  stalled.state.scheduledTimeouts.find(timer => timer.delay === 3000).handler();
  await stalled.api.getStartupWindowReady();
  stalled.state.startupPaintWaiters.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stalledSplash.showCount, 0, "late frames must not reopen a timed-out splash");
  assert.equal(stalledSplash.isDestroyed(), true);

  for (const options of [
    {isPackaged:false},
    {argv:["terma.exe", "--start-in-tray"], settings:{startMinimizedToTray:true}},
    {platform:"darwin", wasOpenedAtLogin:true, settings:{startMinimizedToTray:true}}
  ]) {
    const {api, state} = createHarness(options);
    assert.equal(api.createStartupWindow(), null);
    await api.getStartupWindowReady();
    assert.equal(state.windows.length, 0);
  }
  console.log("PASS Source and tray-only launches skip the splash without a startup delay");
}

async function checkDesktopNotificationPolling() {
  const { api, state } = createHarness();
  api.initializeDesktopSettingsFile();
  api.setWebUrl("http://127.0.0.1:64999");
  api.createWindow();
  const window = state.windows[0];
  const sent = [], since = [];
  window.webContents.send = (channel, data) => sent.push({ channel, data });
  window.isVisible = () => true;
  window.isFocused = () => true;
  window.isMinimized = () => false;
  let events = [{ id:"179999999999999991", title:"existing" }, { id:"179999999999999990", title:"older" }];
  api.setDesktopNotificationFetch(async url => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/notifications") {
      since.push(parsed.searchParams.get("since"));
      return { ok:true, json:async () => events };
    }
    if (parsed.pathname === "/api/security") return { ok:true, json:async () => ({ notification_mode:"on" }) };
    if (parsed.pathname === "/api/runtime-settings") return { ok:true, json:async () => ({ saved:{ language:"zh-CN", notification_display:{} } }) };
    throw new Error(`unexpected desktop notification fixture request: ${parsed.pathname}`);
  });
  await api.pollDesktopNotifications();
  assert.equal(api.getDesktopNotificationCursor(), "179999999999999991");
  assert.equal(sent.length, 0, "baseline must not replay old notifications");
  assert.equal(since.at(-1), "0");
  events = [{ id:"179999999999999990", title:"older" }, { id:"179999999999999992", title:"new" }, { id:"179999999999999992", title:"duplicate" }];
  await api.pollDesktopNotifications();
  assert.equal(api.getDesktopNotificationCursor(), "179999999999999992");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, "terma:notification-event");
  assert.equal(sent[0].data.event.id, "179999999999999992");
  assert.equal(sent[0].data.display, true);
  assert.equal(since.at(-1), "179999999999999991", "cursor must be sent as exact decimal text");
  await api.pollDesktopNotifications();
  assert.equal(sent.length, 1, "replayed/older IDs must not notify twice");
  assert.equal(since.at(-1), "179999999999999992");
  // Restarting the bridge re-establishes a baseline without replaying history.
  events = [{ id:"179999999999999993", title:"arrived before restart" }];
  api.startDesktopNotificationBridge();
  for (let index = 0; index < 8 && since.at(-1) !== "179999999999999992"; index++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(since.at(-1), "179999999999999992");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.getDesktopNotificationCursor(), "179999999999999993");
  assert.equal(sent.length, 1, "restart baseline must not replay or duplicate");
  api.stopDesktopNotificationBridge();
  events = [{ id:"179999999999999994", title:"after restart" }];
  await api.pollDesktopNotifications();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].data.event.id, "179999999999999994");
  // In the background the renderer receives display:false and the main
  // process handles native delivery under the existing preference policy.
  window.isVisible = () => false;
  events = [{ id:"179999999999999995", title:"background" }, { id:"bogus", title:"invalid" }];
  await api.pollDesktopNotifications();
  assert.equal(sent.length, 3);
  assert.equal(sent[2].data.display, false);
  assert.equal(sent[2].data.event.id, "179999999999999995");
  assert.equal(api.getDesktopNotificationCursor(), "179999999999999995");
  console.log("PASS Desktop notification polling keeps exact IDs across baseline, replay, restart and background delivery");
}

checkStartupPaintGate().then(checkDesktopNotificationPolling).then(() => {
  console.log("Desktop startup semantics passed.");
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
