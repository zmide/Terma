package com.zmide.terma

import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

/** SAF-to-SFTP comparison. It never converts a content URI into a host path. */
internal object NativeSftpSync {
    enum class Mode { UPLOAD, DOWNLOAD, BIDIRECTIONAL }
    enum class ActionType { UPLOAD, DOWNLOAD, CONFLICT }
    enum class Reason { TYPE_COLLISION, REMOTE_ONLY, LOCAL_ONLY, UNCERTAIN, LOCAL_NEWER, REMOTE_NEWER, DIRECTION,
        CONTENT_DIFFERENT, CONTENT_UNCHECKED, BASELINE_LOCAL, BASELINE_REMOTE, BASELINE_BOTH, BASELINE_MISSING }

    data class Connection(val id: Int, val name: String, val host: String, val port: Int,
        val user: String = "", val jumpId: Int? = null)
    data class Node(
        val id: String?,
        val remotePath: String?,
        val directory: Boolean,
        val size: Long?,
        val modifiedAtSeconds: Long?
    )
    data class Action(
        val relative: String,
        val type: ActionType,
        val reason: Reason,
        val local: Node?,
        val remote: Node?
    )
    data class Plan(val connection: Connection, val localCount: Int, val remoteCount: Int,
        val actions: List<Action>, val remoteRoot: String = "/",
        val localEntries: Map<String, Node> = emptyMap(), val remoteEntries: Map<String, Node> = emptyMap(),
        val mode: Mode = Mode.BIDIRECTIONAL, val content: NativeSftpContent.Report? = null,
        val identity: String? = null)

