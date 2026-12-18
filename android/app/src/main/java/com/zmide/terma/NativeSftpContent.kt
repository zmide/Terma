package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.ensureActive
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import kotlin.coroutines.coroutineContext

/** Optional bounded, read-only comparison using existing owned SFTP staging tasks. */
internal object NativeSftpContent {
    const val MAX_FILE_BYTES = 16L * 1024 * 1024
    const val MAX_TOTAL_BYTES = 128L * 1024 * 1024
    enum class Match { SAME, DIFFERENT, UNCHECKED }
    data class Hashes(val local: String, val remote: String)
    data class Report(val files: Map<String, Match>, val hashes: Map<String, Hashes> = emptyMap()) {
        val checked get() = files.values.count { it != Match.UNCHECKED }
        val unchecked get() = files.values.count { it == Match.UNCHECKED }
    }
    class CleanupFailure : IOException("Could not remove a content comparison task")

    /** HTTP close may surface as IOException; keep both cancellation and cleanup evidence. */
    internal suspend fun rethrow(error: Exception): Nothing {
        try { coroutineContext.ensureActive() }
        catch (cancelled: kotlinx.coroutines.CancellationException) {
            if (cancelled !== error) {
                if (error is CleanupFailure) cancelled.addSuppressed(error)
                error.suppressed.filterIsInstance<CleanupFailure>().forEach(cancelled::addSuppressed)
            }
            throw cancelled
        }
        throw error
    }

    internal fun selection(local: Map<String, NativeSftpSync.Node>, remote: Map<String, NativeSftpSync.Node>): Map<String, Boolean> {
        require((local.keys + remote.keys).size <= NativeSftpSync.MAX_ENTRIES)
        val result = linkedMapOf<String, Boolean>()
        var budget = 0L
        for (name in (local.keys intersect remote.keys).sorted()) {
            val left = checkNotNull(local[name])
            val right = checkNotNull(remote[name])
            if (left.directory || right.directory) continue
            val size = left.size
            val otherSize = right.size
            if (size == null || otherSize == null || size !in 0..MAX_FILE_BYTES || otherSize !in 0..MAX_FILE_BYTES ||
                left.modifiedAtSeconds == null || right.modifiedAtSeconds == null ||
                budget + size + otherSize > MAX_TOTAL_BYTES) {
                result[name] = false
                continue
            }
            budget += size + otherSize
            result[name] = true
        }
        return result
    }

    suspend fun compare(session: RuntimeSession, folders: NativeFolders, root: Uri, connectionId: Int,
        local: Map<String, NativeSftpSync.Node>, remote: Map<String, NativeSftpSync.Node>,
        resources: NativeTransferResources): Report {
        val result = linkedMapOf<String, Match>()
        val hashes = linkedMapOf<String, Hashes>()
        for ((name, checkContents) in selection(local, remote)) {
            coroutineContext.ensureActive()
            folders.requireRead(root)
            if (!checkContents) { result[name] = Match.UNCHECKED; continue }
            val left = checkNotNull(local[name])
            val right = checkNotNull(remote[name])
            val localHash = localDigest(folders, root, name.substringAfterLast('/'), left, resources)
            val remoteHash = remoteDigest(session, folders, root, connectionId, right, resources)
            requireLocal(folders, root, name.substringAfterLast('/'), left)
            result[name] = if (MessageDigest.isEqual(localHash, remoteHash)) Match.SAME else Match.DIFFERENT
            hashes[name] = Hashes(localHash.toHex(), remoteHash.toHex())
        }
        return Report(result.toMap(), hashes.toMap())
    }

    internal fun ByteArray.toHex() = joinToString("") { "%02x".format(it.toInt() and 255) }

    private fun requireLocal(folders: NativeFolders, root: Uri, name: String, node: NativeSftpSync.Node) {
        folders.requireRead(root)
        val actual = folders.entry(root, checkNotNull(node.id))
        check(actual.id == node.id && actual.nameExact && actual.name == name && !actual.directory &&
            actual.size == node.size && actual.modifiedAtMillis?.takeIf { it > 0 }?.div(1000) == node.modifiedAtSeconds) {
            "Local source changed during content comparison"
        }
    }

    internal suspend fun localDigest(folders: NativeFolders, root: Uri, name: String, node: NativeSftpSync.Node,
        resources: NativeTransferResources): ByteArray {
        requireLocal(folders, root, name, node)
        val hash = NativeDocumentQuery.useInput(resources, { signal ->
            folders.openFile(root, checkNotNull(node.id), signal)
        }) { _, input -> digest(input, checkNotNull(node.size)) { folders.requireRead(root) } }
        requireLocal(folders, root, name, node)
        return hash
    }

    internal suspend fun remoteDigest(session: RuntimeSession, folders: NativeFolders, root: Uri,
        connectionId: Int, node: NativeSftpSync.Node, resources: NativeTransferResources): ByteArray {
        NativeSftpSync.requireRemoteUnchanged(session, connectionId, node, resources)
        val task = NativeSftpDownloadJob(session, connectionId, node, resources)
        var failure: Throwable? = null
        try {
            task.stage { folders.requireRead(root) }
            val request = session.request(task.fetchPath)
            resources.track(request)
            val hash = try {
                check(request.responseCode == 200 && request.contentLengthLong == node.size) {
                    "Content comparison received an unexpected file"
                }
                resources.use(request.inputStream) { digest(it, checkNotNull(node.size)) { folders.requireRead(root) } }
            } finally { resources.disconnect(request) }
            NativeSftpSync.requireRemoteUnchanged(session, connectionId, node, resources)
            return hash
        } catch (error: Throwable) {
            failure = error
            throw error
        } finally {
            if (!task.cleanup()) {
                val error = CleanupFailure()
                if (failure == null) throw error else failure.addSuppressed(error)
            }
        }
    }

    internal suspend fun digest(input: InputStream, size: Long, requireRead: () -> Unit): ByteArray {
        require(size in 0..MAX_FILE_BYTES)
        val hash = MessageDigest.getInstance("SHA-256")
        var count = 0L
        val buffer = ByteArray(65536)
        while (true) {
            coroutineContext.ensureActive()
            requireRead()
            val length = input.read(buffer)
            if (length < 0) break
            check(length > 0) { "Content stream did not advance" }
            count += length
            check(count <= size) { "Content source grew" }
            hash.update(buffer, 0, length)
        }
        coroutineContext.ensureActive()
        requireRead()
        check(count == size) { "Content source is incomplete" }
        return hash.digest()
    }
}
