package com.zmide.terma

import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import org.json.JSONObject
import kotlin.coroutines.coroutineContext

/** Owns only the download task created by this instance, never a caller-supplied job ID. */
internal class NativeSftpDownloadJob(private val session: RuntimeSession, private val connectionId: Int,
    private val node: NativeSftpSync.Node, private val resources: NativeTransferResources) {
    private val task = NativeSftpTask(session, resources)
    val fetchPath get() = "/api/sftp/jobs/${checkNotNull(task.id)}/fetch"

    suspend fun stage(onProgress: (Long) -> Unit) {
        require(connectionId > 0 && !node.directory && node.size != null &&
            node.size in 0..NativeSftpSync.MAX_FILE_BYTES && node.remotePath != null)
        task.create("/api/connections/$connectionId/sftp/download",
            JSONObject().put("path", node.remotePath), 202)
        val deadline = android.os.SystemClock.elapsedRealtime() + 10 * 60 * 1000L
        while (true) {
            coroutineContext.ensureActive()
            check(android.os.SystemClock.elapsedRealtime() < deadline) { "SFTP download timed out" }
            val current = task.status()
            check(current.getInt("connection_id") == connectionId && current.getString("type") == "download" &&
                current.getString("remote_path") == node.remotePath) { "Unexpected SFTP job" }
            val transferred = current.optLong("transferred")
            check(transferred in 0..node.size) { "Remote source changed" }
            onProgress(transferred)
            when (current.getString("status")) {
                "done" -> {
                    check(current.getLong("size") == node.size && !current.optBoolean("source_changed")) {
                        "Remote source changed"
                    }
                    return
                }
                "pending", "queued", "running" -> delay(250)
                else -> error("SFTP download did not complete")
            }
        }
    }

    fun cleanup() = task.cleanup()
}
