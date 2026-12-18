const { randomBytes } = require("node:crypto");
const path = require("node:path");
const { publicError } = require("./public-error");
const { buildRemotePosixCommand, prepareRemotePosixInput } = require("./remote-posix");
const { getSftpConnection, readSftpDirectory, spawnSftpSessionCommand, openSftpChannel } = require("./sftp-session");
const { renameSftpEntry } = require("./services/sftp-rename-service");
const { createRemotePrincipalService } = require("./services/sftp-principal-service");
const remotePrincipals = createRemotePrincipalService({connection:getSftpConnection, spawn:spawnSftpSessionCommand, wrap:buildRemotePosixCommand});
const readRemotePrincipals = (connectionId) => remotePrincipals.read(connectionId);
const {
  decodeRemoteFilenameOutput,
  decodeRemoteText,
  encodeRemoteText,
  normalizeTextEncoding,
  remotePathBytesOperand,
  remotePathOperand,
  shellQuote
} = require("./sftp-encoding");
const { buildRemoteExtractCommand } = require("./sftp-operation-commands");
const DEFAULT_MAX_OPEN_FILE_SIZE = 50 * 1024 * 1024;
const DEFAULT_DIRECTORY_PAGE_SIZE = 50;
const MAX_DIRECTORY_PAGE_SIZE = 200;
const DIRECTORY_CACHE_TTL_MS = 2 * 60 * 1000;
const DIRECTORY_CACHE_MAX_SNAPSHOTS = 24;
const DIRECTORY_CACHE_MAX_ENTRIES = 100000;
const DIRECTORY_SNAPSHOT_MAX_RETRIES = 2;
const MAX_RECURSIVE_SEARCH_ENTRIES = 20000;
const DETAILED_DIRECTORY_ENTRY_LIMIT = 5000;
const LARGE_DIRECTORY_METADATA_TIMEOUT_MS = 5 * 60 * 1000;
const REMOTE_DIRECTORY_HEADER = "__TERMA_DIRECTORY_V1__";
const REMOTE_DIRECTORY_PERMISSION_DENIED = "__TERMA_DIRECTORY_PERMISSION_DENIED__";
const REMOTE_DIRECTORY_NOT_FOUND = "__TERMA_DIRECTORY_NOT_FOUND__";
const REMOTE_DIRECTORY_ACCESS_FAILED = "__TERMA_DIRECTORY_ACCESS_FAILED__";
const REMOTE_DIRECTORY_CONTENT_UNREADABLE = "__TERMA_DIRECTORY_CONTENT_UNREADABLE__";
const REMOTE_DIRECTORY_SIZE_UNSUPPORTED = "__TERMA_DIRECTORY_SIZE_UNSUPPORTED__";
const SFTP_RECYCLE_DIRECTORY = ".terma-recycle-bin";
const LEGACY_SFTP_RECYCLE_DIRECTORY = ".tunneldesk-recycle-bin";
const SFTP_RECYCLE_DIRECTORIES = [SFTP_RECYCLE_DIRECTORY, LEGACY_SFTP_RECYCLE_DIRECTORY];
const directorySnapshots = new Map();
const directoryAliases = new Map();
const directorySnapshotRequests = new Map();
const directoryCacheVersions = new Map();
const directoryNameCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const DIRECTORY_PARSE_BATCH_SIZE = 256;
const DIRECTORY_ORDER_CACHE_LIMIT = 12;

function yieldSftpWork() {
  return new Promise(resolve => setImmediate(resolve));
}

function permissionPathOperand(value) {
  // A backslash is a valid POSIX filename character. Keep it intact so
  // Windows-looking names shown by SFTP remain addressable on Unix hosts.
  const normalized = String(value || "");
  if (normalized.startsWith("/") || normalized.startsWith("./")) return normalized;
  return `./${normalized}`;
}

function runRemoteCommand(connection, command, input = null, timeoutMs = 30000, signal = null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawnSftpSessionCommand(connection, command);
    const chunks = [];
    const errors = [];
    let settled = false;
    let timer = null;
    let onAbort = null;
    const finish = (error = null, code = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      const stdout = Buffer.concat(chunks);
      const stderr = Buffer.concat(errors).toString("utf8");
      if (error) reject(error);
      else if (code !== 0) reject(new Error(stderr || (code === null ? "远程目录命令被连接中断，请重试" : `远程命令退出码 ${code}`)));
      else resolve(stdout);
    };
    onAbort = () => {
      try { child.kill("SIGKILL"); } catch {}
      finish(Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"}));
    };
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(new Error("远程文件操作超时"));
    }, timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, {once:true});
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => errors.push(chunk));
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(null, code));
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

function runRemote(connection, command, input = null, timeoutMs = 30000, signal = null): Promise<Buffer> {
  return runRemoteCommand(connection, buildRemotePosixCommand(command), input, timeoutMs, signal);
}