    suspend fun connections(session: RuntimeSession, resources: NativeTransferResources = NativeTransferResources()): List<Connection> = withContext(Dispatchers.IO) {
        val request = session.request("/api/connections")
        resources.track(request)
        try {
            check(request.responseCode == 200) { "Could not load saved connections" }
            val body = request.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val output = StringBuilder()
                val buffer = CharArray(2048)
                while (true) {
                    val count = reader.read(buffer)
                    if (count < 0) break
                    check(output.length + count <= 2 * 1024 * 1024)
                    output.append(buffer, 0, count)
                }
                output.toString()
            }
            val rows = JSONArray(body)
            require(rows.length() <= 1000)
            (0 until rows.length()).mapNotNull { index ->
                val row = rows.getJSONObject(index)
                val id = row.optInt("id", 0)
                val name = row.optString("name").take(256)
                val host = row.optString("ssh_host")
                val port = row.optInt("ssh_port", 22)
                val user = row.optString("ssh_user")
                val jumpId = row.optInt("jump_connection_id", 0).takeIf { it > 0 }
                if (id <= 0 || name.isBlank() || host.isBlank() || host.length > 255 ||
                    user.length > 256 || port !in 1..65535) null
                else Connection(id, name, host, port, user, jumpId)
            }.also { require(it.map(Connection::id).distinct().size == it.size) }
        } finally {
            resources.disconnect(request)
        }
    }

    suspend fun compare(
        session: RuntimeSession,
        folders: NativeFolders,
        localRoot: Uri,
        localDirectory: String,
        connection: Connection,
        remotePath: String,
        mode: Mode,
        resources: NativeTransferResources = NativeTransferResources(),
        verifyContents: Boolean = false,
        closeResources: Boolean = true
    ): Plan = withContext(Dispatchers.IO) {
        require(connection.id > 0)
        require(remotePath.length <= MAX_REMOTE_PATH && !remotePath.contains('\u0000') &&
            !remotePath.contains('\\') && remotePath.split('/').none { it == ".." })
        folders.requireRead(localRoot)
        try {
            val current = session.refresh()
            val identity = NativeSftpSchedules.identity(connection, connections(current, resources))
            folders.requireRead(localRoot)
            val remoteRoot = resolveRemoteRoot(current, connection.id, remotePath.trim().ifBlank { "." }, resources)
            val local = scanLocal(folders, localRoot, localDirectory)
            val remote = scanRemote(current, connection.id, remoteRoot, resources)
            require((local.keys + remote.keys).size <= MAX_ENTRIES)
            val content = if (verifyContents)
                NativeSftpContent.compare(current, folders, localRoot, connection.id, local, remote, resources) else null
            if (content != null) {
                check(scanLocal(folders, localRoot, localDirectory) == local &&
                    scanRemote(current, connection.id, remoteRoot, resources) == remote) {
                    "Folder changed during content comparison"
                }
            }
            folders.requireRead(localRoot)
            coroutineContext.ensureActive()
            check(NativeSftpSchedules.identity(connection, connections(current, resources)) == identity) {
                "Connection changed during comparison"
            }
            Plan(connection, local.size, remote.size, plan(local, remote, mode, content?.files.orEmpty()),
                remoteRoot, local.toMap(), remote.toMap(), mode, content, identity)
        } catch (error: Exception) {
            NativeSftpContent.rethrow(error)
        } finally {
            if (closeResources) resources.close()
        }
    }

    internal fun plan(local: Map<String, Node>, remote: Map<String, Node>, mode: Mode,
        content: Map<String, NativeSftpContent.Match> = emptyMap()): List<Action> {
        require(local.size <= MAX_ENTRIES && remote.size <= MAX_ENTRIES)
        val relatives = (local.keys + remote.keys).distinct().sortedWith(
            compareBy<String> { it.count { char -> char == '/' } }.thenBy { it }
        )
        require(relatives.size <= MAX_ENTRIES)
        val blocked = mutableSetOf<String>()
        return relatives.mapNotNull { relative ->
            if (blocked.any { relative.startsWith("$it/") }) return@mapNotNull null
            val left = local[relative]
            val right = remote[relative]
            if (left?.directory == true && right?.directory == true) return@mapNotNull null
            if (left != null && right != null && left.directory != right.directory) {
                blocked.add(relative)
                return@mapNotNull Action(relative, ActionType.CONFLICT, Reason.TYPE_COLLISION, left, right)
            }
            val match = content[relative]
            if (left != null && right != null && (match == NativeSftpContent.Match.SAME ||
                    (match == null && same(left, right)))) return@mapNotNull null
            val type = when {
                left == null -> if (mode == Mode.UPLOAD) null else ActionType.DOWNLOAD
                right == null -> if (mode == Mode.DOWNLOAD) null else ActionType.UPLOAD
                mode == Mode.UPLOAD -> ActionType.UPLOAD
                mode == Mode.DOWNLOAD -> ActionType.DOWNLOAD
                match == NativeSftpContent.Match.UNCHECKED -> ActionType.CONFLICT
                left.modifiedAtSeconds != null && right.modifiedAtSeconds != null &&
                    left.modifiedAtSeconds > right.modifiedAtSeconds &&
                    left.modifiedAtSeconds - right.modifiedAtSeconds > MTIME_TOLERANCE_SECONDS -> ActionType.UPLOAD
                left.modifiedAtSeconds != null && right.modifiedAtSeconds != null &&
                    right.modifiedAtSeconds > left.modifiedAtSeconds &&
                    right.modifiedAtSeconds - left.modifiedAtSeconds > MTIME_TOLERANCE_SECONDS -> ActionType.DOWNLOAD
                else -> ActionType.CONFLICT
            } ?: return@mapNotNull null
            val reason = when {
                left == null -> Reason.REMOTE_ONLY
                right == null -> Reason.LOCAL_ONLY
                match == NativeSftpContent.Match.UNCHECKED -> Reason.CONTENT_UNCHECKED
                match == NativeSftpContent.Match.DIFFERENT -> Reason.CONTENT_DIFFERENT
                type == ActionType.CONFLICT -> Reason.UNCERTAIN
                mode != Mode.BIDIRECTIONAL -> Reason.DIRECTION
                type == ActionType.UPLOAD -> Reason.LOCAL_NEWER
                else -> Reason.REMOTE_NEWER
            }
            Action(relative, type, reason, left, right)
        }
    }

    private fun same(left: Node, right: Node): Boolean {
        if (left.directory || right.directory) return left.directory && right.directory
        if (left.size == null || left.size != right.size) return false
        val localTime = left.modifiedAtSeconds ?: return false
        val remoteTime = right.modifiedAtSeconds ?: return false
        return kotlin.math.abs(localTime - remoteTime) <= MTIME_TOLERANCE_SECONDS
    }

    internal suspend fun scanLocal(folders: NativeFolders, root: Uri, start: String,
        includeExcluded: Boolean = false): Map<String, Node> {
        val output = linkedMapOf<String, Node>()
        val pending = ArrayDeque<Pair<String, List<String>>>()
        pending.add(start to emptyList())
        while (pending.isNotEmpty()) {
            coroutineContext.ensureActive()
            folders.requireRead(root)
            val (directoryId, parent) = pending.removeLast()
            require(parent.size <= MAX_DEPTH)
            val listing = folders.children(root, directoryId, NativeFolders.MAX_ENTRIES)
            check(!listing.more) { "A folder contains too many items to compare safely" }
            for (entry in listing.entries) {
                coroutineContext.ensureActive()
                folders.requireRead(root)
                require(entry.nameExact) { "A local filename cannot be represented safely" }
                WorkspaceFileImports.requireName(entry.name)
                val relativeParts = parent + entry.name
                val relative = relativeParts.joinToString("/")
                if (!includeExcluded && excluded(relative)) continue
                require(relativeParts.size <= MAX_DEPTH)
                check(relative !in output) { "Duplicate local names cannot be compared safely" }
                if (entry.directory) {
                    output[relative] = Node(entry.id, null, true, null, null)
                    pending.add(entry.id to relativeParts)
                } else {
                    val size = entry.size
                    require(size == null || size <= MAX_FILE_BYTES) { "A file exceeds the 1 GB comparison limit" }
                    output[relative] = Node(entry.id, null, false, size, entry.modifiedAtMillis?.takeIf { it > 0 }?.div(1000))
                }
                check(output.size <= MAX_ENTRIES) { "The selected folder exceeds the 1,000 item comparison limit" }
            }
        }
        return output
    }

    internal suspend fun scanRemote(
        session: RuntimeSession,
        connectionId: Int,
        root: String,
        resources: NativeTransferResources,
        includeExcluded: Boolean = false
    ): Map<String, Node> {
        val output = linkedMapOf<String, Node>()
        val pending = ArrayDeque<Pair<String, List<String>>>()
        pending.add(root to emptyList())
        while (pending.isNotEmpty()) {
            coroutineContext.ensureActive()
            val (directoryPath, parent) = pending.removeLast()
            require(parent.size <= MAX_DEPTH)
            for ((name, node) in remoteDirectory(session, connectionId, directoryPath, resources)) {
                val relativeParts = parent + name
                val relative = relativeParts.joinToString("/")
                if (!includeExcluded && excluded(relative)) continue
                require(relativeParts.size <= MAX_DEPTH)
                require(relative !in output) { "Duplicate remote names cannot be compared safely" }
                output[relative] = node
                if (node.directory) pending.add(checkNotNull(node.remotePath) to relativeParts)
                check(output.size <= MAX_ENTRIES) { "The remote folder exceeds the 1,000 item comparison limit" }
            }
        }
        return output
    }

    /** Re-read the same parent after staging, using exactly the comparison rules. */
    internal suspend fun requireRemoteUnchanged(session: RuntimeSession, connectionId: Int, expected: Node,
        resources: NativeTransferResources) {
        val path = checkNotNull(expected.remotePath)
        requireSafeRemotePath(path)
        val parent = path.substringBeforeLast('/').ifEmpty { "/" }
        val name = path.substringAfterLast('/')
        val actual = remoteDirectory(session, connectionId, parent, resources).singleOrNull { it.first == name }?.second
        check(actual == expected) { "Remote source changed" }
    }

    internal suspend fun requireRemoteAbsent(session: RuntimeSession, connectionId: Int, path: String,
        resources: NativeTransferResources) {
        requireSafeRemotePath(path)
        val parent = path.substringBeforeLast('/').ifEmpty { "/" }
        val name = path.substringAfterLast('/')
        check(remoteDirectory(session, connectionId, parent, resources).none { it.first.equals(name, ignoreCase = true) }) {
            "Remote destination already exists"
        }
    }

    internal suspend fun remoteFile(session: RuntimeSession, connectionId: Int, path: String,
        resources: NativeTransferResources): Node {
        requireSafeRemotePath(path)
        val parent = path.substringBeforeLast('/').ifEmpty { "/" }
        val entry = remoteDirectory(session, connectionId, parent, resources)
            .single { it.first == path.substringAfterLast('/') }.second
        check(!entry.directory && entry.size != null && entry.modifiedAtSeconds != null)
        return entry
    }

    internal suspend fun requireRemoteContentsUnchanged(session: RuntimeSession, connectionId: Int, directory: Node,
        expected: Map<String, Node>, resources: NativeTransferResources) {
        require(directory.directory)
        requireRemoteUnchanged(session, connectionId, directory, resources)
        check(scanRemote(session, connectionId, checkNotNull(directory.remotePath), resources) == expected) {
            "Remote directory changed"
        }
    }

    private suspend fun remoteDirectory(session: RuntimeSession, connectionId: Int, path: String,
        resources: NativeTransferResources): List<Pair<String, Node>> {
        val first = getJson(session, sftpListPath(connectionId, path, 1), resources)
        val pages = first.optInt("total_pages", 1)
        require(pages in 1..(MAX_ENTRIES / PAGE_SIZE)) { "A remote folder contains too many items to compare safely" }
        val output = mutableListOf<Pair<String, Node>>()
        val names = mutableSetOf<String>()
        for (page in 1..pages) {
            coroutineContext.ensureActive()
            val listing = if (page == 1) first else getJson(session, sftpListPath(connectionId, path, page), resources)
            val entries = listing.getJSONArray("entries")
            require(listing.getString("path") == path && listing.getInt("page") == page &&
                listing.getInt("total_pages") == pages) { "Remote listing changed during comparison" }
            require(entries.length() <= PAGE_SIZE)
            for (index in 0 until entries.length()) {
                coroutineContext.ensureActive()
                val row = entries.getJSONObject(index)
                require(!row.optBoolean("is_symlink")) { "Symbolic links cannot be compared safely" }
                val name = row.getString("name")
                WorkspaceFileImports.requireName(name)
                require(names.add(name)) { "Duplicate remote names cannot be compared safely" }
                val type = row.getString("type")
                require(type == "dir" || type == "file")
                val directory = type == "dir"
                val size = if (directory) null else row.getLong("size").also {
                    require(it in 0..MAX_FILE_BYTES) { "A remote file exceeds the 1 GB comparison limit" }
                }
                output.add(name to Node(null, joinRemote(path, name), directory, size,
                    if (directory) null else row.optLong("mtime", 0L).takeIf { it > 0 }))
            }
        }
        return output
    }

    private suspend fun resolveRemoteRoot(
        session: RuntimeSession,
        connectionId: Int,
        path: String,
        resources: NativeTransferResources
    ): String {
        val request = session.request(Uri.Builder().path("/api/connections/$connectionId/sftp/resolve-directory")
            .appendQueryParameter("path", path).build().toString())
        resources.track(request)
        try {
            check(request.responseCode == 200) { "Could not resolve the remote folder" }
            return NativeWorkspaceFiles.json(request).getString("path")
                .also(::requireSafeRemotePath)
        } finally { resources.disconnect(request) }
    }

    private suspend fun getJson(session: RuntimeSession, path: String, resources: NativeTransferResources): JSONObject {
        coroutineContext.ensureActive()
        val request = session.request(path)
        resources.track(request)
        try {
            check(request.responseCode == 200) { "SFTP listing failed" }
            return NativeWorkspaceFiles.json(request, 1024 * 1024)
        } finally { resources.disconnect(request) }
    }

    private fun sftpListPath(connectionId: Int, path: String, page: Int) =
        Uri.Builder().path("/api/connections/$connectionId/sftp")
            .appendQueryParameter("path", path)
            .appendQueryParameter("page_size", PAGE_SIZE.toString())
            .appendQueryParameter("page", page.toString())
            .appendQueryParameter("refresh", if (page == 1) "1" else "0")
            .build().toString()

    internal fun joinRemote(parent: String, name: String): String {
        requireSafeRemotePath(parent)
        return (if (parent == "/") "" else parent.trimEnd('/')) + "/$name"
    }

    internal fun requireSafeRemotePath(path: String) {
        require(path.startsWith('/') && path.length <= MAX_REMOTE_PATH && !path.contains('\u0000') &&
            !path.contains('\\') && path.split('/').none { it == ".." || it == "." })
    }

    private fun excluded(relative: String): Boolean = relative.split('/').any { segment ->
        segment in DEFAULT_EXCLUDES || NativeSftpConflictCopies.isCopyDirectory(segment) ||
            NativeFolderReplacement.isBackup(segment) ||
            segment.endsWith(".tmp") || segment.endsWith(".swp") || segment.endsWith("~")
    }

    const val MAX_ENTRIES = 1000
    const val MAX_DEPTH = 32
    const val MAX_FILE_BYTES = 1024L * 1024 * 1024
    private const val PAGE_SIZE = 200
    private const val MAX_REMOTE_PATH = 4096
    private const val MTIME_TOLERANCE_SECONDS = 2L
    private val DEFAULT_EXCLUDES = setOf(".git", "node_modules", ".DS_Store", "Thumbs.db")
}
