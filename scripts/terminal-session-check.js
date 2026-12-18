const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const { readFrontendDomain } = require("./frontend-source");

const {
  buildTerminalSessionCommand,
  filterTerminalSessionOutput,
  normalizeTerminalSession,
  terminalSessionTerminateCommand
} = require("../dist/terminal-session");
const { parseTerminalSessionComponentDetection } = require("../dist/services/terminal-session-management-service");

const persistent = {
  terminal_session_mode:"persistent",
  terminal_session_backend:"tmux",
  terminal_session_id:"work-main_1"
};
assert.deepEqual(normalizeTerminalSession(persistent), persistent);
assert.throws(() => normalizeTerminalSession({...persistent, terminal_session_id:"bad id; rm -rf"}), /会话 ID 无效/);
const command = buildTerminalSessionCommand(persistent, "cd -- '/srv/app' && exec '/bin/zsh' -l");
assert.match(command, /tmux has-session/);
assert.match(command, /display-message -p/);
assert.match(command, /capture-pane -p -J -S "-\$terma_history" -E -1/);
assert.doesNotMatch(command, /capture-pane -e -p -S -2000/, "tmux reconnect should replay history only, not duplicate the visible pane");
assert.match(command, /new-session -d -s 'terma-work-main_1'/);
assert.match(command, /set-option -t '=terma-work-main_1:' status off/);
assert.match(command, /set-option -t '=terma-work-main_1:' mouse off/);
assert.match(command, /display-message -p -t '=terma-work-main_1:' '#\{history_size\}'/);
assert.match(command, /capture-pane[^\n]*?-t '=terma-work-main_1:'/);
assert.match(command, /attach-session -t '=terma-work-main_1'/);
assert.doesNotMatch(command, /-t 'terma-work-main_1'/, "tmux targets must use exact identities, including pane/history operations");
assert.match(command, /sh -lc/);
assert.match(terminalSessionTerminateCommand(persistent), /tmux kill-session -t '=terma-work-main_1'/);
assert.throws(() => terminalSessionTerminateCommand({...persistent, terminal_session_id:"x'"}), /会话 ID 无效/);
const screenCommand = buildTerminalSessionCommand({...persistent, terminal_session_backend:"screen", terminal_session_replay_lines:3200}, "exec /bin/sh -il");
assert.match(screenCommand, /hardcopy -h/);
assert.match(screenCommand, /screen -h 3200 -dmS 'terma-work-main_1'/);
assert.match(screenCommand, /rm -f \"\$terma_screen_dump\"/);
const screenHotReconnectCommand = buildTerminalSessionCommand({...persistent, terminal_session_backend:"screen", terminal_session_replay:false}, "exec /bin/sh -il");
assert.doesNotMatch(screenHotReconnectCommand, /hardcopy -h/);

const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:/Program Files", "Git/bin/sh.exe") : "/bin/sh";
if (fs.existsSync(shell)) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const screenConfig = {...persistent, terminal_session_backend:"screen"};
  const terminate = terminalSessionTerminateCommand(screenConfig);
  const executeScreen = (command, listing, failure = 0) => spawnSync(shell, ["-s"], {
    input:`TERMA_TEST_LIST=${quote(listing)}
screen() {
  case "$1" in
    -ls) printf '%s\\n' "$TERMA_TEST_LIST";;
    -S) printf 'TARGET:%s:%s\\n' "$2" "$4";;
    -x) printf 'ATTACH:%s\\n' "$2";;
    -h) printf 'CREATE:%s\\n' "$4"; [ ${failure} -eq 0 ] || return ${failure};
        TERMA_TEST_LIST="$TERMA_TEST_LIST
999.terma-work-main_1 (Detached)";;
    *) return 99;;
  esac
}
${command}\n`,
    encoding:"utf8"
  });
  const neighbour = "123.terma-work-main_1-extra (Detached)";
  const absent = executeScreen(terminate, neighbour);
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stdout, "", "Terminating an absent identity must leave prefix neighbours alone");
  for (const suffix of ["", "\n" + neighbour]) {
    const listing = "456.terma-work-main_1 (Attached)" + suffix;
    const stopped = executeScreen(terminate, listing);
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(stopped.stdout, "TARGET:456.terma-work-main_1:quit\n");
    const attached = executeScreen(screenHotReconnectCommand, listing);
    assert.equal(attached.status, 0, attached.stderr);
    assert.equal(attached.stdout, "ATTACH:456.terma-work-main_1\n");
  }
  const created = executeScreen(screenHotReconnectCommand, neighbour);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.stdout, "CREATE:terma-work-main_1\nATTACH:999.terma-work-main_1\n");
  const failedCreation = executeScreen(screenHotReconnectCommand, neighbour, 7);
  assert.equal(failedCreation.status, 7);
  assert.doesNotMatch(failedCreation.stdout, /ATTACH/);
  const duplicate = "456.terma-work-main_1 (Attached)\n789.terma-work-main_1 (Detached)";
  for (const command of [terminate, screenHotReconnectCommand]) {
    const rejected = executeScreen(command, duplicate);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "", "Ambiguous exact identities must not attach, create or quit a Shell");
  }
  console.log("screen 命令实执行通过：完整身份、相似名称保护、重复身份拒绝和创建失败");
} else console.warn("SKIP screen shell execution: POSIX shell unavailable");