function positiveInteger(value, fallback, label) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${label}必须是正整数`);
  return parsed;
}

function normalizeRemoteDirectoryListOptions(options: any = {}) {
  const sort = String(options.sort || "name").toLowerCase();
  const dir = String(options.dir || "asc").toLowerCase();
  if (!["name", "size", "mtime"].includes(sort)) throw new Error("目录排序字段无效");
  if (!["asc", "desc"].includes(dir)) throw new Error("目录排序方向无效");
  return {
    page: positiveInteger(options.page, 1, "页码"),
    page_size: Math.min(positiveInteger(options.page_size, DEFAULT_DIRECTORY_PAGE_SIZE, "每页数量"), MAX_DIRECTORY_PAGE_SIZE),
    query: String(options.query || "").trim().slice(0, 256),
    sort,
    dir,
    refresh: options.refresh === true || String(options.refresh || "") === "1",
    recursive: options.recursive === true || String(options.recursive || "") === "1"
  };
}

function paginateRemoteEntries(entries, options: any = {}, orderCache: Map<string, any[]> | null = null) {
  const normalized = normalizeRemoteDirectoryListOptions(options);
  const source = Array.isArray(entries) ? entries : [];
  const query = normalized.query.toLowerCase();
  const direction = normalized.dir === "desc" ? -1 : 1;
  const orderKey = `${query}\0${normalized.sort}\0${normalized.dir}`;
  let ordered = orderCache?.get(orderKey);
  if (!ordered) {
    const filtered = source
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => !query || String(entry?.name || "").toLowerCase().includes(query));

    filtered.sort((left, right) => {
      const leftDirectory = left.entry?.type === "dir";
      const rightDirectory = right.entry?.type === "dir";
      if (leftDirectory !== rightDirectory) return leftDirectory ? -1 : 1;

      let comparison = 0;
      if (normalized.sort === "size") comparison = (Number(left.entry?.size) || 0) - (Number(right.entry?.size) || 0);
      else if (normalized.sort === "mtime") comparison = (Number(left.entry?.mtime) || 0) - (Number(right.entry?.mtime) || 0);
      if (comparison === 0) comparison = directoryNameCollator.compare(String(left.entry?.name || ""), String(right.entry?.name || ""));
      if (comparison !== 0) return comparison * direction;
      return left.index - right.index;
    });
    ordered = filtered.map(({entry}) => entry);
    if (orderCache) {
      orderCache.set(orderKey, ordered);
      while (orderCache.size > DIRECTORY_ORDER_CACHE_LIMIT) orderCache.delete(orderCache.keys().next().value);
    }
  }

  const total = ordered.length;
  const totalPages = Math.max(1, Math.ceil(total / normalized.page_size));
  const page = Math.min(normalized.page, totalPages);
  const offset = (page - 1) * normalized.page_size;
  return {
    entries: ordered.slice(offset, offset + normalized.page_size),
    page,
    page_size: normalized.page_size,
    total,
    total_pages: totalPages,
    unfiltered_total: source.length
  };
}

function normalizedRemotePath(value) {
  const remotePath = String(value || ".").replace(/\\/g, "/");
  if (remotePath === "/") return "/";
  return remotePath.replace(/\/+$/, "") || ".";
}

function directoryCacheKey(connectionId, remotePath, recursive = false) {
  return `${Number(connectionId)}\0${recursive ? "recursive\0" : "directory\0"}${normalizedRemotePath(remotePath)}`;
}

function removeDirectorySnapshot(key) {
  directorySnapshots.delete(key);
  for (const [alias, target] of directoryAliases) {
    if (target === key) directoryAliases.delete(alias);
  }
}

function pruneDirectorySnapshots(now = Date.now()) {
  for (const [key, snapshot] of directorySnapshots) {
    if (snapshot.expires_at <= now) removeDirectorySnapshot(key);
  }
  let totalEntries = [...directorySnapshots.values()].reduce((total, snapshot) => total + Number(snapshot.entries?.length || 0), 0);
  while (directorySnapshots.size > DIRECTORY_CACHE_MAX_SNAPSHOTS || totalEntries > DIRECTORY_CACHE_MAX_ENTRIES) {
    const oldest = directorySnapshots.keys().next().value;
    if (oldest === undefined) break;
    totalEntries -= Number(directorySnapshots.get(oldest)?.entries?.length || 0);
    removeDirectorySnapshot(oldest);
  }
}

function cachedDirectorySnapshot(connectionId, remotePath, recursive = false) {
  pruneDirectorySnapshots();
  const requestedKey = directoryCacheKey(connectionId, remotePath, recursive);
  const canonicalKey = directoryAliases.get(requestedKey) || requestedKey;
  const snapshot = directorySnapshots.get(canonicalKey);
  if (!snapshot) return null;
  directorySnapshots.delete(canonicalKey);
  directorySnapshots.set(canonicalKey, snapshot);
  return snapshot;
}

function cacheDirectorySnapshot(connectionId, remotePath, snapshot, recursive = false) {
  pruneDirectorySnapshots();
  const requestedKey = directoryCacheKey(connectionId, remotePath, recursive);
  const canonicalKey = directoryCacheKey(connectionId, snapshot.path, recursive);
  directorySnapshots.delete(canonicalKey);
  directorySnapshots.set(canonicalKey, snapshot);
  directoryAliases.set(requestedKey, canonicalKey);
  directoryAliases.set(canonicalKey, canonicalKey);
  pruneDirectorySnapshots();
}

function invalidateRemoteDirectoryCache(connectionId) {
  const id = Number(connectionId);
  const prefix = `${id}\0`;
  directoryCacheVersions.set(id, Number(directoryCacheVersions.get(id) || 0) + 1);
  for (const key of [...directorySnapshots.keys()]) {
    if (key.startsWith(prefix)) removeDirectorySnapshot(key);
  }
  for (const key of [...directoryAliases.keys()]) {
    if (key.startsWith(prefix)) directoryAliases.delete(key);
  }
  for (const key of [...directorySnapshotRequests.keys()]) {
    if (!key.startsWith(prefix)) continue;
    // Keep active waiters alive. An invalidated reader will join a fresh
    // snapshot instead of returning stale entries or failing the mutation.
    directorySnapshotRequests.delete(key);
  }
}

function buildRemoteRecursiveDirectoryEntriesCommand() {
  const excluded = [
    `-name ${shellQuote(SFTP_RECYCLE_DIRECTORY)}`,
    `-name ${shellQuote(LEGACY_SFTP_RECYCLE_DIRECTORY)}`,
    `-name ${shellQuote(".terma-upload-*.part")}`,
    `-name ${shellQuote(".tunneldesk-upload-*.part")}`
  ].join(" -o ");
  return `find . ! -name . \\( \\( ${excluded} \\) -prune -o -exec sh -c 'for entry in "$@"; do if [ -d "$entry" ]; then type=d; else type=f; fi; name=\${entry#./}; raw_dir="$(pwd)"; if [ "$raw_dir" = "/" ]; then raw_path="/\${entry#./}"; else raw_path="$raw_dir/\${entry#./}"; fi; path_b64=$(printf "%s" "$raw_path" | base64 2>/dev/null | tr -d "\\r\\n"); if [ -z "$path_b64" ]; then path_b64=$(printf "%s" "$raw_path" | openssl base64 -A 2>/dev/null | tr -d "\\r\\n"); fi; printf "%s\\t%s\\t%s\\n" "$name" "$type" "$path_b64"; done' sh {} + \\)`;
}

function buildRemoteDirectoryEntriesCommand() {
  return [
    `terma_probe=$(find . ${remoteDirectoryFindFilter()} -print | sed -n '1,${DETAILED_DIRECTORY_ENTRY_LIMIT + 1}p;${DETAILED_DIRECTORY_ENTRY_LIMIT + 1}q' | wc -l | tr -d '[:space:]')`,
    `if [ "$terma_probe" -gt ${DETAILED_DIRECTORY_ENTRY_LIMIT} ]; then printf '%s\\n' '__TERMA_PAGED_DIRECTORY__' >&2; exit 75; fi`,
    `if stat -c "%s" . >/dev/null 2>&1; then TERMA_STAT_STYLE=gnu`,
    `elif stat -f "%z" . >/dev/null 2>&1; then TERMA_STAT_STYLE=bsd`,
    `else echo "远程系统缺少兼容的 stat 命令" >&2; exit 1`,
    `fi`,
    `export TERMA_STAT_STYLE`,
    `find . ! -name . ! -name ${shellQuote(SFTP_RECYCLE_DIRECTORY)} ! -name ${shellQuote(LEGACY_SFTP_RECYCLE_DIRECTORY)} ! -name ${shellQuote(".terma-upload-*.part")} ! -name ${shellQuote(".tunneldesk-upload-*.part")} -prune -exec sh -c 'for entry in "$@"; do terma_link=0; terma_link_size=0; terma_link_missing=0; if [ -L "$entry" ]; then terma_link=1; fi; if [ -d "$entry" ]; then type=d; else type=f; fi; if [ "$TERMA_STAT_STYLE" = gnu ]; then if [ "$terma_link" = 1 ]; then own_meta=$(stat -c "%s %Y %a %U %G" "$entry") || exit 1; terma_link_size=\${own_meta%% *}; if [ -e "$entry" ]; then meta=$(stat -L -c "%s %Y %a %U %G" "$entry") || exit 1; else meta=$own_meta; terma_link_missing=1; fi; else meta=$(stat -c "%s %Y %a %U %G" "$entry") || exit 1; fi; else if [ "$terma_link" = 1 ]; then own_meta=$(stat -f "%z %m %Lp %Su %Sg" "$entry") || exit 1; terma_link_size=\${own_meta%% *}; if [ -e "$entry" ]; then meta=$(stat -L -f "%z %m %Lp %Su %Sg" "$entry") || exit 1; else meta=$own_meta; terma_link_missing=1; fi; else meta=$(stat -f "%z %m %Lp %Su %Sg" "$entry") || exit 1; fi; fi; name=\${entry#./}; raw_dir="$(pwd)"; if [ "$raw_dir" = "/" ]; then raw_path="/\${entry#./}"; else raw_path="$raw_dir/\${entry#./}"; fi; path_b64=$(printf "%s" "$raw_path" | base64 2>/dev/null | tr -d "\\r\\n"); if [ -z "$path_b64" ]; then path_b64=$(printf "%s" "$raw_path" | openssl base64 -A 2>/dev/null | tr -d "\\r\\n"); fi; printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$name" "$type" "$meta" "$terma_link" "$terma_link_size" "$terma_link_missing" "$path_b64"; done' sh {} +`
  ].join("; ");
}

async function enumerateRemoteDir(connectionId, remotePath = ".", signal = null) {
  const connection = getSftpConnection(connectionId);
  const dir = remotePath || ".";
  const listEntries = buildRemoteDirectoryEntriesCommand();
  const command = buildRemoteDirectoryReadCommand(
    remotePathOperand(connection, dir),
    `${buildRemoteDirectoryHeaderCommand()}; ${listEntries}`
  );
  const output = decodeRemoteFilenameOutput(connection, await runRemote(connection, command, null, 30000, signal));
  const {path:resolvedPath, rows} = parseRemoteDirectoryOutput(output);
  const entries = [];
  for (let index = 0; index < rows.length; index += 1) {
    const [name, type, meta = "", link = "0", linkSize = "0", linkMissing = "0", pathBytesB64 = ""] = rows[index].split("\t");
    const [size, mtime, mode, owner, group] = meta.trim().split(/\s+/);
    entries.push({
      name,
      type: type === "d" ? "dir" : "file",
      size: Number(size || 0),
      mtime: Number(mtime || 0),
      mode: String(mode || ""),
      owner: String(owner || ""),
      group: String(group || ""),
      path_bytes_b64:pathBytesB64,
      is_symlink:link === "1",
      link_size:link === "1" ? Number(linkSize || 0) : 0,
      link_target_missing:link === "1" && linkMissing === "1"
    });
    if ((index + 1) % DIRECTORY_PARSE_BATCH_SIZE === 0) await yieldSftpWork();
  }
  return {path:resolvedPath, entries};
}

function shouldFallbackToPagedDirectoryRead(error) {
  const message = String(error?.message || error || "");
  return /__TERMA_PAGED_DIRECTORY__|远程目录命令被连接中断|远程文件操作超时/i.test(message);
}

function normalizeRemoteDirectoryReadError(error, remotePath) {
  const message = String(error?.message || error || "");
  if (message.includes(REMOTE_DIRECTORY_PERMISSION_DENIED) || /permission denied|operation not permitted|access denied|权限不足|权限不够|拒绝访问/i.test(message)) {
    const normalized: any = new Error(`没有权限访问远程目录：${remotePath || "."}`);
    normalized.code = "SFTP_DIRECTORY_PERMISSION_DENIED";
    normalized.statusCode = 403;
    return normalized;
  }
  if (message.includes(REMOTE_DIRECTORY_NOT_FOUND)) {
    const normalized: any = new Error(`远程目录不存在：${remotePath || "."}`);
    normalized.code = "SFTP_DIRECTORY_NOT_FOUND";
    normalized.statusCode = 404;
    return normalized;
  }
  if (message.includes(REMOTE_DIRECTORY_ACCESS_FAILED)) {
    const normalized: any = new Error(`无法访问远程目录：${remotePath || "."}`);
    normalized.code = "SFTP_DIRECTORY_ACCESS_FAILED";
    normalized.statusCode = 400;
    return normalized;
  }
  if (message.includes(REMOTE_DIRECTORY_CONTENT_UNREADABLE)) {
    const normalized: any = new Error("目录存在无法读取的内容，未返回不完整大小");
    normalized.code = "SFTP_DIRECTORY_CONTENT_UNREADABLE";
    normalized.statusCode = 403;
    return normalized;
  }
  if (message.includes(REMOTE_DIRECTORY_SIZE_UNSUPPORTED)) {
    const normalized: any = new Error("远程系统缺少兼容的 stat 命令");
    normalized.code = "SFTP_DIRECTORY_SIZE_UNSUPPORTED";
    normalized.statusCode = 400;
    return normalized;
  }
  return error;
}

function directoryFallbackError(error, nativeError, remotePath) {
  const normalized = normalizeRemoteDirectoryReadError(error, remotePath);
  if (normalized?.name === "AbortError" || normalized?.code) return normalized;
  return nativeError?.publicCode === "sftp_subsystem_unavailable" ? nativeError : normalized;
}

function remoteDirectoryFindFilter() {
  return `! -name . ! -name ${shellQuote(SFTP_RECYCLE_DIRECTORY)} ! -name ${shellQuote(LEGACY_SFTP_RECYCLE_DIRECTORY)} ! -name ${shellQuote(".terma-upload-*.part")} ! -name ${shellQuote(".tunneldesk-upload-*.part")} -prune`;
}

function buildRemotePagedDirectoryEntriesCommand(options: any = {}) {
  const page = Math.max(1, Number(options.page || 1));
  const pageSize = Math.max(1, Number(options.page_size || DEFAULT_DIRECTORY_PAGE_SIZE));
  const start = (page - 1) * pageSize + 1;
  const end = start + pageSize - 1;
  const query = String(options.query || "");
  const sort = ["name", "size", "mtime"].includes(String(options.sort || "")) ? String(options.sort) : "name";
  const descending = String(options.dir || "asc") === "desc";
  const filter = remoteDirectoryFindFilter();
  const escapedQuery = shellQuote(query);
  const listedEntries = `find . ${filter} -print`;
  const pageSlice = `sed -n '${start},${end}p;${end}q'`;
  const directoryOrder = descending ? `LC_ALL=C sort -t "$TERMA_TAB" -k1,1n -k2,2r` : `LC_ALL=C sort -t "$TERMA_TAB" -k1,1n -k2,2`;
  const metadataOrder = descending
    ? `LC_ALL=C sort -t "$TERMA_TAB" -k1,1n -k2,2nr -k3,3r`
    : `LC_ALL=C sort -t "$TERMA_TAB" -k1,1n -k2,2n -k3,3`;
  const metadataEmitter = `terma_emit_metadata() { entry=$1; terma_link=0; terma_link_size=0; terma_link_missing=0; if [ -L "$entry" ]; then terma_link=1; fi; if [ -d "$entry" ]; then type=d; else type=f; fi; if [ "$TERMA_STAT_STYLE" = gnu ]; then if [ "$terma_link" = 1 ]; then own_meta=$(stat -c "%s %Y %a %U %G" "$entry") || return 1; terma_link_size=\${own_meta%% *}; if [ -e "$entry" ]; then meta=$(stat -L -c "%s %Y %a %U %G" "$entry") || return 1; else meta=$own_meta; terma_link_missing=1; fi; else meta=$(stat -c "%s %Y %a %U %G" "$entry") || return 1; fi; else if [ "$terma_link" = 1 ]; then own_meta=$(stat -f "%z %m %Lp %Su %Sg" "$entry") || return 1; terma_link_size=\${own_meta%% *}; if [ -e "$entry" ]; then meta=$(stat -L -f "%z %m %Lp %Su %Sg" "$entry") || return 1; else meta=$own_meta; terma_link_missing=1; fi; else meta=$(stat -f "%z %m %Lp %Su %Sg" "$entry") || return 1; fi; fi; set -- $meta; name=\${entry#./}; raw_path="$(pwd)/\${entry#./}"; path_b64=$(printf "%s" "$raw_path" | base64 2>/dev/null | tr -d "\\r\\n"); if [ -z "$path_b64" ]; then path_b64=$(printf "%s" "$raw_path" | openssl base64 -A 2>/dev/null | tr -d "\\r\\n"); fi; printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$name" "$type" "$1" "$2" "$3" "$4" "$5" "$terma_link" "$terma_link_size" "$terma_link_missing" "$path_b64"; }`;
  const fastMetadataEmitter = `terma_emit_all_metadata() { if [ "$TERMA_FIND_STYLE" = gnu ]; then find . -mindepth 1 -maxdepth 1 ! -name ${shellQuote(SFTP_RECYCLE_DIRECTORY)} ! -name ${shellQuote(LEGACY_SFTP_RECYCLE_DIRECTORY)} ! -name ${shellQuote(".terma-upload-*.part")} ! -name ${shellQuote(".tunneldesk-upload-*.part")} -printf '%f\\t%y\\t%s\\t%T@\\t%m\\t%u\\t%g\\n' | LC_ALL=C awk -F "$TERMA_TAB" -v q="$TERMA_QUERY" 'q == "" || index(tolower($1),tolower(q)) > 0' | while IFS="$TERMA_TAB" read -r name type size mtime mode owner group; do entry=./$name; if [ "$type" = l ]; then terma_emit_metadata "$entry" || exit 1; else if [ "$type" = d ]; then type=d; else type=f; fi; raw_dir="$(pwd)"; if [ "$raw_dir" = "/" ]; then raw_path="/$name"; else raw_path="$raw_dir/$name"; fi; path_b64=$(printf "%s" "$raw_path" | base64 2>/dev/null | tr -d "\\r\\n"); if [ -z "$path_b64" ]; then path_b64=$(printf "%s" "$raw_path" | openssl base64 -A 2>/dev/null | tr -d "\\r\\n"); fi; printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t0\\t0\\t0\\t%s\\n' "$name" "$type" "$size" "$mtime" "$mode" "$owner" "$group" "$path_b64"; fi; done; else terma_entries | while IFS= read -r entry; do terma_emit_metadata "$entry" || exit 1; done; fi; }`;
  const selectedNamePage = `terma_entries | while IFS= read -r entry; do if [ -d "$entry" ]; then printf '0\\t%s\\n' "$entry"; else printf '1\\t%s\\n' "$entry"; fi; done | ${directoryOrder} | ${pageSlice} | cut -f2- | while IFS= read -r entry; do terma_emit_metadata "$entry" || exit 1; done`;
  const selectedMetadataPage = `terma_emit_all_metadata | awk -F '\\t' -v key=${shellQuote(sort)} '{ tier=($2 == "d" ? 0 : 1); value=(key == "size" ? $3 : $4); print tier "\\t" value "\\t" $1 "\\t" $0; }' | ${metadataOrder} | ${pageSlice} | cut -f4-`;
  return [
    `TERMA_QUERY=${escapedQuery}`,
    `TERMA_TAB=$(printf '\\t')`,
    `if stat -c "%s" . >/dev/null 2>&1; then TERMA_STAT_STYLE=gnu; elif stat -f "%z" . >/dev/null 2>&1; then TERMA_STAT_STYLE=bsd; else printf '%s\\n' '远程系统缺少兼容的 stat 命令' >&2; exit 1; fi`,
    `if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then TERMA_FIND_STYLE=gnu; else TERMA_FIND_STYLE=portable; fi`,
    metadataEmitter,
    `terma_entries() { if [ -n "$TERMA_QUERY" ]; then ${listedEntries} | LC_ALL=C grep -a -F -i -- "$TERMA_QUERY"; else ${listedEntries}; fi; }`,
    fastMetadataEmitter,
    `terma_unfiltered_total=$(${listedEntries} | wc -l | tr -d '[:space:]')`,
    `terma_total=$(terma_entries | wc -l | tr -d '[:space:]')`,
    `printf '%s\\n%s\\n%s\\n%s\\n' '${REMOTE_DIRECTORY_HEADER}' "$(pwd)" "$terma_total" "$terma_unfiltered_total"`,
    sort === "name" ? selectedNamePage : selectedMetadataPage
  ].join("; ");
}

function buildRemoteDirectoryHeaderCommand() {
  return `printf '%s\\n%s\\n' '${REMOTE_DIRECTORY_HEADER}' "$(pwd)"`;
}

function buildRemoteDirectoryReadCommand(directoryOperand, body) {
  return [
    `terma_directory=${directoryOperand}`,
    `if [ ! -d "$terma_directory" ]; then printf '%s\\n' '${REMOTE_DIRECTORY_NOT_FOUND}' >&2; exit 66; fi`,
    `if [ ! -x "$terma_directory" ]; then printf '%s\\n' '${REMOTE_DIRECTORY_PERMISSION_DENIED}' >&2; exit 77; fi`,
    `cd "$terma_directory" || { printf '%s\\n' '${REMOTE_DIRECTORY_ACCESS_FAILED}' >&2; exit 78; }`,
    `{ ${body}; }`
  ].join("; ");
}

function remoteDirectoryOutputLines(output) {
  return String(output || "").split(/\r?\n/).filter((line) => line !== "");
}

function parseRemoteDirectoryHeader(lines) {
  if (lines[0] !== REMOTE_DIRECTORY_HEADER) throw new Error("远程目录响应格式无效，请重试");
  const resolvedPath = String(lines[1] || "");
  if (!resolvedPath || resolvedPath.includes("\t") || /[\0\r\n]/.test(resolvedPath)) {
    throw new Error("远程目录响应路径无效，请重试");
  }
  return resolvedPath;
}

function nativeSftpEntryType(attrs: any) {
  const mode = Number(attrs?.mode || 0);
  const kind = mode & 0o170000;
  if (kind === 0o040000) return "dir";
  return "file";
}

function nativeSftpEntryIsSymlink(attrs: any) {
  return (Number(attrs?.mode || 0) & 0o170000) === 0o120000;
}

function nativeSftpEntryMode(attrs: any) {
  const mode = Number(attrs?.mode || 0) & 0o7777;
  return mode ? mode.toString(8) : "";
}

function decodeNativeSftpName(connection, rawName, rawBytes) {
  try {
    const iconv = require("iconv-lite");
    const encoding = String(connection?.sftp_filename_encoding || "utf8").toLowerCase();
    if (Buffer.isBuffer(rawBytes)) return iconv.decode(rawBytes, encoding);
  } catch {}
  return String(rawName || "");
}

function encodeNativeSftpPath(connection, remotePath, name, rawBytes) {
  // Keep the exact filename bytes for configured legacy or mixed encodings so
  // delete/open actions still address the remote entry after display decoding.
  try {
    const iconv = require("iconv-lite");
    const encoding = String(connection?.sftp_filename_encoding || "utf8").toLowerCase();
    const base = String(remotePath || ".");
    const prefix = base === "/" ? "/" : `${base.replace(/\/+$/, "")}/`;
    const nameBytes = Buffer.isBuffer(rawBytes) ? rawBytes : iconv.encode(String(name || ""), encoding);
    return Buffer.concat([iconv.encode(prefix, encoding), nameBytes]).toString("base64");
  } catch {
    return "";
  }
}

function mapNativeSftpEntries(connection, remotePath, rawEntries) {
  const entries = [];
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    const name = decodeNativeSftpName(connection, raw?.filename, raw?.filename_bytes);
    if (!name || name === "." || name === "..") continue;
    if (SFTP_RECYCLE_DIRECTORIES.includes(name) || /^\.(?:terma|tunneldesk)-upload-.*\.part$/.test(name)) continue;
    const attrs = raw?.attrs || {};
    const targetAttrs = raw?.targetAttrs || null;
    const symlink = nativeSftpEntryIsSymlink(attrs);
    const effectiveAttrs = symlink && targetAttrs ? targetAttrs : attrs;
    const type = nativeSftpEntryType(effectiveAttrs);
    entries.push({
      name,
      type,
      size:Math.max(0, Number(effectiveAttrs.size || 0)),
      mtime:Math.max(0, Number(effectiveAttrs.mtime || 0)),
      mode:nativeSftpEntryMode(effectiveAttrs),
      owner:effectiveAttrs.uid === undefined ? "" : String(effectiveAttrs.uid),
      group:effectiveAttrs.gid === undefined ? "" : String(effectiveAttrs.gid),
      path_bytes_b64:encodeNativeSftpPath(connection, remotePath, name, raw?.filename_bytes),
      is_symlink:symlink,
      link_size:symlink ? Math.max(0, Number(attrs.size || 0)) : 0,
      link_target_missing:symlink && !targetAttrs,
      metadata_known:true
    });
  }
  return entries;
}

