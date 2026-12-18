package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** Shared real SAF and adversarial loopback peer; contains no JUnit test methods. */
internal abstract class NativeSftpTransferTestSupport {
    protected val context = InstrumentationRegistry.getInstrumentation().targetContext
    protected val folders = NativeFolders(context)
    protected val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester")
    protected val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }
    protected val bytes = "SAF upload 中文\n".toByteArray(Charsets.UTF_8)

    protected suspend fun withFolder(block: suspend (NativeFolders.Root, String, Uri) -> Unit) {
        val root = folders.roots().single { it.name == fixture }
        val parent = create(folders.destination(root.uri, DocumentsContract.getTreeDocumentId(root.uri)),
            "uploads-" + UUID.randomUUID(), directory = true)
        try {
            folders.children(root.uri, DocumentsContract.getTreeDocumentId(root.uri))
            block(root, DocumentsContract.getDocumentId(parent), parent)
        } finally {
            NativeSftpCopies.cancelAndWait()
            val recovery = NativeSftpRecovery(context)
            recovery.list().filter { it.root == root.uri &&
                it.directory == DocumentsContract.getDocumentId(parent) && it.connection.id == connection.id }
                .forEach(recovery::complete)
            assertTrue(DocumentsContract.deleteDocument(context.contentResolver, parent))
        }
    }

    protected fun create(parent: Uri, name: String, content: ByteArray = bytes, directory: Boolean = false): Uri {
        val uri = checkNotNull(DocumentsContract.createDocument(context.contentResolver, parent,
            if (directory) DocumentsContract.Document.MIME_TYPE_DIR else "application/octet-stream", name))
        if (!directory) context.contentResolver.openOutputStream(uri)!!.use { it.write(content) }
        return uri
    }

    protected suspend fun withTemporaryScheduleStore(block: suspend (NativeSftpSchedules) -> Unit) {
        val directory = File(context.noBackupFilesDir, "schedule-upload-test-" + UUID.randomUUID())
        assertTrue(directory.mkdir())
        val file = File(directory, "schedules.json")
        try { block(NativeSftpSchedules(file)) }
        finally {
            listOf("", ".bak", ".new").forEach { File(file.path + it).delete() }
            assertTrue(directory.delete())
        }
    }

    protected suspend fun plan(root: Uri, id: String): NativeSftpSync.Plan {
        val local = NativeSftpSync.scanLocal(folders, root, id)
        return NativeSftpSync.Plan(connection, local.size, 0,
            NativeSftpSync.plan(local, emptyMap(), NativeSftpSync.Mode.UPLOAD), "/remote")
    }

    protected suspend fun finished() = withTimeout(15000) {
        NativeSftpCopies.state.first { !it.active }.also { NativeSftpCopies.cancelAndWait() }
    }

    protected inner class Peer(val fault: String = "", val onCreate: (() -> Unit)? = null,
        val onList: ((Int) -> Unit)? = null, val onRemoved: (() -> Unit)? = null) : java.io.Closeable {
        val remote = linkedMapOf<String, ByteArray?>()
        val created = AtomicInteger()
        val removed = AtomicInteger()
        val received = AtomicInteger()
        val renamed = AtomicInteger()
        var account = "tester"
        var fetchContent: ((String, ByteArray) -> ByteArray)? = null
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        private val lists = AtomicInteger()
        private val tasks = linkedMapOf<String, JSONObject>()
        private val http = HttpFixture { socket ->
            val request = HttpFixture.readRequest(socket)
            assertEquals("fixture-cookie", request.headers["cookie"])
            val path = request.uri.path!!
            var code = 200
            var result: Any = JSONObject()
            fun body() = JSONObject(String(request.body, Charsets.UTF_8))
            when {
                path == "/api/startup-status" -> Unit
                path == "/api/connections" -> result = JSONArray(listOf(JSONObject().put("id", 7)
                    .put("name", "Fixture").put("ssh_host", "example.test").put("ssh_port", 22)
                    .put("ssh_user", account)))
                path.endsWith("/resolve-directory") -> result = JSONObject().put("path", "/remote")
                path == "/api/connections/7/sftp" -> {
                    if (fault == "block-compare") { waiting.countDown(); release.await(10, TimeUnit.SECONDS) }
                    onList?.invoke(lists.incrementAndGet())
                    val parent = request.uri.getQueryParameter("path")!!
                    val prefix = "$parent/"
                    result = JSONObject().put("path", parent).put("page", 1).put("total_pages", 1)
                        .put("entries", JSONArray(remote.filterKeys { it.startsWith(prefix) && '/' !in it.removePrefix(prefix) }
                            .map { (name, content) -> JSONObject().put("name", name.removePrefix(prefix))
                                .put("type", if (content == null) "dir" else "file").put("size", content?.size ?: 0)
                                .put("mtime", 1700000000L) }))
                }
                path.endsWith("/mkdir") -> {
                    assertEquals("POST", request.method); assertTrue(body().getBoolean("exclusive"))
                    val target = body().getString("path")
                    if (fault == "directory-race") remote[target] = null
                    if (remote.containsKey(target)) code = 409 else { remote[target] = null; result = JSONObject().put("ok", true) }
                }
                path.endsWith("/rename") -> {
                    assertEquals("POST", request.method)
                    val from = body().getString("from")
                    val to = body().getString("to")
                    val attempt = renamed.incrementAndGet()
                    if (attempt == 2 && fault == "rename-race") remote[to] = "Concurrent remote".toByteArray()
                    if (!remote.containsKey(from) || remote.containsKey(to)) code = 409
                    else {
                        remote[to] = remote.remove(from)
                        result = JSONObject().put("ok", true)
                        if (fault == "rename-ack" || fault == "final-rename-ack" && attempt == 2) code = 500
                        if (fault == "cancel-after-backup" && attempt == 1) {
                            NativeSftpCopies.cancel()
                            return@HttpFixture
                        }
                    }
                }
                path.endsWith("/upload-job") -> {
                    assertEquals("POST", request.method)
                    val data = body()
                    assertTrue(data.getBoolean("exclusive")); assertEquals("error", data.getString("conflict"))
                    val target = data.getString("path") + "/" + data.getString("filename")
                    if (fault == "conflict") { remote[target] = "keep".toByteArray(); code = 409 }
                    else if (fault == "redirect") code = 302
                    else {
                        val task = JSONObject().put("id", UUID.randomUUID().toString()).put("type", "upload")
                            .put("connection_id", if (fault == "scope") 8 else 7).put("remote_path", target)
                            .put("size", data.getLong("size")).put("transferred", 0).put("status", "running")
                        tasks[task.getString("id")] = task
                        if (target.substringAfterLast('/').startsWith(".terma-update-")) assertTrue(data.getBoolean("private"))
                        created.incrementAndGet(); code = 201; result = task
                        onCreate?.invoke()
                    }
                }
                path.endsWith("/download") -> {
                    assertEquals("POST", request.method)
                    val target = body().getString("path")
                    val content = checkNotNull(remote[target])
                    val task = JSONObject().put("id", UUID.randomUUID().toString()).put("type", "download")
                        .put("connection_id", 7).put("remote_path", target).put("size", content.size)
                        .put("transferred", content.size).put("status", "done")
                        .put("source_changed", fault == "fail-download")
                    tasks[task.getString("id")] = task
                    created.incrementAndGet(); code = 202; result = JSONObject().put("id", task.getString("id"))
                }
                path.endsWith("/fetch") -> {
                    assertEquals("GET", request.method)
                    val task = tasks.getValue(path.split('/')[4])
                    assertEquals("download", task.getString("type"))
                    val target = task.getString("remote_path")
                    val content = checkNotNull(remote[target])
                    result = fetchContent?.invoke(target, content) ?: content
                }
                path == "/api/sftp/jobs" -> {
                    if (fault == "block-stage") {
                        waiting.countDown()
                        assertTrue(release.await(10, TimeUnit.SECONDS))
                        // Cancellation closes this deliberately unanswered status request.
                        return@HttpFixture
                    }
                    result = JSONArray(tasks.values.toList())
                }
                path.endsWith("/content") -> {
                    assertEquals("PUT", request.method)
                    val task = tasks.getValue(path.split('/')[4])
                    received.incrementAndGet()
                    assertEquals(task.getLong("size"), request.body.size.toLong())
                    val target = task.getString("remote_path")
                    if (fault != "block-stage" && fault != "failed") {
                        remote[target] = if (fault == "altered-stage") request.body.copyOf().also {
                            if (it.isNotEmpty()) it[0] = (it[0].toInt() xor 1).toByte()
                        } else request.body
                        task.put("transferred", request.body.size).put("status", "done")
                    } else if (fault == "failed") task.put("status", "failed")
                    code = 202
                }
                path.endsWith("/cancel") -> assertEquals("POST", request.method)
                path.startsWith("/api/sftp/jobs/") -> {
                    assertEquals("DELETE", request.method)
                    tasks.remove(path.substringAfterLast('/')); removed.incrementAndGet()
                    onRemoved?.invoke()
                    if (fault == "cleanup") code = 500
                }
                else -> error("Unexpected path $path")
            }
            val output = if (result is ByteArray) result else result.toString().toByteArray(Charsets.UTF_8)
            socket.getOutputStream().apply {
                write("HTTP/1.0 $code Result\r\nContent-Length: ${output.size}\r\n\r\n".toByteArray())
                write(output); flush()
            }
        }
        fun session() = http.session()
        fun healthy() = http.assertHealthy()
        override fun close() { release.countDown(); http.close() }
    }

}