const outputFilter = {};
assert.equal(filterTerminalSessionOutput(outputFilter, Buffer.from("before\x1b[?10")).toString(), "before");
assert.equal(filterTerminalSessionOutput(outputFilter, Buffer.from("49hafter\x1b[3J")).toString(), "after");
assert.equal(filterTerminalSessionOutput(outputFilter, "one\x1b[?1049htwo\x1b[?1049lthree"), "onetwothree");

const detected = parseTerminalSessionComponentDetection([
  "TERMA_SESSION_PLATFORM=linux",
  "TERMA_SESSION_PACKAGE_MANAGER=apt",
  "TERMA_SESSION_ROOT=false",
  "TERMA_SESSION_TMUX_INSTALLED=true",
  "TERMA_SESSION_TMUX_VERSION=tmux 3.4",
  "TERMA_SESSION_TMUX_ACTIVE=3",
  "TERMA_SESSION_TMUX_TERMA_ACTIVE=2",
  "TERMA_SESSION_SCREEN_INSTALLED=false",
  "TERMA_SESSION_SCREEN_VERSION="
].join("\n"), {id:7,name:"test",ssh_host:"example.test",ssh_user:"root"});
assert.equal(detected.components.tmux.installed, true);
assert.equal(detected.components.tmux.active_sessions, 3);
assert.equal(detected.components.tmux.terma_active_sessions, 2);
assert.equal(detected.components.screen.installed, false);
assert.equal(detected.components.screen.install_plan.online.available, true);
assert.equal(detected.components.screen.install_plan.offline.available, true);
assert.equal(detected.components.screen.install_plan.local_offline.available, true);
assert.equal(detected.components.tmux.uninstall_plan.available, true);

