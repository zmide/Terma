package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import kotlin.coroutines.coroutineContext

/** Tree-scoped reads into new remote branches; shared directories may be traversed, never replaced. */
internal class NativeSftpFolderUpload(
    private val session: RuntimeSession, private val folders: NativeFolders, private val root: Uri,
    private val directory: String, private val plan: NativeSftpSync.Plan,
    private val resources: NativeTransferResources, private val state: MutableStateFlow<NativeSftpCopies.State>,
    private val beforeWrite: suspend () -> Unit = {}
) {
    suspend fun run(selected: List<NativeSftpSync.Action>, destinationRoot: String = plan.remoteRoot,
        expectedHashes: Map<String, String>? = null) {
        for (action in selected) {
            coroutineContext.ensureActive()
            folders.requireRead(root)
            beforeWrite()
            val parts = action.relative.split('/')
            val remote = parts.fold(destinationRoot, NativeSftpSync::joinRemote)
            NativeSftpSync.requireSafeRemotePath(remote)
            if (destinationRoot == plan.remoteRoot) for (index in parts.dropLast(1).indices) {
                val relative = parts.take(index + 1).joinToString("/")
                plan.remoteEntries[relative]?.let { parent ->
                    check(parent.directory) { "Parent directory changed" }
                    NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id, parent, resources)
                }
            }
            NativeSftpSync.requireRemoteAbsent(session, plan.connection.id, remote, resources)
            state.value = state.value.copy(phase = NativeSftpCopies.Phase.UPLOADING, name = action.relative)
            if (checkNotNull(action.local).directory) {
                requireLocal(action.local, parts.last())
                // The acknowledgement can be lost, so report possible partial directories from this point.
                state.value = state.value.copy(incomplete = true)
                createDirectory(remote)
            } else upload(action.local, remote, parts.last(), expectedHashes?.getValue(action.relative))
            state.value = state.value.copy(copied = state.value.copied + 1)
        }
        val roots = NativeSftpCopies.branchRoots(selected)
        val fresh = NativeSftpSync.scanLocal(folders, root, directory).filterKeys { path ->
            roots.any { path == it || path.startsWith("$it/") }
        }
        check(fresh == selected.associate { it.relative to checkNotNull(it.local) }) { "Local source changed" }
        coroutineContext.ensureActive()
        beforeWrite()
        folders.requireRead(root)
        state.value = state.value.copy(phase = NativeSftpCopies.Phase.COMPLETE, incomplete = false)
    }

    private fun requireLocal(node: NativeSftpSync.Node, name: String, actual: NativeFolders.Entry? = null) {
        folders.requireRead(root)
        val entry = actual ?: folders.entry(root, checkNotNull(node.id))
        check(entry.nameExact && entry.name == name && entry.directory == node.directory &&
            (node.directory || (entry.size == node.size && entry.modifiedAtMillis?.takeIf { it > 0 }?.div(1000) == node.modifiedAtSeconds))) {
            "Local source changed"
        }
    }

    internal suspend fun createDirectory(path: String) {
        NativeSftpSync.requireSafeRemotePath(path)
        beforeWrite()
        val request = session.request("/api/connections/${plan.connection.id}/sftp/mkdir")
        resources.track(request)
        try {
            request.requestMethod = "POST"; request.doOutput = true
            request.setRequestProperty("Content-Type", "application/json")
            request.outputStream.use { it.write(JSONObject().put("path", path).put("exclusive", true).toString().toByteArray(Charsets.UTF_8)) }
            check(request.responseCode == 200 && NativeWorkspaceFiles.json(request).optBoolean("ok"))
        } finally { resources.disconnect(request) }
    }

    internal suspend fun upload(node: NativeSftpSync.Node, remote: String, name: String, expectedHash: String? = null) {
        require(expectedHash == null || expectedHash.matches(Regex("[a-f0-9]{64}")))
        requireLocal(node, name)
        val task = NativeSftpTask(session, resources)
        try {
            NativeDocumentQuery.useInput(resources, { signal ->
                folders.openFile(root, checkNotNull(node.id), signal)
            }) { entry, input ->
                requireLocal(node, name, entry)
                beforeWrite()
                val created = task.create("/api/connections/${plan.connection.id}/sftp/upload-job", JSONObject()
                    .put("path", remote.substringBeforeLast('/').ifEmpty { "/" }).put("filename", remote.substringAfterLast('/'))
                    .put("size", checkNotNull(node.size)).put("conflict", "error").put("exclusive", true)
                    .put("private", expectedHash != null), 201)
                check(created.getString("remote_path") == remote && created.getInt("connection_id") == plan.connection.id &&
                    created.getString("type") == "upload") { "Unexpected upload task" }
                checkTask(task.status(), remote, node.size)
                state.value = state.value.copy(incomplete = true)
                send(task, input, node, remote, name, expectedHash)
            }
        } finally {
            if (!task.cleanup()) state.value = state.value.copy(stagingRetained = true)
        }
    }

    private suspend fun send(task: NativeSftpTask, input: java.io.InputStream, node: NativeSftpSync.Node,
        remote: String, name: String, expectedHash: String?) {
        coroutineContext.ensureActive()
        requireLocal(node, name)
        val request = session.request("/api/sftp/jobs/${checkNotNull(task.id)}/content")
        resources.track(request)
        try {
            request.requestMethod = "PUT"; request.doOutput = true
            request.setRequestProperty("Content-Type", "application/octet-stream")
            request.setChunkedStreamingMode(65536)
            val digest = expectedHash?.let { java.security.MessageDigest.getInstance("SHA-256") }
            var sent = 0L
            request.outputStream.use { output ->
                try {
                    val buffer = ByteArray(65536)
                    while (true) {
                        coroutineContext.ensureActive()
                        folders.requireRead(root)
                        val count = input.read(buffer)
                        if (count < 0) break
                        check(count > 0) { "Source stream did not advance" }
                        sent += count
                        check(sent <= checkNotNull(node.size) && state.value.bytes + count <= WorkspaceFileImports.MAX_TOTAL_BYTES)
                        output.write(buffer, 0, count)
                        digest?.update(buffer, 0, count)
                        state.value = state.value.copy(bytes = state.value.bytes + count)
                    }
                    check(sent == node.size) { "Local source changed" }
                    if (digest != null) check(with(NativeSftpContent) { digest.digest().toHex() } == expectedHash) {
                        "Local source contents changed"
                    }
                    coroutineContext.ensureActive()
                    requireLocal(node, name)
                    beforeWrite()
                } catch (error: Throwable) { request.disconnect(); throw error }
            }
            check(request.responseCode == 202)
            NativeWorkspaceFiles.json(request)
        } finally { resources.disconnect(request) }
        val deadline = android.os.SystemClock.elapsedRealtime() + 10 * 60 * 1000L
        while (true) {
            coroutineContext.ensureActive()
            folders.requireRead(root)
            check(android.os.SystemClock.elapsedRealtime() < deadline) { "SFTP upload timed out" }
            val current = task.status()
            checkTask(current, remote, checkNotNull(node.size))
            when (current.getString("status")) {
                "done" -> { check(current.getLong("transferred") == node.size); return }
                "pending", "queued", "running" -> delay(250)
                else -> error("SFTP upload did not complete")
            }
        }
    }

    private fun checkTask(current: JSONObject, remote: String, size: Long) {
        check(current.getInt("connection_id") == plan.connection.id && current.getString("type") == "upload" &&
            current.getString("remote_path") == remote && current.getLong("size") == size) { "Unexpected upload task" }
    }
}