async function enumerateRemoteDirNative(connectionId, remotePath = ".", signal = null) {
  const connection = getSftpConnection(connectionId);
  const dir = remotePath || ".";
  const result = await readSftpDirectory(connectionId, dir, {resolveSymlinks:true, signal});
  const resolvedPath = String(result?.path || dir);
  const entries = mapNativeSftpEntries(connection, resolvedPath, result?.entries);
  for (let index = DIRECTORY_PARSE_BATCH_SIZE; index < entries.length; index += DIRECTORY_PARSE_BATCH_SIZE) {
    await yieldSftpWork();
  }
  return {path:resolvedPath, entries};
}

async function resolveRemoteDirectory(connectionId, remotePath = ".") {
  const connection = getSftpConnection(connectionId);
  const dir = remotePath || ".";
  const command = buildRemoteDirectoryReadCommand(
    remotePathOperand(connection, dir),
    buildRemoteDirectoryHeaderCommand()
  );
  try {
    const output = decodeRemoteFilenameOutput(connection, await runRemote(connection, command));
    return {path:parseRemoteDirectoryHeader(remoteDirectoryOutputLines(output))};
  } catch (error) {
    throw normalizeRemoteDirectoryReadError(error, remotePath);
  }
}

function parseRemoteDirectoryOutput(output) {
  const lines = remoteDirectoryOutputLines(output);
  return {path:parseRemoteDirectoryHeader(lines), rows:lines.slice(2)};
}

function parseRemotePagedDirectoryOutput(output) {
  const lines = remoteDirectoryOutputLines(output);
  const path = parseRemoteDirectoryHeader(lines);
  const rawTotal = String(lines[2] || "");
  const rawUnfilteredTotal = String(lines[3] || "");
  if (!/^\d+$/.test(rawTotal) || !/^\d+$/.test(rawUnfilteredTotal)) {
    throw new Error("远程目录分页响应格式无效，请重试");
  }
  const total = Number(rawTotal);
  const unfilteredTotal = Number(rawUnfilteredTotal);
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(unfilteredTotal) || unfilteredTotal < total) {
    throw new Error("远程目录分页数量无效，请重试");
  }
  return {path, total, unfilteredTotal, rows:lines.slice(4)};
}