const terminalSource = readFrontendDomain(path.join(__dirname, ".."), "terminal");
const terminalServerSource = fs.readFileSync(path.join(__dirname, "..", "src", "terminal.ts"), "utf8");
const workspaceHost = fs.readFileSync(path.join(__dirname, "..", "frontend/src/features/workspace/workspace-host.ts"), "utf8");
const sessionRuntime = fs.readFileSync(path.join(__dirname,"../frontend/src/features/session-efficiency/session-runtime.ts"),"utf8");
const terminalCss = fs.readFileSync(path.join(__dirname, "..", "public", "app.css"), "utf8");
const terminalZh = fs.readFileSync(path.join(__dirname, "..", "public", "locales", "zh-CN", "terminal.json"), "utf8");
const terminalEn = fs.readFileSync(path.join(__dirname, "..", "public", "locales", "en-US", "terminal.json"), "utf8");
const sessionOwner = fs.readFileSync(path.join(__dirname,'../frontend/src/features/session-efficiency/persistent-session-service.ts'),'utf8');
const terminalSurface = fs.readFileSync(path.join(__dirname,'../frontend/src/features/terminal/terminal-surface-service.ts'),'utf8');
const toolbarView = fs.readFileSync(path.join(__dirname,'../frontend/src/features/terminal/TerminalToolbarView.ts'),'utf8');
const toolbarModel = fs.readFileSync(path.join(__dirname,'../frontend/src/features/terminal/terminal-toolbar-service.ts'),'utf8');
assert.match(sessionOwner, /if\(recoverable\(record.tab\)\)return terminate\(record\)/, "disabling persistence must explicitly terminate the remote session");
assert.match(terminalSource, /termaTerminalInteraction\.enablePersistentWheel/, "persistent terminals must keep an explicit wheel-scroll path");
assert.match(terminalSource, /termaTerminalInteraction\.enablePersistentWheel\(session, connection\)/, "persistent wheel compatibility delegates to the shared interaction owner");
assert.doesNotMatch(terminalSource, /persistentWheelBox/, "classic terminals must not retain duplicate persistent wheel bindings");
assert.match(terminalSurface, /mount\.classList\.toggle\('terminal-persistent', String\(connection\.terminal_session_mode \|\| 'none'\) === 'persistent'/, "persistent terminals must mark their mount for dedicated scroll styling");
assert.match(toolbarView, /class: `terminal-session-badge \$\{model\.shellMode\}`/, "saved terminals must render the current shell mode badge");
assert.match(toolbarModel, /shell_\$\{shellMode\}/, "shell mode status must use translated mode-specific text");
assert.match(terminalZh, /"shell_normal"\s*:\s*"普通 Shell"/, "Chinese resources must expose a normal-shell status");
assert.match(terminalZh, /"shell_persistent"\s*:\s*"保活 Shell"/, "Chinese resources must expose a persistent-shell status");
assert.match(terminalEn, /"shell_normal"\s*:\s*"Normal Shell"/, "English resources must expose a normal-shell status");
assert.match(terminalEn, /"shell_persistent"\s*:\s*"Persistent Shell"/, "English resources must expose a persistent-shell status");
assert.match(terminalSource, /function updateTerminalSessionToolbar\(key(?:, _connection)?\) \{\s*terminalServices\.termaTerminalToolbar\?\.refresh\(key\);/, "persistence changes must refresh the Vue toolbar owner");
assert.match(toolbarView, /terminal-session-button[\s\S]*?'archive-restore'/, "persistent-session toolbar must use a dedicated restore-session icon");
assert.doesNotMatch(terminalSource, /shellModeBadge|button\.innerHTML = `\$\{icon\("archive-restore"\)\}/, "classic refresh must leave session badge and icon rendering to Vue");
assert.match(terminalCss, /terminal-box\.terminal-persistent[^{]*\.xterm-scrollable-element[^{]*\.scrollbar\.vertical/, "persistent terminals must keep the xterm scrollbar visible");
assert.match(terminalCss, /\.terminal-session-badge\s*\{[^}]*color:var\(--muted\)/, "normal shell status must use the neutral base style");
assert.match(terminalCss, /\.terminal-session-badge\.persistent\s*\{[^}]*color:var\(--accent\)/, "persistent shell status must override the base color");
assert.match(terminalCss, /\.terminal-actions \.terminal-session-button \{ box-sizing:border-box; gap:0; overflow:hidden; \}/, "compact persistent-session control must contain its icon");
assert.match(terminalCss, /terminal-session-button > svg:last-child \{ display:none; \}/, "compact persistent-session control must hide the redundant menu arrow");
const workspaceCloseView = fs.readFileSync(path.join(__dirname,"../frontend/src/features/workspace/WorkspaceCloseDialog.tsx"),"utf8");
assert.match(workspaceHost, /termaWorkspaceViews!\.confirmClose/, "tab close must use the shared Vue confirmation view");
assert.match(workspaceCloseView, /persistent_tab_one/, "closing a persistent tab must explain that the remote session continues");
assert.match(workspaceCloseView, /recoverable_session_continues/, "mixed tab-close confirmation must identify persistent sessions");
assert.match(workspaceCloseView, /terminate_persistent_close/, "persistent tab close must offer remote-session termination");
const workspaceCloseActions = fs.readFileSync(path.join(__dirname,"../frontend/src/features/workspace/workspace-tab-actions.ts"),"utf8");
assert.match(workspaceCloseActions, /choice === 'terminate'[\s\S]*?await port\.terminate\(record\)/, "persistent tab close must explicitly terminate before removing the tab");
assert.match(sessionRuntime, /termaSessionEfficiency[\s\S]*?open:/, "global recoverable-session manager must be available");
assert.match(sessionOwner, /history\.removeIdentity/, "restoring or terminating a closed session must update recovery history");
assert.match(terminalServerSource, /detachedTerminalSessions/, "regular terminals must have a server-side detached-session registry");
assert.match(terminalServerSource, /TERMINAL_RECONNECT_GRACE_MS = 5 \* 60 \* 1000/, "regular terminal reconnects must use a bounded grace period");
assert.match(terminalServerSource, /TERMINAL_RECONNECT_OUTPUT_LIMIT = 1024 \* 1024/, "detached terminal output must have a bounded memory limit");
assert.match(terminalServerSource, /TERMINAL_RECONNECT_TOKEN_PATTERN/, "reconnect credentials must be validated server-side");
assert.match(terminalServerSource, /terminal-detach/, "explicit terminal close must be distinguishable from an unexpected socket close");
assert.match(terminalServerSource, /session\.terminalClosing = true/, "explicit terminal close must not recreate a reconnect tombstone from a late process-exit event");
assert.match(terminalServerSource, /if \(session\.terminalClosing\) return;/, "late PTY/SSH exit events must not revive an explicitly closed terminal");
assert.match(terminalServerSource, /terminal-session.*reconnected/, "regular terminal reattach must emit an explicit state marker");
assert.match(terminalSource, /termaTerminalSessionCore\.tokenForKey/, "regular terminals must keep a reload-scoped reconnect credential");
assert.match(fs.readFileSync('frontend/src/features/terminal/terminal-transport-workspace.ts','utf8'), /termaTerminalSessionCore!\.scheduleAutoReconnect/, "regular terminals must retry short-lived disconnects automatically");
assert.match(terminalSource, /termaTerminalSessionCore\.prepareClose/, "explicit terminal close must cancel automatic reconnect");
assert.match(fs.readFileSync(path.join(__dirname, "..", "frontend/src/features/terminal/terminal-transport-service.ts"), "utf8"), /terminal:system\.reconnect_expired/, "replaced regular sessions must be visible to the user");
assert.match(terminalZh, /"reconnecting"\s*:\s*"重连中"/, "Chinese terminal state must expose reconnecting");
assert.match(terminalEn, /"reconnecting"\s*:\s*"Reconnecting"/, "English terminal state must expose reconnecting");
console.log("终端可恢复会话检查通过：安全命名、历史回放命令、组件管理和标签分离语义");
