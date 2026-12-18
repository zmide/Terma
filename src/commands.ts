const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { DATA_DIR, SSH_BIN } = require("./config");
const { getConnection } = require("./db");
const { effectiveExtraArgs, securePrivateKeyPermissions } = require("./ssh");
const { appendBatchCommandLog, appendSystemLog, createBatchCommandLog, flushBatchCommandLog } = require("./logs");
const { createBatchLogStream } = require("./services/batch-log-service");
const { createBatchAuthentication } = require("./services/batch-authentication-service");
const { notifyEvent } = require("./notifications");
const { publicError, publicErrorDetails } = require("./public-error");
const { shouldUseBuiltinSsh, spawnPasswordCommand } = require("./ssh2-client");
const { systemHostKeyArgs } = require("./ssh-host-trust");
const { proxyJumpArgument, sshDestinationArgs, structuredOpenSshArgs } = require("./ssh-connection");
const { WebSocketFrameParser, closeWebSocket, sendWebSocketFrame, validateWebSocketUpgrade, websocketAccept } = require("./websocket");

const TEMPLATE_FILE = path.join(DATA_DIR, "command-templates.json");

function readTemplates() {
  try {
    const items = JSON.parse(fs.readFileSync(TEMPLATE_FILE, "utf8"));
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function writeTemplates(items) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TEMPLATE_FILE, JSON.stringify(items, null, 2), "utf8");
}

function listCommandTemplates() {
  return readTemplates().sort((a, b) => String(a.name).localeCompare(String(b.name), "zh-Hans-CN"));
}

function normalizeTemplate(data) {
  const name = String(data.name || "").trim();
  const command = String(data.command || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!name) throw publicError("COMMAND_TEMPLATE_NAME_REQUIRED", "请输入模板名称");
  if (!command.trim()) throw publicError("COMMAND_TEMPLATE_COMMAND_REQUIRED", "请输入模板命令");
  return {
    name,
    command,
    description: String(data.description || "").trim(),
    updated_at: Date.now()
  };
}

function saveCommandTemplate(data) {
  const items = readTemplates();
  const item = { id: crypto.randomUUID(), created_at: Date.now(), ...normalizeTemplate(data) };
  items.push(item);
  writeTemplates(items);
  return item;
}

function updateCommandTemplate(id, data) {
  const items = readTemplates();
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) throw publicError("COMMAND_TEMPLATE_NOT_FOUND", "模板不存在");
  items[index] = { ...items[index], ...normalizeTemplate(data) };
  writeTemplates(items);
  return items[index];
}

function deleteCommandTemplate(id) {
  const items = readTemplates();
  const next = items.filter((item) => item.id !== id);
  if (next.length === items.length) throw publicError("COMMAND_TEMPLATE_NOT_FOUND", "模板不存在");
  writeTemplates(next);
  return { ok: true };
}

function buildCommandArgs(connection) {
  const jump = connection?.jump_connection_id ? getConnection(Number(connection.jump_connection_id)) : null;
  const args = [
    "-T",
    ...systemHostKeyArgs(connection, { additionalConnections:jump ? [jump] : [] }),
    ...structuredOpenSshArgs(connection),
    "-o", "BatchMode=yes",
    "-p", String(connection.ssh_port || 22)
  ];
  if (jump) args.push("-J", proxyJumpArgument(jump));
  if (connection.identity_file) {
    securePrivateKeyPermissions(connection.identity_file);
    args.push("-i", connection.identity_file);
  }
  args.push(...effectiveExtraArgs(connection.extra_args, connection));
  args.push(...sshDestinationArgs(connection), "sh", "-s");
  return args;
}

function sendJson(socket, data) {
  if (socket.writableLength > 1024 * 1024) return socket.destroy();
  sendWebSocketFrame(socket, JSON.stringify(data));
}