async function listRemoteDirPaged(connectionId, remotePath, options: any = {}, signal = null) {
  const connection = getSftpConnection(connectionId);
  const dir = remotePath || ".";
  const command = buildRemoteDirectoryReadCommand(
    remotePathOperand(connection, dir),
    buildRemotePagedDirectoryEntriesCommand(options)
  );
  const output = decodeRemoteFilenameOutput(connection, await runRemote(connection, command, null, LARGE_DIRECTORY_METADATA_TIMEOUT_MS, signal));
  const {path:resolvedPath, total, unfilteredTotal, rows} = parseRemotePagedDirectoryOutput(output);
  const pageSize = Number(options.page_size || DEFAULT_DIRECTORY_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Number(options.page || 1)), totalPages);
  const sort = ["name", "size", "mtime"].includes(String(options.sort || "")) ? String(options.sort) : "name";
  const sortDir = String(options.dir || "asc") === "desc" ? "desc" : "asc";
  return {
    path:resolvedPath,
    recursive:false,
    truncated:false,
    paged:true,
    sort,
    dir:sortDir,
    entries:rows.map(line => {
      const [name, type, size = "0", mtime = "0", mode = "", owner = "", group = "", link = "0", linkSize = "0", linkMissing = "0", pathBytesB64 = ""] = line.split("\t");
      return {
        name,
        type:type === "d" ? "dir" : "file",
        size:Number(size || 0),
        mtime:Number(mtime || 0),
        mode:String(mode || ""),
        owner:String(owner || ""),
        group:String(group || ""),
        path_bytes_b64:pathBytesB64,
        is_symlink:link === "1",
        link_size:link === "1" ? Number(linkSize || 0) : 0,
        link_target_missing:link === "1" && linkMissing === "1"
      };
    }),
    page,
    page_size:pageSize,
    total,
    total_pages:totalPages,
    unfiltered_total:unfilteredTotal
  };
}

async function enumerateRemoteTree(connectionId, remotePath = ".", signal = null) {
  const connection = getSftpConnection(connectionId);
  const dir = remotePath || ".";
  const limitedEntries = `{ ${buildRemoteDirectoryHeaderCommand()}; ${buildRemoteRecursiveDirectoryEntriesCommand()}; } | sed -n '1,${MAX_RECURSIVE_SEARCH_ENTRIES + 3}p;${MAX_RECURSIVE_SEARCH_ENTRIES + 4}q'`;
  const command = buildRemoteDirectoryReadCommand(remotePathOperand(connection, dir), limitedEntries);
  const output = decodeRemoteFilenameOutput(connection, await runRemote(connection, command, null, 30000, signal));
  const {path:resolvedPath, rows:allRows} = parseRemoteDirectoryOutput(output);
  const truncated = allRows.length > MAX_RECURSIVE_SEARCH_ENTRIES;
  const rows = allRows.slice(0, MAX_RECURSIVE_SEARCH_ENTRIES);
  const entries = [];
  for (let index = 0; index < rows.length; index += 1) {
    const fields = rows[index].split("\t");
    const pathBytesB64 = fields.pop() || "";
    const type = fields.pop() || "f";
    const name = fields.join("\t");
    entries.push({
      name,
      type: type === "d" ? "dir" : "file",
      size: 0,
      mtime: 0,
      mode: "",
      owner: "",
      group: "",
      path_bytes_b64:pathBytesB64,
      metadata_known: false
    });
    if ((index + 1) % DIRECTORY_PARSE_BATCH_SIZE === 0) await yieldSftpWork();
  }
  return {path:resolvedPath, truncated, entries};
}

function awaitDirectorySnapshotRequest(request, signal = null) {
  const waiter = {};
  if (signal?.aborted) return Promise.reject(Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"}));
  request.waiters.add(waiter);
  let settled = false;
  const release = () => {
    if (settled) return;
    settled = true;
    request.waiters.delete(waiter);
    if (!request.waiters.size && !request.done) request.cancel?.();
  };
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      release();
      reject(Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"}));
    };
    if (signal) signal.addEventListener("abort", onAbort, {once:true});
    request.promise.then(
      value => {
        if (signal) signal.removeEventListener("abort", onAbort);
        release();
        resolve(value);
      },
      error => {
        if (signal) signal.removeEventListener("abort", onAbort);
        release();
        reject(error);
      }
    );
  });
}

async function loadDirectorySnapshot(connectionId, remotePath, recursive, refresh, directoryReader = null, signal = null) {
  if (signal?.aborted) throw Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"});
  if (!refresh) {
    const cached = cachedDirectorySnapshot(connectionId, remotePath, recursive);
    if (cached) return cached;
  }
  const requestKey = directoryCacheKey(connectionId, remotePath, recursive);
  const reader = directoryReader || (recursive ? enumerateRemoteTree : enumerateRemoteDirNative);
  let request = directorySnapshotRequests.get(requestKey);
  if (request?.controller?.signal.aborted || request?.reader !== reader) request = null;
  if (!request) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const readerSignal = controller?.signal || null;
    request = {
      reader,
      controller,
      waiters:new Set(),
      done:false,
      cancel:() => controller?.abort()
    };
    request.promise = Promise.resolve().then(async () => {
      for (let attempt = 0; ; attempt += 1) {
        const cacheVersion = Number(directoryCacheVersions.get(Number(connectionId)) || 0);
        const result = await reader(connectionId, remotePath, readerSignal);
        if (readerSignal?.aborted) throw Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"});
        if (Number(directoryCacheVersions.get(Number(connectionId)) || 0) !== cacheVersion) {
          const cached = cachedDirectorySnapshot(connectionId, remotePath, recursive);
          if (cached) return cached;
          if (attempt >= DIRECTORY_SNAPSHOT_MAX_RETRIES) {
            throw publicError("SFTP_DIRECTORY_CHANGED", "远程目录持续变化，请稍后刷新。", null, 409);
          }
          // Retry with the same reader. Joining a native replacement here
          // would discard an already selected shell compatibility fallback.
          if (!directorySnapshotRequests.has(requestKey)) directorySnapshotRequests.set(requestKey, request);
          continue;
        }
        const snapshot = {...result, expires_at:Date.now() + DIRECTORY_CACHE_TTL_MS};
        if (directorySnapshotRequests.get(requestKey) === request) {
          cacheDirectorySnapshot(connectionId, remotePath, snapshot, recursive);
        }
        return snapshot;
      }
    })
      .finally(() => {
        request.done = true;
        if (directorySnapshotRequests.get(requestKey) === request) directorySnapshotRequests.delete(requestKey);
      });
    directorySnapshotRequests.set(requestKey, request);
  }
  // A request can outlive every browser waiter. Keep a rejection handler on
  // the shared promise so an aborted last waiter cannot create an unhandled
  // rejection while preserving the original error for active waiters.
  request.promise.catch(() => {});
  return awaitDirectorySnapshotRequest(request, signal);
}

async function listRemoteDir(connectionId, remotePath = ".", options: any = {}) {
  const abortSignal = options?.signal || options?.abortSignal || null;
  const normalized = normalizeRemoteDirectoryListOptions(options);
  const recursive = normalized.recursive && Boolean(normalized.query);
  let snapshot;
  try {
    snapshot = await loadDirectorySnapshot(connectionId, remotePath, recursive, normalized.refresh, null, abortSignal);
  } catch (nativeError) {
    if (recursive || nativeError?.name === "AbortError" || nativeError?.code === "SFTP_DIRECTORY_CHANGED") {
      throw normalizeRemoteDirectoryReadError(nativeError, remotePath);
    }
    // Keep the shell implementation as a compatibility path for servers that
    // reject SFTP READDIR or expose an unusual filename encoding.
    try {
      snapshot = await loadDirectorySnapshot(connectionId, remotePath, false, normalized.refresh, enumerateRemoteDir, abortSignal);
    } catch (shellError) {
      if (shouldFallbackToPagedDirectoryRead(shellError)) {
        try {
          return await remotePrincipals.decorate(connectionId, await listRemoteDirPaged(connectionId, remotePath, normalized, abortSignal));
        } catch (fallbackError) {
          throw directoryFallbackError(fallbackError, nativeError, remotePath);
        }
      }
      throw directoryFallbackError(shellError, nativeError, remotePath);
    }
  }
  return remotePrincipals.decorate(connectionId, {
    path: snapshot.path,
    recursive,
    truncated:Boolean(snapshot.truncated),
    ...paginateRemoteEntries(
      snapshot.entries,
      normalized,
      snapshot.page_orders || (snapshot.page_orders = new Map())
    )
  });
}

function remoteBackupVersionTimestamp(name, prefix, fallback = 0) {
  const stamp = String(name || "").slice(String(prefix || "").length).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})-/);
  return stamp
    ? Date.UTC(Number(stamp[1]), Number(stamp[2]) - 1, Number(stamp[3]), Number(stamp[4]), Number(stamp[5]), Number(stamp[6]), Number(stamp[7]))
    : Math.max(0, Number(fallback || 0));
}

async function listRemoteFileVersions(connectionId, remotePathValue, maximum = 10) {
  const remotePath = path.posix.normalize(String(remotePathValue || "").replace(/\\/g, "/"));
  if (!remotePath || remotePath === "." || remotePath === "/" || remotePath.includes("\0") || remotePath.startsWith("../")) {
    throw new Error("远程文件路径无效");
  }
  const directory = path.posix.dirname(remotePath);
  const filename = path.posix.basename(remotePath);
  const prefix = `${filename}.bak-`;
  const limit = Math.max(1, Math.min(10, Math.trunc(Number(maximum) || 10)));
  const listing = await listRemoteDir(connectionId, directory, {
    page:1,
    page_size:200,
    query:prefix,
    // Backups use cp -p, so mtime belongs to the overwritten source. The
    // timestamp embedded in the backup name is the reliable version order.
    sort:"name",
    dir:"desc",
    refresh:true
  });
  const versions = (listing.entries || [])
    .filter(entry => entry.type === "file" && String(entry.name || "").startsWith(prefix))
    .sort((left, right) => String(right.name || "").localeCompare(String(left.name || "")))
    .slice(0, limit)
    .map(entry => {
      const name = String(entry.name || "");
      const changedAt = remoteBackupVersionTimestamp(name, prefix, Math.max(0, Number(entry.mtime || 0)) * 1000);
      return {
        name,
        path:directory === "/" ? `/${name}` : directory === "." ? name : `${directory}/${name}`,
        size:Math.max(0, Number(entry.size || 0)),
        mtime:Math.max(0, Number(entry.mtime || 0)),
        changed_at:changedAt
      };
    });
  return {path:remotePath, limit, versions};
}

