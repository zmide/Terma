package com.zmide.terma

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Log
import kotlinx.coroutines.*
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import android.widget.Toast
import kotlin.coroutines.coroutineContext

/** A save continues when the activity is covered or recreated. Only SAF destinations are accepted. */
object NativeDownloads {
    data class Source(val url: String? = null, val session: RuntimeSession? = null, val file: File? = null,
        val mime: String = "*/*", val assets: List<String> = emptyList()) {
        fun discard() {
            if (file?.exists() == true && !file.delete()) Log.w("TermaDownloads", "Could not remove staged export")
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val sequence = AtomicInteger(100)
    private class Transfer {
        lateinit var job: Job
        val resources = NativeTransferResources()

        fun cancel() {
            job.cancel()
            resources.cancel()
        }
    }
    private val transfers = ConcurrentHashMap<Int, Transfer>()
    internal const val CANCEL = "com.zmide.terma.CANCEL_DOWNLOAD"
    internal const val TRANSFER_ID = "transfer_id"
    private val lock = Any()

    @OptIn(ExperimentalCoroutinesApi::class)
    fun save(context: Context, target: Uri, source: Source): Job {
        require(target.scheme == "content" && target.query == null && target.fragment == null)
        val app = context.applicationContext
        require(listOf(source.url != null, source.file != null, source.assets.isNotEmpty()).count { it } == 1)
        source.url?.let {
            require(source.session?.owns(Uri.parse(it)) == true && Uri.parse(it).fragment == null)
        }
        source.file?.let {
            require(it.canonicalFile == File(app.cacheDir.canonicalFile, it.name) &&
                it.parentFile == app.cacheDir && it.name.startsWith("terma-export-") &&
                it.name.endsWith(".tmp") && it.isFile)
        }
        val id = sequence.incrementAndGet()
        val transfer = Transfer()
        val notifications = NativeDownloadNotifications(app, id, target, source.mime)
        synchronized(lock) {
        notifications.show(R.string.download_running, running = true)
        // ATOMIC guarantees cleanup even if Exit cancels before the IO worker starts.
        transfer.job = scope.launch(start = CoroutineStart.ATOMIC) {
            var connection: HttpURLConnection? = null
            var complete = false
            try {
                coroutineContext.ensureActive()
                val input = if (source.file != null) source.file.inputStream() else if (source.assets.isEmpty()) {
                    val session = checkNotNull(source.session)
                    connection = (URL(checkNotNull(source.url)).openConnection() as HttpURLConnection).apply {
                        instanceFollowRedirects = false
                        connectTimeout = 15000
                        readTimeout = 60000
                        setRequestProperty("Cookie", session.cookie.substringBefore(';'))
                        setRequestProperty("Origin", session.origin)
                    }
                    transfer.resources.track(connection!!)
                    coroutineContext.ensureActive()
                    check(connection!!.responseCode == 200) { "Download request failed" }
                    connection!!.inputStream
                } else null
                val expected = source.file?.length() ?: connection?.contentLengthLong ?: -1L
                check(expected in -1..WorkspaceFileImports.MAX_TOTAL_BYTES) { "Download is too large" }
                var received = 0L
                transfer.resources.use(input) { stream ->
                    coroutineContext.ensureActive()
                    val destination = checkNotNull(app.contentResolver.openOutputStream(target, "wt")) { "Document is not writable" }
                    transfer.resources.use(destination) { output ->
                        if (stream != null) received = copy(stream, output, expected)
                        else for (asset in source.assets) transfer.resources.use(app.assets.open(asset)) {
                            received += copy(it, output, -1, received)
                        }
                        check(expected < 0 || received == expected) { "Incomplete download" }
                    }
                }
                coroutineContext.ensureActive()
                complete = true
                notifications.show(R.string.download_complete, complete = true)
                withContext(Dispatchers.Main) { Toast.makeText(app, R.string.download_complete, Toast.LENGTH_SHORT).show() }
            } catch (error: Exception) {
                val cancelled = error is CancellationException || !coroutineContext.isActive
                if (!cancelled) Log.w("TermaDownloads", "Saving a selected document failed", error)
                if (!complete) {
                    val removed = try { DocumentsContract.deleteDocument(app.contentResolver, target) }
                    catch (cleanup: Exception) {
                        Log.w("TermaDownloads", "Could not remove incomplete document", cleanup)
                        false
                    }
                    notifications.show(if (!removed) R.string.download_incomplete
                        else if (cancelled) R.string.download_stopped else R.string.download_failed)
                }
                if (error is CancellationException) throw error
            } finally {
                transfer.resources.close()
                source.discard()
                synchronized(lock) { transfers.remove(id, transfer) }
            }
        }
        transfers[id] = transfer
        }
        return transfer.job
    }

    private suspend fun copy(input: InputStream, output: OutputStream,
        expected: Long, previous: Long = 0): Long {
        val buffer = ByteArray(65536)
        var received = 0L
        while (true) {
            coroutineContext.ensureActive()
            val length = input.read(buffer)
            if (length < 0) break
            received += length
            check(previous + received <= WorkspaceFileImports.MAX_TOTAL_BYTES &&
                (expected < 0 || received <= expected)) { "Download size changed" }
            output.write(buffer, 0, length)
        }
        return received
    }

    internal fun cancel(id: Int) { synchronized(lock) { transfers[id] }?.cancel() }

    internal suspend fun cancelAndWait() {
        val running = synchronized(lock) { transfers.values.toList() }
        running.forEach { it.cancel() }
        running.forEach { it.job.join() }
    }
}