function batchCommandErrorPayload(error) {
  const details = publicErrorDetails(error);
  const preserveMessage = details.preserveMessage || !error?.publicCode;
  return {
    error:error?.message || String(error),
    error_code:details.code,
    ...(Object.keys(details.params).length ? {error_params:details.params} : {}),
    ...(preserveMessage ? {preserve_error_message:true} : {})
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildRemoteScript(command) {
  const script = String(command || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return [
    "terma_prompt() {",
    "  terma_user=$(id -un 2>/dev/null || whoami 2>/dev/null || printf user)",
    "  terma_host=$(hostname -s 2>/dev/null || hostname 2>/dev/null || printf host)",
    "  if [ -n \"$HOME\" ] && [ \"$PWD\" = \"$HOME\" ]; then",
    "    terma_dir=\"~\"",
    "  elif [ -n \"$HOME\" ] && [ \"${PWD#\"$HOME\"/}\" != \"$PWD\" ]; then",
    "    terma_dir=\"~/${PWD#\"$HOME\"/}\"",
    "  else",
    "    terma_dir=\"$PWD\"",
    "  fi",
    "  if [ \"$(id -u 2>/dev/null)\" = \"0\" ]; then terma_mark=\"#\"; else terma_mark=\"$\"; fi",
    "  printf '%s@%s:%s%s ' \"$terma_user\" \"$terma_host\" \"$terma_dir\" \"$terma_mark\"",
    "}",
    `terma_cmd=${shellQuote(script)}`,
    "terma_prompt",
    "printf '%s\\n' \"$terma_cmd\"",
    "eval \"$terma_cmd\"",
    "terma_status=$?",
    "terma_prompt",
    "printf '\\n'",
    "exit \"$terma_status\"",
    ""
  ].join("\n");
}

async function runBatchCommandStream(socket, payload, activeChildren, authentication, isOpen, authorize) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || !Array.isArray(payload.ids) || payload.ids.length > 256
    || payload.ids.some(id => !Number.isSafeInteger(id) || id <= 0)
    || typeof payload.command !== "string" || payload.command.includes("\0"))
    throw publicError("BATCH_WEBSOCKET_INVALID", "批量命令数据无效");
  const ids = [...new Set(payload.ids)];
  const command = payload.command.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!ids.length) throw publicError("BATCH_TARGETS_REQUIRED", "请选择 SSH 连接");
  if (!command.trim()) throw publicError("BATCH_COMMAND_REQUIRED", "请输入要执行的命令");
  const requestedTimeoutMs = Number(payload.timeout_ms);
  const timeoutMs = Number.isFinite(requestedTimeoutMs)
    ? Math.max(5000, Math.min(requestedTimeoutMs, 10 * 60 * 1000))
    : 60000;
  const rows = ids.map((id) => authorize(id));
  const missingIndex = rows.findIndex((connection) => !connection);
  if (missingIndex >= 0) throw publicError("BATCH_CONNECTION_NOT_FOUND", `SSH 连接不存在：${ids[missingIndex]}`, {id:ids[missingIndex]});
  const log = createBatchCommandLog(command, rows.length);
  sendJson(socket, { type: "meta", total: rows.length, log_path: path.relative(path.join(DATA_DIR, "logs"), log.fullPath).replace(/\\/g, "/"), log_label: log.label });
  appendSystemLog(`批量命令已启动：${log.label}`);
  let ok = 0;
  let failed = 0;
  let next = 0;

  async function worker() {
    while (next < rows.length && isOpen()) {
      const connection = rows[next++];
      const started = Date.now();
      sendJson(socket, { type: "start", id: connection.id, name: connection.name, command });
      const logStream = createBatchLogStream(connection, text => appendBatchCommandLog(log.fullPath, text));
      logStream.start();
      let lease;
      try {
        const builtin = shouldUseBuiltinSsh(connection);
        if (builtin) lease = await authentication.acquire(connection.id);
        if (!isOpen()) {lease?.release(); break;}
        await new Promise((resolve) => {
        let child, timer;
        let settled = false;
        const finish = (exitCode, error = null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          lease?.release();
          activeChildren.delete(child);
          const success = exitCode === 0;
          if (success) ok++;
          else failed++;
          const message = error ? error.message : `退出码 ${exitCode ?? ""}`;
          for (const tail of logStream.finish(`${success ? "success" : "failed"} exit=${exitCode ?? "?"} elapsed=${Date.now() - started}ms${error ? ": " + message : ""}`)) sendJson(socket, {type:"data",id:connection.id,name:connection.name,...tail});
          sendJson(socket, {
            type:"exit",
            id:connection.id,
            name:connection.name,
            ok:success,
            exit_code:exitCode,
            ...(error ? batchCommandErrorPayload(error) : {error:""}),
            elapsed_ms:Date.now() - started
          });
          resolve(null);
        };
        const startTimer = () => {timer = setTimeout(() => {
          finish(null, publicError("BATCH_COMMAND_TIMEOUT", "命令执行超时"));
          try { child.kill("SIGKILL"); } catch {}
        }, timeoutMs);};
        try {
          child = builtin
            ? spawnPasswordCommand(connection, "sh -s", lease.options)
            : spawn(SSH_BIN, buildCommandArgs(connection), { stdio: ["pipe", "pipe", "pipe"] });
        } catch (error) {finish(null, error); return;}
        activeChildren.add(child);
        // OTP and host confirmation have their own bounded wait. The user's
        // command timeout starts only once its SSH execution channel is ready.
        if (builtin) child.once("spawn", () => {lease.release(); startTimer();});
        else startTimer();
        child.stdout?.on("data", (chunk) => {
          if (settled) return;
          const text = logStream.data("stdout", chunk);
          if (text) sendJson(socket, { type: "data", stream: "stdout", id: connection.id, name: connection.name, data: text });
        });
        child.stderr?.on("data", (chunk) => {
          if (settled) return;
          const text = logStream.data("stderr", chunk);
          if (text) sendJson(socket, { type: "data", stream: "stderr", id: connection.id, name: connection.name, data: text });
        });
        child.on("error", (error) => finish(null, error));
        child.on("close", (code) => finish(code));
        try {
          child.stdin.end(buildRemoteScript(command));
        } catch {}
        });
      } catch (error) {
        lease?.release();
        if (!isOpen()) break;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
  if (!isOpen()) {
    appendBatchCommandLog(log.fullPath, "\n# 批量执行已停止或执行通道已断开\n");
    await flushBatchCommandLog(log.fullPath);
    appendSystemLog(`批量命令已停止：${log.label}`);
    return;
  }
  appendBatchCommandLog(log.fullPath, `\n# 批量执行完成：成功 ${ok} 个，失败 ${failed} 个\n`);
  await flushBatchCommandLog(log.fullPath);
  sendJson(socket, { type: "done", ok, failed, total: rows.length, log_path: path.relative(path.join(DATA_DIR, "logs"), log.fullPath).replace(/\\/g, "/") });
  appendSystemLog(`批量命令已完成：${log.label}，成功 ${ok} 个，失败 ${failed} 个`);
  notifyEvent({
    type: "batch",
    level: failed ? "error" : "success",
    title: failed ? "批量命令部分失败" : "批量命令已完成",
    message: `${log.label}，成功 ${ok} 个，失败 ${failed} 个`,
    action: { view: "log", path: path.relative(path.join(DATA_DIR, "logs"), log.fullPath).replace(/\\/g, "/"), title: log.label }
  }, { cooldown_ms: 0 });
}

let batchOwners = 0;
function handleBatchCommandUpgrade(req, socket, authorize = id => getConnection(id)) {
  if (batchOwners >= 32) return socket.destroy();
  let upgraded = false;
  const activeChildren: Set<any> = new Set();
  let disposed = false, initialTimeout;
  const authentication = createBatchAuthentication(value => sendJson(socket, value));
  const isOpen = () => !disposed && !socket.destroyed && !socket.writableEnded;
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (upgraded) batchOwners--;
    clearTimeout(initialTimeout);
    authentication.dispose();
    for (const child of activeChildren) {
      try { child.kill("SIGKILL"); } catch {}
    }
  }
  socket.on("close", dispose);
  socket.on("end", () => {dispose(); socket.destroy();});
  socket.on("error", dispose);
  try {
    const key = validateWebSocketUpgrade(req);
    const accept = websocketAccept(key);
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      ""
    ].join("\r\n"));
    upgraded = true;
    batchOwners++;
    socket.setNoDelay(true);
    initialTimeout = setTimeout(() => {dispose(); closeWebSocket(socket, 1008);}, 10_000);
    initialTimeout.unref?.();
    sendJson(socket, { type: "ready" });

    const parser = new WebSocketFrameParser({ maxFrameSize: 256 * 1024, maxMessageSize: 256 * 1024 });
    let started = false;
    socket.on("data", (chunk) => {
      try {
        parser.push(chunk, (opcode, data) => {
          if (!isOpen()) return;
          if (opcode === 8) {dispose(); return closeWebSocket(socket);}
          if (opcode === 9) return sendWebSocketFrame(socket, data, 10);
          if (opcode === 10) return;
          if (opcode !== 1) throw new Error("Invalid batch message");
          const message = JSON.parse(data.toString("utf8"));
          if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Invalid message");
          if (!started) {
            started = true;
            clearTimeout(initialTimeout);
            runBatchCommandStream(socket, message, activeChildren, authentication, isOpen, authorize)
              .catch((error) => sendJson(socket, {type:"error", ...batchCommandErrorPayload(error)}))
              .finally(() => {dispose(); closeWebSocket(socket);});
          } else if (data.length <= 65536 && (message.type === "terminal-auth-reply"
            || message.type === "terminal-host-trust-reply")) authentication.reply(message);
          else throw new Error("Invalid authentication reply");
        });
      } catch (error) {
        sendJson(socket, {type:"error", ...batchCommandErrorPayload(publicError("BATCH_WEBSOCKET_INVALID", "批量命令数据无效"))});
        dispose();
        closeWebSocket(socket, 1009, "WebSocket 数据无效");
      }
    });
  } catch (error) {
    dispose();
    appendSystemLog(`批量命令 WebSocket 启动失败：${error.message}`);
    try {
      if (upgraded) {
        sendJson(socket, {type:"error", ...batchCommandErrorPayload(error)});
        closeWebSocket(socket, 1011, "批量命令启动失败");
      } else {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.end(error.message);
      }
    } catch {}
  }
}

module.exports = {
  buildRemoteScript,
  listCommandTemplates,
  saveCommandTemplate,
  updateCommandTemplate,
  deleteCommandTemplate,
  handleBatchCommandUpgrade
};