function buildRemoteDirectorySizeCommand(remotePath, connection = null, token = "") {
  const pathValue = String(remotePath || "").replace(/\\/g, "/");
  if (!pathValue || pathValue.includes("\0") || pathValue.length > 4096) throw new Error("远程目录路径无效或过长");
  const safeToken = /^[a-f0-9]{8,64}$/i.test(String(token || ""))
    ? String(token)
    : randomBytes(12).toString("hex");
  return [
    `TERMA_TARGET=${remotePathOperand(connection, pathValue)}`,
    `TERMA_SIZE_FILE="\${TMPDIR:-/tmp}/.terma-size-${safeToken}"`,
    `trap 'rm -f "$TERMA_SIZE_FILE"' 0 1 2 3 15`,
    `if [ ! -d "$TERMA_TARGET" ]; then printf '%s\\n' '${REMOTE_DIRECTORY_NOT_FOUND}' >&2; exit 66; fi`,
    `if [ ! -r "$TERMA_TARGET" ] || [ ! -x "$TERMA_TARGET" ]; then printf '%s\\n' '${REMOTE_DIRECTORY_PERMISSION_DENIED}' >&2; exit 77; fi`,
    `if stat -c '%s' "$TERMA_TARGET" >/dev/null 2>&1; then TERMA_STAT_STYLE=gnu; elif stat -f '%z' "$TERMA_TARGET" >/dev/null 2>&1; then TERMA_STAT_STYLE=bsd; else printf '%s\\n' '${REMOTE_DIRECTORY_SIZE_UNSUPPORTED}' >&2; exit 69; fi`,
    `if [ "$TERMA_STAT_STYLE" = gnu ]; then if ! find "$TERMA_TARGET" -type f -exec stat -c '%s' {} + > "$TERMA_SIZE_FILE" 2>/dev/null; then printf '%s\\n' '${REMOTE_DIRECTORY_CONTENT_UNREADABLE}' >&2; exit 79; fi; else if ! find "$TERMA_TARGET" -type f -exec stat -f '%z' {} + > "$TERMA_SIZE_FILE" 2>/dev/null; then printf '%s\\n' '${REMOTE_DIRECTORY_CONTENT_UNREADABLE}' >&2; exit 79; fi; fi`,
    `awk 'BEGIN { total=0 } { if ($1 !~ /^[0-9]+$/) exit 2; total += $1 } END { if (NR == 0) print "0"; else printf "%.0f\\n", total }' "$TERMA_SIZE_FILE"`
  ].join("; ");
}

async function readRemoteDirectorySize(connectionId, remotePath) {
  const connection = getSftpConnection(connectionId);
  const command = buildRemoteDirectorySizeCommand(remotePath, connection);
  let output = "";
  try {
    output = (await runRemote(connection, command, null, 5 * 60 * 1000)).toString("utf8").trim();
  } catch (error) {
    throw normalizeRemoteDirectoryReadError(error, remotePath);
  }
  const sizeBytes = output.split(/\r?\n/).filter(Boolean).pop() || "";
  if (!/^\d+$/.test(sizeBytes)) throw new Error("远程目录大小返回格式无效");
  const exactSize = BigInt(sizeBytes);
  return {
    path:String(remotePath || ""),
    size:exactSize <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(exactSize) : null,
    size_bytes:exactSize.toString(),
    method:"recursive-file-bytes"
  };
}

async function makeRemoteDir(connectionId, remotePath, options: {exclusive?: boolean} = {}) {
  const connection = getSftpConnection(connectionId);
  if (options.exclusive) {
    const channel = await openSftpChannel(connectionId);
    try {
      await new Promise<void>((resolve, reject) => channel.mkdir(String(remotePath || ""), error => error ? reject(error) : resolve()));
      return {ok:true};
    } finally { channel.end(); }
  }
  await runRemote(connection, `mkdir -p ${remotePathOperand(connection, remotePath)}`);
  return { ok: true };
}

function normalizeRemoteCreateFilePath(remotePath) {
  const raw = String(remotePath || "").replace(/\\/g, "/").trim();
  if (!raw || raw.includes("\0") || raw.length > 4096) throw new Error("新建文件路径无效或过长");
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === "." || normalized === "/" || normalized === ".." || normalized.startsWith("../")) {
    throw new Error("新建文件路径无效");
  }
  if (raw.endsWith("/")) throw new Error("文件名不能以斜杠结尾");
  return normalized;
}

function buildRemoteCreateFileCommand(remotePath, connection = null) {
  const normalizedPath = normalizeRemoteCreateFilePath(remotePath);
  const quotedPath = remotePathOperand(connection, normalizedPath);
  return {
    path: normalizedPath,
    command: `if [ -e ${quotedPath} ] || [ -L ${quotedPath} ]; then printf '%s\\n' '目标文件已存在' >&2; exit 1; fi; : > ${quotedPath}`
  };
}

async function createRemoteFile(connectionId, remotePath) {
  const connection = getSftpConnection(connectionId);
  const { path: normalizedPath, command } = buildRemoteCreateFileCommand(remotePath, connection);
  await runRemote(connection, command, null, 60000);
  return { ok: true, path: normalizedPath };
}

function normalizeRemoteDeletePath(remotePath) {
  const raw = String(remotePath || "");
  if (!raw || raw.includes("\0") || raw.length > 4096) throw new Error("远程路径无效或过长");
  const normalized = path.posix.normalize(raw);
  if (!normalized || ["/", ".", ".."].includes(normalized) || normalized.startsWith("../")) {
    throw new Error("不能删除根目录或当前目录");
  }
  return normalized;
}

function buildDeleteRemotePathCommand(remotePath, connection = null, pathBytesB64 = "") {
  const normalizedPath = normalizeRemoteDeletePath(remotePath);
  const operand = pathBytesB64
    ? remotePathBytesOperand(connection, pathBytesB64, normalizedPath)
    : remotePathOperand(connection, normalizedPath);
  return {
    path: normalizedPath,
    path_bytes_b64: pathBytesB64 || "",
    command: `if [ ! -e ${operand} ] && [ ! -L ${operand} ]; then printf '%s\\n' '远程项目不存在' >&2; exit 1; fi; rm -rf -- ${operand}; if [ -e ${operand} ] || [ -L ${operand} ]; then printf '%s\\n' '远程项目删除后仍存在' >&2; exit 1; fi`
  };
}

async function deleteRemotePath(connectionId, remotePath) {
  const connection = getSftpConnection(connectionId);
  const request = buildDeleteRemotePathCommand(remotePath, connection);
  await runRemote(connection, request.command);
  return { ok: true };
}

function normalizeRemoteRecyclePath(remotePath) {
  const raw = String(remotePath || "");
  if (!raw || raw.includes("\0") || raw.length > 4096) throw new Error("远程路径无效或过长");
  const normalized = path.posix.normalize(raw);
  if (!normalized || ["/", ".", ".."].includes(normalized) || normalized.startsWith("../")) {
    throw new Error("不能将根目录或当前目录移入回收站");
  }
  if (normalized.split("/").some(part => SFTP_RECYCLE_DIRECTORIES.includes(part))) throw new Error("不能操作 Terma 回收站目录");
  return normalized;
}

function normalizeRemoteRecycleItemId(value) {
  const id = String(value || "").trim();
  if (!/^[a-z0-9-]{8,80}$/.test(id)) throw new Error("回收站项目编号无效");
  return id;
}

function normalizeRemoteRecycleStorage(value) {
  const storage = String(value || "terma").trim().toLowerCase();
  if (storage === "terma") return { key:"terma", directory:SFTP_RECYCLE_DIRECTORY };
  if (storage === "tunneldesk") return { key:"tunneldesk", directory:LEGACY_SFTP_RECYCLE_DIRECTORY };
  throw new Error("回收站来源无效");
}

function remoteRecycleRootAssignment(storage = "terma") {
  const directory = normalizeRemoteRecycleStorage(storage).directory;
  return `if [ -z "$HOME" ]; then echo "远端用户主目录不可用" >&2; exit 1; fi; terma_root="$HOME/${directory}"`;
}

function buildRecycleRemotePathCommand(remotePath, itemId, deletedAt = Date.now(), connection = null, pathBytesB64 = "") {
  const source = normalizeRemoteRecyclePath(remotePath);
  const id = normalizeRemoteRecycleItemId(itemId);
  const encodedPath = Buffer.from(source, "utf8").toString("base64");
  const sourceOperand = permissionPathOperand(source);
  const sourcePathOperand = pathBytesB64
    ? remotePathBytesOperand(connection, pathBytesB64, source)
    : remotePathOperand(connection, sourceOperand);
  return [
    remoteRecycleRootAssignment(),
    `terma_item="$terma_root/items/${id}"`,
    `if [ ! -e ${sourcePathOperand} ] && [ ! -L ${sourcePathOperand} ]; then echo "远程项目不存在" >&2; exit 1; fi`,
    `mkdir -p "$terma_root/items" && mkdir "$terma_item"`,
    `printf '%s\\n' ${shellQuote(encodedPath)} > "$terma_item/path.b64"`,
    `printf '%s\\n' ${shellQuote(String(Number(deletedAt) || Date.now()))} > "$terma_item/deleted-at"`,
    `if mv ${sourcePathOperand} "$terma_item/payload"; then :; else rm -rf "$terma_item"; exit 1; fi`,
    `if [ -e ${sourcePathOperand} ] || [ -L ${sourcePathOperand} ]; then echo "远程项目移入回收站后仍存在" >&2; exit 1; fi`,
    `if [ ! -e "$terma_item/payload" ] && [ ! -L "$terma_item/payload" ]; then echo "回收站项目写入失败" >&2; exit 1; fi`
  ].join("; ");
}

function buildDeleteRemoteFileCommand(remotePath, connection = null) {
  const normalizedPath = normalizeRemoteDeletePath(remotePath);
  const operand = remotePathOperand(connection, normalizedPath);
  return {
    path:normalizedPath,
    command:`if [ -L ${operand} ] || [ ! -f ${operand} ]; then printf '%s\\n' '远程目标不是可删除的普通文件' >&2; exit 1; fi; rm -f -- ${operand}; if [ -e ${operand} ] || [ -L ${operand} ]; then printf '%s\\n' '远程文件删除后仍存在' >&2; exit 1; fi`
  };
}

async function deleteRemoteFile(connectionId, remotePath) {
  const connection = getSftpConnection(connectionId);
  const request = buildDeleteRemoteFileCommand(remotePath, connection);
  await runRemote(connection, request.command);
  return {ok:true,path:request.path};
}

function buildListRemoteRecycleCommand() {
  const commands = [`if [ -z "$HOME" ]; then echo "远端用户主目录不可用" >&2; exit 1; fi`];
  for (const storage of ["terma", "tunneldesk"]) {
    const source = normalizeRemoteRecycleStorage(storage);
    commands.push(
      `terma_root="$HOME/${source.directory}"`,
      `terma_items="$terma_root/items"`,
      `if [ -d "$terma_items" ]; then for terma_item in "$terma_items"/*; do [ -d "$terma_item" ] || continue; terma_id=\${terma_item##*/}; terma_path=$(tr -d '\\r\\n' < "$terma_item/path.b64" 2>/dev/null) || continue; terma_deleted=$(tr -d '\\r\\n' < "$terma_item/deleted-at" 2>/dev/null); if [ -d "$terma_item/payload" ]; then terma_type=dir; else terma_type=file; fi; printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$terma_id" "$terma_path" "$terma_deleted" "$terma_type" ${shellQuote(source.key)}; done; fi`
    );
  }
  return commands.join("; ");
}

function decodeRemoteRecyclePath(value) {
  const encoded = String(value || "").trim();
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error("回收站元数据已损坏");
  return normalizeRemoteRecyclePath(Buffer.from(encoded, "base64").toString("utf8"));
}

function parseRemoteRecycleItems(output) {
  return String(output || "").split(/\r?\n/).filter(Boolean).map((line) => {
    const [rawId, encodedPath, rawDeletedAt, rawType, rawStorage] = line.split("\t");
    const id = normalizeRemoteRecycleItemId(rawId);
    const originalPath = decodeRemoteRecyclePath(encodedPath);
    return {
      id,
      original_path: originalPath,
      name: path.posix.basename(originalPath),
      type: rawType === "dir" ? "dir" : "file",
      deleted_at: Number(rawDeletedAt) || 0,
      storage: normalizeRemoteRecycleStorage(rawStorage || "terma").key
    };
  }).sort((left, right) => right.deleted_at - left.deleted_at);
}

function buildRestoreRemoteRecycleCommand(itemId, originalPath, connection = null, storage = "terma") {
  const id = normalizeRemoteRecycleItemId(itemId);
  const target = normalizeRemoteRecyclePath(originalPath);
  const targetOperand = permissionPathOperand(target);
  const parentOperand = permissionPathOperand(path.posix.dirname(target));
  return [
    remoteRecycleRootAssignment(storage),
    `terma_item="$terma_root/items/${id}"`,
    `if [ ! -e "$terma_item/payload" ] && [ ! -L "$terma_item/payload" ]; then echo "回收站项目不存在" >&2; exit 1; fi`,
    `if [ -e ${remotePathOperand(connection, targetOperand)} ] || [ -L ${remotePathOperand(connection, targetOperand)} ]; then echo "原路径已有同名项目，无法恢复" >&2; exit 1; fi`,
    `mkdir -p ${remotePathOperand(connection, parentOperand)}`,
    `mv "$terma_item/payload" ${remotePathOperand(connection, targetOperand)}`,
    `rm -rf "$terma_item"`
  ].join("; ");
}

function buildDeleteRemoteRecycleCommand(itemId, storage = "terma") {
  const id = normalizeRemoteRecycleItemId(itemId);
  return `${remoteRecycleRootAssignment(storage)}; terma_item="$terma_root/items/${id}"; if [ ! -d "$terma_item" ]; then echo "回收站项目不存在" >&2; exit 1; fi; rm -rf "$terma_item"`;
}

function buildClearRemoteRecycleCommand() {
  return ["terma", "tunneldesk"].map(storage => `${remoteRecycleRootAssignment(storage)}; rm -rf "$terma_root/items"; mkdir -p "$terma_root/items"`).join("; ");
}

async function readRemoteRecycleItem(connection, itemId, storage = "terma") {
  const id = normalizeRemoteRecycleItemId(itemId);
  const command = `${remoteRecycleRootAssignment(storage)}; terma_item="$terma_root/items/${id}"; cat "$terma_item/path.b64"`;
  return decodeRemoteRecyclePath((await runRemote(connection, command)).toString("utf8"));
}

async function recycleRemotePath(connectionId, remotePath) {
  const connection = getSftpConnection(connectionId);
  const id = `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
  const deletedAt = Date.now();
  const originalPath = normalizeRemoteRecyclePath(remotePath);
  await runRemote(connection, buildRecycleRemotePathCommand(originalPath, id, deletedAt, connection), null, 60000);
  return { ok: true, recycled: true, id, original_path: originalPath, deleted_at: deletedAt };
}

async function listRemoteRecycleItems(connectionId, options: any = {}) {
  const connection = getSftpConnection(connectionId);
  const allItems = parseRemoteRecycleItems((await runRemote(connection, buildListRemoteRecycleCommand())).toString("utf8"));
  const requestedPage = Number(options.page || 1);
  const requestedPageSize = Number(options.page_size || 50);
  const pageSize = [25, 50, 100, 200].includes(requestedPageSize) ? requestedPageSize : 50;
  const total = allItems.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Number.isFinite(requestedPage) ? Math.trunc(requestedPage) : 1), totalPages);
  const offset = (page - 1) * pageSize;
  return {
    items:allItems.slice(offset, offset + pageSize),
    page,
    page_size:pageSize,
    total,
    total_pages:totalPages
  };
}

async function restoreRemoteRecycleItem(connectionId, itemId, storage = "terma") {
  const connection = getSftpConnection(connectionId);
  const originalPath = await readRemoteRecycleItem(connection, itemId, storage);
  await runRemote(connection, buildRestoreRemoteRecycleCommand(itemId, originalPath, connection, storage), null, 60000);
  return { ok: true, original_path: originalPath };
}

async function deleteRemoteRecycleItem(connectionId, itemId, storage = "terma") {
  const connection = getSftpConnection(connectionId);
  await runRemote(connection, buildDeleteRemoteRecycleCommand(itemId, storage), null, 60000);
  return { ok: true };
}

async function clearRemoteRecycleItems(connectionId) {
  const connection = getSftpConnection(connectionId);
  await runRemote(connection, buildClearRemoteRecycleCommand(), null, 60000);
  return { ok: true };
}

async function renameRemotePath(connectionId, from, to) {
  const channel = await openSftpChannel(connectionId);
  try { return await renameSftpEntry(channel, String(from || ""), String(to || "")); }
  finally { try { channel.end(); } catch {} }
}

function normalizeRemotePrincipal(value, label) {
  const principal = String(value || "").trim();
  if (!principal) return "";
  if (principal.length > 64 || !/^(?:[A-Za-z_][A-Za-z0-9_.-]*|[0-9]+)$/.test(principal)) throw new Error(`${label}格式无效`);
  return principal;
}

function normalizeRemotePermissionRequest(paths, mode, recursive = false, owner = "", group = "") {
  const source = Array.isArray(paths) ? paths : [paths];
  if (!source.length || source.some(item => typeof item !== "string" || !item.length)) throw new Error("请选择要设置权限的文件或目录");
  const normalizedPaths = [...new Set(source
    .map((item) => path.posix.normalize(item))
    .filter(Boolean))];
  if (!normalizedPaths.length) throw new Error("请选择要设置权限的文件或目录");
  if (normalizedPaths.length > 200) throw new Error("一次最多设置 200 个文件或目录的权限");
  if (normalizedPaths.some((item) => item.includes("\0") || item.length > 4096)) throw new Error("远程路径无效或过长");
  if (normalizedPaths.reduce((total, item) => total + item.length, 0) > 32768) throw new Error("所选远程路径总长度过长");
  const normalizedMode = String(mode ?? "").trim();
  if (!/^[0-7]{3}$/.test(normalizedMode)) throw new Error("权限值必须是三位八进制数字，例如 755");
  const applyRecursively = recursive === true;
  if (normalizedPaths.some((item) => item === ".." || item.startsWith("../"))) throw new Error("远程路径不能越出当前连接目录");
  if (applyRecursively && normalizedPaths.some((item) => ["/", ".", ".."].includes(item.replace(/\/+$/, "") || "/"))) {
    throw new Error("不能对根目录或当前目录递归设置权限");
  }
  return {
    paths: normalizedPaths,
    mode: normalizedMode,
    recursive: applyRecursively,
    owner: normalizeRemotePrincipal(owner, "所有者"),
    group: normalizeRemotePrincipal(group, "用户组")
  };
}

function buildRemotePermissionCommand(request, connection = null) {
  const normalized = normalizeRemotePermissionRequest(request?.paths, request?.mode, request?.recursive, request?.owner, request?.group);
  const permissionPaths = normalized.paths.map(permissionPathOperand);
  const quotedPaths = permissionPaths.map((item) => remotePathOperand(connection, item)).join(" ");
  const commands = permissionPaths.map((item) => `if [ -L ${remotePathOperand(connection, item)} ]; then echo "暂不支持修改符号链接权限" >&2; exit 1; fi`);
  const recursiveFlag = normalized.recursive ? "-R " : "";
  if (normalized.owner && normalized.group) {
    commands.push(`chown ${recursiveFlag}${shellQuote(`${normalized.owner}:${normalized.group}`)} ${quotedPaths}`);
  } else if (normalized.owner) {
    commands.push(`chown ${recursiveFlag}${shellQuote(normalized.owner)} ${quotedPaths}`);
  } else if (normalized.group) {
    commands.push(`chgrp ${recursiveFlag}${shellQuote(normalized.group)} ${quotedPaths}`);
  }
  commands.push(`chmod ${recursiveFlag}${normalized.mode} ${quotedPaths}`);
  return commands.join(" && ");
}

async function setRemotePermissions(connectionId, paths, mode, recursive = false, owner = "", group = "") {
  const connection = getSftpConnection(connectionId);
  const request = normalizeRemotePermissionRequest(paths, mode, recursive, owner, group);
  await runRemote(connection, buildRemotePermissionCommand(request, connection), null, 120000);
  invalidateRemoteDirectoryCache(connectionId);
  return { ok: true, ...request };
}

async function copyRemotePaths(connectionId, paths, targetDir) {
  const connection = getSftpConnection(connectionId);
  const quoted = (paths || []).map((item) => remotePathOperand(connection, item)).join(" ");
  if (!quoted) throw new Error("请选择要复制的文件");
  await runRemote(connection, `cp -a -- ${quoted} ${remotePathOperand(connection, targetDir)}`, null, 120000);
  return { ok: true };
}

async function moveRemotePaths(connectionId, paths, targetDir) {
  const connection = getSftpConnection(connectionId);
  const quoted = (paths || []).map((item) => remotePathOperand(connection, item)).join(" ");
  if (!quoted) throw new Error("请选择要移动的文件");
  await runRemote(connection, `mv -- ${quoted} ${remotePathOperand(connection, targetDir)}`, null, 120000);
  return { ok: true };
}

async function extractRemoteArchive(connectionId, remotePath, targetDir, options: any = {}) {
  const connection = getSftpConnection(connectionId);
  const request = buildRemoteExtractCommand(connection, remotePath, targetDir, options);
  await runRemote(connection, request.command, null, 120000);
  return { ok: true };
}

function normalizeOpenFileLimit(value) {
  const limit = Number(value || DEFAULT_MAX_OPEN_FILE_SIZE);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 * 1024 * 1024) throw new Error("SFTP 文件打开上限无效");
  return limit;
}

function formatOpenFileSize(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2).replace(/\.00$/, "")} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2).replace(/\.00$/, "")} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${bytes} B`;
}

function humanizeOpenFileError(value, maximumBytes) {
  const message = String(value?.message || value || "远程文件读取失败").trim();
  const linked = /符号链接本身为\s+(\d+)\s+B，目标文件实际为\s+(\d+)\s+B/.exec(message);
  if (linked) {
    return `符号链接本身为 ${formatOpenFileSize(linked[1])}，目标文件实际为 ${formatOpenFileSize(linked[2])}，超过 ${formatOpenFileSize(maximumBytes)}，不能在程序中打开；可在 SFTP 页面全局设置中调整打开上限`;
  }
  const regular = /文件实际为\s+(\d+)\s+B/.exec(message);
  if (regular) {
    return `文件实际为 ${formatOpenFileSize(regular[1])}，超过 ${formatOpenFileSize(maximumBytes)}，不能在程序中打开；可在 SFTP 页面全局设置中调整打开上限`;
  }
  return message;
}

function normalizeRemoteUploadName(value) {
  const name = String(value || "").trim();
  if (!name || name === "." || name === ".." || /[\\/\\\\\0]/.test(name)) {
    throw new Error("上传文件名无效");
  }
  if (Buffer.byteLength(name, "utf8") > 255) throw new Error("上传文件名过长");
  return name;
}

function normalizeRemoteUploadDirectory(value) {
  const raw = String(value || ".").replace(/\\\\/g, "/").trim();
  if (!raw || raw.includes("\0") || raw.length > 4096) throw new Error("上传目录无效");
  return raw;
}

function joinRemoteUploadPath(directory, name) {
  const dir = directory === "/" ? "/" : directory.replace(/\/+$/, "") || ".";
  return dir === "/" ? `/${name}` : dir === "." ? name : `${dir}/${name}`;
}

async function remotePathExists(connection, remotePath) {
  const output = await runRemote(
    connection,
    `if [ -e ${remotePathOperand(connection, remotePath)} ] || [ -L ${remotePathOperand(connection, remotePath)} ]; then printf '1'; else printf '0'; fi`
  );
  return output.toString("utf8") === "1";
}

function suffixedRemoteUploadName(name, index) {
  const extension = path.posix.extname(name);
  const base = extension && extension !== name ? name.slice(0, -extension.length) : name;
  return `${base} (${index})${extension}`;
}

async function resolveRemoteUploadTarget(connectionId, directory, filename, conflict = "error") {
  const connection = getSftpConnection(connectionId);
  const dir = normalizeRemoteUploadDirectory(directory);
  const name = normalizeRemoteUploadName(filename);
  const requestedPath = joinRemoteUploadPath(dir, name);
  const exists = await remotePathExists(connection, requestedPath);
  if (!exists) return { path:requestedPath, name, exists:false, renamed:false };
  if (conflict === "overwrite") return { path:requestedPath, name, exists:true, renamed:false };
  if (conflict !== "rename") return { path:requestedPath, name, exists:true, renamed:false };
  for (let index = 1; index <= 9999; index += 1) {
    const candidateName = suffixedRemoteUploadName(name, index);
    if (!await remotePathExists(connection, joinRemoteUploadPath(dir, candidateName))) {
      return { path:joinRemoteUploadPath(dir, candidateName), name:candidateName, exists:true, renamed:true };
    }
  }
  throw new Error("无法为上传文件生成可用名称");
}

async function planRemoteUploads(connectionId, directory, filenames) {
  const source = Array.isArray(filenames) ? filenames : [];
  if (!source.length || source.length > 200) throw new Error("一次最多检查 200 个上传文件");
  const seen = new Set();
  const items = [];
  for (const rawName of source) {
    const name = normalizeRemoteUploadName(rawName);
    if (seen.has(name)) continue;
    seen.add(name);
    const target = await resolveRemoteUploadTarget(connectionId, directory, name, "error");
    const renamed = target.exists ? await resolveRemoteUploadTarget(connectionId, directory, name, "rename") : target;
    items.push({ name, exists:target.exists, suggested_name:renamed.name, suggested_path:renamed.path });
  }
  return { directory:normalizeRemoteUploadDirectory(directory), items };
}

// POSIX numeric long listing places the regular file or link size before the filename.
// Parse only that field and suppress glob expansion even for unusual names.
const REMOTE_LS_FILE_SIZE = `terma_ls_size() ( terma_type=$1; shift; terma_row=$(LC_ALL=C ls -ldn "$@" -- "$TERMA_TARGET" 2>/dev/null) || return 1; set -f; set -- $terma_row; case "\${1-}" in "$terma_type"*) ;; *) return 1;; esac; case "\${5-}" in ""|*[!0-9]*) return 1;; esac; printf "%s\\n" "$5"; )`;

function remoteFileOpenGuard(remotePath, limit, connection) {
  const limitMb = Math.max(1, Math.round(limit / 1024 / 1024));
  return [
    `TERMA_TARGET=${remotePathOperand(connection, remotePath)}`,
    `TERMA_LIMIT=${limit}`,
    `if [ -L "$TERMA_TARGET" ]; then TERMA_IS_LINK=1; else TERMA_IS_LINK=0; fi`,
    `if [ "$TERMA_IS_LINK" = 1 ] && [ ! -e "$TERMA_TARGET" ]; then printf "%s\\n" "符号链接指向的目标不存在" >&2; exit 1; fi`,
    `if [ ! -f "$TERMA_TARGET" ]; then printf "%s\\n" "目标不是普通文件" >&2; exit 1; fi`,
    REMOTE_LS_FILE_SIZE,
    `if TERMA_SIZE=$(stat -L -c "%s" "$TERMA_TARGET" 2>/dev/null); then if [ "$TERMA_IS_LINK" = 1 ]; then TERMA_LINK_SIZE=$(stat -c "%s" "$TERMA_TARGET"); fi`,
    `elif TERMA_SIZE=$(stat -L -f "%z" "$TERMA_TARGET" 2>/dev/null); then if [ "$TERMA_IS_LINK" = 1 ]; then TERMA_LINK_SIZE=$(stat -f "%z" "$TERMA_TARGET"); fi`,
    `elif TERMA_SIZE=$(terma_ls_size - -L); then if [ "$TERMA_IS_LINK" = 1 ]; then TERMA_LINK_SIZE=$(terma_ls_size l); fi`,
    `else printf "%s\\n" "无法读取远程文件大小" >&2; exit 1; fi`,
    `case "$TERMA_SIZE" in ""|*[!0-9]*) printf "%s\\n" "远程文件大小返回格式无效" >&2; exit 1;; esac`,
    `if [ "$TERMA_SIZE" -gt "$TERMA_LIMIT" ]; then if [ "$TERMA_IS_LINK" = 1 ]; then printf "符号链接本身为 %s B，目标文件实际为 %s B，超过 ${limitMb} MB，不能在程序中打开；可在 SFTP 页面全局设置中调整打开上限\\n" "\${TERMA_LINK_SIZE:-0}" "$TERMA_SIZE" >&2; else printf "文件实际为 %s B，超过 ${limitMb} MB，不能在程序中打开；可在 SFTP 页面全局设置中调整打开上限\\n" "$TERMA_SIZE" >&2; fi; exit 1; fi`
  ];
}

function buildReadRemoteBinaryCommand(remotePath, maximumBytes, connection = null) {
  const limit = normalizeOpenFileLimit(maximumBytes);
  return [
    ...remoteFileOpenGuard(remotePath, limit, connection),
    `head -c ${limit + 1} "$TERMA_TARGET"`
  ].join("; ");
}

// These read operations do not need stdin for data. Pass the quoted script to
// a fixed command so the login shell sees neither the path nor the payload.
const FILE_READ_SHELL = "/bin/sh -s";
const fileReadScript = (script: string) => Buffer.from(`${script}\n`, "utf8");

function runFileRead(connection, command: string, timeoutMs = 30000) {
  return runRemoteCommand(connection, FILE_READ_SHELL, fileReadScript(command), timeoutMs);
}

function spawnFileRead(connection, command: string) {
  const child = spawnSftpSessionCommand(connection, FILE_READ_SHELL);
  child.stdin.end(fileReadScript(command));
  return child;
}

async function readRemoteBinaryFile(connectionId, remotePath, maximumBytes = DEFAULT_MAX_OPEN_FILE_SIZE) {
  const connection = getSftpConnection(connectionId);
  const limit = normalizeOpenFileLimit(maximumBytes);
  let body;
  try {
    body = await runFileRead(connection, buildReadRemoteBinaryCommand(remotePath, limit, connection), 60000);
  } catch (error) {
    throw new Error(humanizeOpenFileError(error, limit));
  }
  if (body.length > limit) throw new Error(`文件超过 ${Math.round(limit / 1024 / 1024)} MB，不能在程序中打开；可在 SFTP 页面全局设置中调整打开上限`);
  return {content:body, size:body.length, limit};
}

async function readRemoteFileMetadata(connectionId, remotePath) {
  const connection = getSftpConnection(connectionId);
  const command = [
    `TERMA_TARGET=${remotePathOperand(connection, remotePath)}`,
    `if [ -L "$TERMA_TARGET" ] && [ ! -e "$TERMA_TARGET" ]; then printf "%s\\n" "符号链接指向的目标不存在" >&2; exit 1; fi`,
    `if [ ! -f "$TERMA_TARGET" ]; then printf "%s\\n" "目标不是普通文件" >&2; exit 1; fi`,
    REMOTE_LS_FILE_SIZE,
    `if TERMA_META=$(stat -L -c "%s %Y" "$TERMA_TARGET" 2>/dev/null) || TERMA_META=$(stat -L -f "%z %m" "$TERMA_TARGET" 2>/dev/null); then printf "%s\\n" "$TERMA_META"`,
    `elif TERMA_SIZE=$(terma_ls_size - -L) && TERMA_MTIME=$(date -r "$TERMA_TARGET" +%s 2>/dev/null); then printf "%s %s\\n" "$TERMA_SIZE" "$TERMA_MTIME"`,
    `else printf "%s\\n" "无法读取远程文件元数据" >&2; exit 1; fi`
  ].join("; ");
  const output = (await runFileRead(connection, command)).toString("utf8").trim();
  const match = /^(\d+)\s+(\d+)$/.exec(output);
  if (!match) throw new Error("远程文件元数据返回格式无效");
  return {size:Number(match[1]), mtime:Number(match[2])};
}

function buildStreamRemoteOpenCommand(remotePath, maximumBytes, connection = null) {
  const limit = normalizeOpenFileLimit(maximumBytes);
  return [
    ...remoteFileOpenGuard(remotePath, limit, connection),
    `printf "TERMA_OPEN_READY:%s:%s:%s\\n" "$TERMA_SIZE" "$TERMA_IS_LINK" "\${TERMA_LINK_SIZE:-0}"`,
    `head -c "$TERMA_SIZE" < "$TERMA_TARGET"`
  ].join("; ");
}

function streamRemoteOpenFile(connectionId, remotePath, maximumBytes, res, req, secureResponseHeaders = headers => headers) {
  const connection = getSftpConnection(connectionId);
  const limit = normalizeOpenFileLimit(maximumBytes);
  const child = spawnFileRead(connection, buildStreamRemoteOpenCommand(remotePath, limit, connection));
  let headerBuffer = Buffer.alloc(0);
  let headersSent = false;
  let completed = false;
  let expectedSize = -1;
  let writtenSize = 0;
  let stderrSize = 0;
  const stderr = [];
  const cleanup = () => {
    req?.removeListener("aborted", abort);
    res?.removeListener("close", onResponseClose);
  };
  const abort = () => {
    if (completed) return;
    completed = true;
    cleanup();
    try { child.kill("SIGKILL"); } catch {}
  };
  const onResponseClose = () => {
    if (!res.writableEnded) abort();
  };
  const sendError = value => {
    if (completed) return;
    completed = true;
    cleanup();
    const message = humanizeOpenFileError(value, limit);
    if (headersSent || res.headersSent) {
      try { res.destroy(new Error(message)); } catch {}
      return;
    }
    const body = Buffer.from(JSON.stringify({error:message}), "utf8");
    res.writeHead(500, secureResponseHeaders({
      "Content-Type":"application/json; charset=utf-8",
      "Content-Length":body.length,
      "Cache-Control":"no-store"
    }));
    res.end(body);
  };
  const writeBody = chunk => {
    if (!chunk.length || completed) return;
    if (expectedSize < 0 || writtenSize + chunk.length > expectedSize) {
      sendError("远程文件内容超过声明大小");
      try { child.kill("SIGKILL"); } catch {}
      return;
    }
    writtenSize += chunk.length;
    if (!res.write(chunk)) {
      child.stdout.pause();
      res.once("drain", () => {
        if (!completed) child.stdout.resume();
      });
    }
  };
  req?.once("aborted", abort);
  res?.once("close", onResponseClose);
  child.stdout.on("data", chunk => {
    if (completed) return;
    if (headersSent) return writeBody(chunk);
    headerBuffer = Buffer.concat([headerBuffer, chunk]);
    const newline = headerBuffer.indexOf(0x0a);
    if (newline < 0 && headerBuffer.length > 1024) return sendError("远程文件流响应头无效");
    if (newline < 0) return;
    if (newline > 1024) return sendError("远程文件流响应头无效");
    const marker = headerBuffer.subarray(0, newline).toString("utf8").trim();
    const match = /^TERMA_OPEN_READY:(\d+):([01]):(\d+)$/.exec(marker);
    if (!match) return sendError("远程文件流响应头无效");
    const size = Number(match[1]);
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) return sendError("远程文件大小超出允许范围");
    expectedSize = size;
    headersSent = true;
    res.writeHead(200, secureResponseHeaders({
      "Content-Type":"application/octet-stream",
      "Content-Length":size,
      "Cache-Control":"no-store",
      "X-Terma-File-Size":size,
      "X-Terma-File-Limit":limit,
      "X-Terma-File-Link":match[2]
    }));
    writeBody(headerBuffer.subarray(newline + 1));
    headerBuffer = Buffer.alloc(0);
  });
  child.stderr.on("data", chunk => {
    if (stderrSize >= 64 * 1024) return;
    const bounded = chunk.subarray(0, 64 * 1024 - stderrSize);
    stderr.push(bounded);
    stderrSize += bounded.length;
  });
  child.on("error", error => sendError(error));
  child.on("close", code => {
    if (completed) return;
    if (!headersSent || code !== 0 || writtenSize !== expectedSize) {
      const sizeMismatch = headersSent && code === 0 && writtenSize !== expectedSize
        ? `远程文件读取不完整：${formatOpenFileSize(writtenSize)} / ${formatOpenFileSize(expectedSize)}`
        : "";
      sendError(Buffer.concat(stderr).toString("utf8").trim() || sizeMismatch || `远程文件读取失败（退出码 ${code ?? "?"}）`);
      return;
    }
    completed = true;
    cleanup();
    res.end();
  });
}

async function readRemoteTextFile(connectionId, remotePath, requestedEncoding = "", maximumBytes = DEFAULT_MAX_OPEN_FILE_SIZE) {
  const connection = getSftpConnection(connectionId);
  const {content:body, size, limit} = await readRemoteBinaryFile(connectionId, remotePath, maximumBytes);
  if (body.includes(0)) throw new Error("该文件包含二进制内容，无法安全地以文本编辑");
  const preferred = normalizeTextEncoding(requestedEncoding || connection.sftp_text_encoding || "auto");
  const decoded = decodeRemoteText(body, preferred);
  return { ...decoded, preferred_encoding: connection.sftp_text_encoding || "auto", size, limit };
}
function streamRemoteFile(connectionId, remotePath, res, req) {
  const connection = getSftpConnection(connectionId);
  const basename = String(remotePath || "").split("/").pop() || "download";
  const child = spawnFileRead(connection, `cat -- ${remotePathOperand(connection, remotePath)}`);
  let headersSent = false;
  let stderr = [];
  let aborted = false;
  const sendError = (message) => {
    if (headersSent || res.writableEnded) { try { res.end(); } catch {} return; }
    try {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: message }));
    } catch {}
  };
  const onAbort = () => {
    aborted = true;
    try { child.kill("SIGKILL"); } catch {}
  };
  if (req) req.on("close", onAbort);
  child.stdout.on("data", (chunk) => {
    if (aborted) return;
    if (!headersSent) {
      headersSent = true;
      try {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(basename)}"`,
          "Cache-Control": "no-store"
        });
      } catch {}
    }
    if (!res.write(chunk)) {
      child.stdout.pause();
      res.once("drain", () => child.stdout.resume());
    }
  });
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  child.on("error", (error) => sendError(error.message || "远程文件读取失败"));
  child.on("close", (code) => {
    if (req) req.removeListener("close", onAbort);
    if (aborted) return;
    if (code !== 0 && !headersSent) {
      const message = Buffer.concat(stderr).toString("utf8").trim() || `远程文件读取失败（退出码 ${code ?? "?"}）`;
      sendError(message);
      return;
    }
    try { res.end(); } catch {}
  });
}

async function writeRemoteFile(connectionId, remotePath, data, options: { backup?: boolean } = {}) {
  const connection = getSftpConnection(connectionId);
  if (typeof remotePath !== "string" || !remotePath || remotePath.includes("\0") || remotePath.length > 4096) throw new Error("远程文件路径无效或过长");
  const quotedPath = remotePathOperand(connection, remotePath);
  let backupPath = null;
  let command = "";
  if (options.backup) {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
    backupPath = `${remotePath}.bak-${stamp}-${randomBytes(4).toString("hex")}`;
    command = `cp -p -- ${quotedPath} ${remotePathOperand(connection, backupPath)} && `;
  }
  const request = prepareRemotePosixInput(`${command}cat > ${quotedPath}`, Buffer.from(data));
  await runRemoteCommand(connection, request.command, request.input, 60000);
  return { ok: true, backup_path: backupPath };
}

async function setRemoteFileMtime(connectionId, remotePath, mtimeSeconds) {
  const connection = getSftpConnection(connectionId);
  const epoch = Math.max(0, Math.floor(Number(mtimeSeconds || 0)));
  if (!epoch) return {ok:true};
  const target = remotePathOperand(connection, remotePath);
  const command = `touch -m -d @${epoch} -- ${target} 2>/dev/null || { TERMA_STAMP=$(date -r ${epoch} +%Y%m%d%H%M.%S 2>/dev/null) && touch -m -t "$TERMA_STAMP" ${target}; }`;
  await runRemote(connection, command, null, 30000);
  invalidateRemoteDirectoryCache(connectionId);
  return {ok:true};
}

module.exports = {
  readRemotePrincipals,
  listRemoteDir,
  resolveRemoteDirectory,
  listRemoteFileVersions,
  __remoteBackupVersionTimestamp:remoteBackupVersionTimestamp,
  __buildRemoteDirectoryEntriesCommand:buildRemoteDirectoryEntriesCommand,
  __mapNativeSftpEntries:mapNativeSftpEntries,
  __buildRemoteDirectoryReadCommand:buildRemoteDirectoryReadCommand,
  __buildRemotePagedDirectoryEntriesCommand:buildRemotePagedDirectoryEntriesCommand,
  __buildRemoteRecursiveDirectoryEntriesCommand:buildRemoteRecursiveDirectoryEntriesCommand,
  __parseRemoteDirectoryOutput:parseRemoteDirectoryOutput,
  __parseRemotePagedDirectoryOutput:parseRemotePagedDirectoryOutput,
  __normalizeRemoteDirectoryReadError:normalizeRemoteDirectoryReadError,
  __shouldFallbackToPagedDirectoryRead:shouldFallbackToPagedDirectoryRead,
  buildRemoteDirectorySizeCommand,
  readRemoteDirectorySize,
  normalizeRemoteDirectoryListOptions,
  paginateRemoteEntries,
  invalidateRemoteDirectoryCache,
  __cacheDirectorySnapshot: cacheDirectorySnapshot,
  __cachedDirectorySnapshot: cachedDirectorySnapshot,
  __loadDirectorySnapshot: loadDirectorySnapshot,
  makeRemoteDir,
  buildRemoteCreateFileCommand,
  createRemoteFile,
  buildDeleteRemotePathCommand,
  deleteRemotePath,
  buildDeleteRemoteFileCommand,
  deleteRemoteFile,
  recycleRemotePath,
  listRemoteRecycleItems,
  restoreRemoteRecycleItem,
  deleteRemoteRecycleItem,
  clearRemoteRecycleItems,
  buildRecycleRemotePathCommand,
  buildListRemoteRecycleCommand,
  buildRestoreRemoteRecycleCommand,
  buildDeleteRemoteRecycleCommand,
  buildClearRemoteRecycleCommand,
  parseRemoteRecycleItems,
  copyRemotePaths,
  moveRemotePaths,
  normalizeRemotePermissionRequest,
  buildRemotePermissionCommand,
  setRemotePermissions,
  extractRemoteArchive,
  renameRemotePath,
  readRemoteTextFile,
  readRemoteBinaryFile,
  readRemoteFileMetadata,
  spawnFileRead,
  streamRemoteOpenFile,
  __buildStreamRemoteOpenCommand:buildStreamRemoteOpenCommand,
  __buildReadRemoteBinaryCommand:buildReadRemoteBinaryCommand,
  decodeRemoteText,
  encodeRemoteText,
  normalizeTextEncoding,
  planRemoteUploads,
  remotePathBytesOperand,
  remotePathOperand,
  resolveRemoteUploadTarget,
  decodeRemoteFilenameOutput,
  writeRemoteFile,
  setRemoteFileMtime,
  streamRemoteFile
};
