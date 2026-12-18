package com.zmide.terma

import android.app.Notification
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Exercises actual SAF output, loopback HTTP and immutable notification actions. */
class NativeDownloadsTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val folders = NativeFolders(context)
    private val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }
    private suspend fun root() = folders.roots().single { it.name == fixture }
    private val notifications get() = context.getSystemService(NotificationManager::class.java)

    private suspend fun target(): Uri {
        val root = root()
        return checkNotNull(DocumentsContract.createDocument(context.contentResolver,
            DocumentsContract.buildDocumentUriUsingTree(root.uri, DocumentsContract.getTreeDocumentId(root.uri)),
            "application/octet-stream", "download-" + UUID.randomUUID() + ".bin"))
    }

    private suspend fun exists(uri: Uri): Boolean {
        val root = root()
        return DocumentsContract.getDocumentId(uri) in folders.children(root.uri,
            DocumentsContract.getTreeDocumentId(root.uri)).entries.map { it.id }
    }

    private fun bytes(uri: Uri) = checkNotNull(context.contentResolver.openInputStream(uri)).use { it.readBytes() }
    private suspend fun remove(uri: Uri) {
        if (exists(uri)) assertTrue(DocumentsContract.deleteDocument(context.contentResolver, uri))
    }
    private suspend fun completed(job: Job) = withTimeout(15000) { job.join() }
    private fun clearNotices() = notifications.activeNotifications.filter {
        it.notification.channelId == NativeDownloadNotifications.CHANNEL
    }.forEach { notifications.cancel(it.id) }

    @Test fun authenticatedHttpAndStagedFiles() = runBlocking<Unit> {
        val targets = mutableListOf<Uri>()
        try {
            for (body in listOf(byteArrayOf(), "Downloaded 中文\n".toByteArray())) {
                HttpFixture { socket ->
                    val headers = socket.getInputStream().bufferedReader().readHeader()
                    assertTrue(headers.contains("Cookie: fixture-cookie"))
                    assertTrue(headers.contains("Origin: http://127.0.0.1:"))
                    socket.getOutputStream().apply {
                        write("HTTP/1.0 200 OK\r\nContent-Length: ${body.size}\r\n\r\n".toByteArray())
                        write(body); flush()
                    }
                }.use { server ->
                    val uri = target().also(targets::add)
                    completed(NativeDownloads.save(context, uri, server.source()))
                    assertArrayEquals(body, bytes(uri))
                    server.assertHealthy()
                }
            }
            val staged = File.createTempFile("terma-export-", ".tmp", context.cacheDir)
            staged.writeText("Staged 中文\n")
            val uri = target().also(targets::add)
            completed(NativeDownloads.save(context, uri, NativeDownloads.Source(file = staged)))
            assertEquals("Staged 中文\n", bytes(uri).toString(Charsets.UTF_8))
            assertFalse(staged.exists())
        } finally {
            NativeDownloads.cancelAndWait()
            targets.forEach { remove(it) }
            clearNotices()
        }
    }

    @Test fun rejectedSourcesAndIncompleteResponses() = runBlocking<Unit> {
        val targets = mutableListOf<Uri>()
        try {
            val uri = target().also(targets::add)
            for (url in listOf("https://example.test/file", "file:///data/private", "http://localhost:12/file",
                "http://user@127.0.0.1:12/file", "http://127.0.0.1:13/file", "http://127.0.0.1:12/file#part")) {
                assertThrows(IllegalArgumentException::class.java) {
                    NativeDownloads.save(context, uri, NativeDownloads.Source(url, RuntimeSession("http://127.0.0.1:12", "synthetic")))
                }
            }
            val privateFile = File(context.filesDir, "download-check-" + UUID.randomUUID())
            try {
                privateFile.writeText("preserved")
                assertThrows(IllegalArgumentException::class.java) {
                    NativeDownloads.save(context, uri, NativeDownloads.Source(file = privateFile))
                }
                assertEquals("preserved", privateFile.readText())
            } finally { assertTrue(privateFile.delete()) }
            assertThrows(IllegalArgumentException::class.java) {
                NativeDownloads.save(context, Uri.parse("file:///sdcard/out"), NativeDownloads.Source(assets = listOf("runtime/LICENSE")))
            }
            for (response in listOf(
                "HTTP/1.0 200 OK\r\nContent-Length: 20\r\n\r\nshort",
                "HTTP/1.0 200 OK\r\nContent-Length: ${WorkspaceFileImports.MAX_TOTAL_BYTES + 1}\r\n\r\n",
                "HTTP/1.0 302 Found\r\nLocation: /redirect-target\r\nContent-Length: 0\r\n\r\n",
                "HTTP/1.0 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")) {
                HttpFixture { socket ->
                    socket.getInputStream().bufferedReader().readHeader()
                    socket.getOutputStream().apply { write(response.toByteArray()); flush() }
                }.use { server ->
                    val incomplete = target().also(targets::add)
                    completed(NativeDownloads.save(context, incomplete, server.source()))
                    assertFalse("Incomplete or rejected output must be removed", exists(incomplete))
                    assertEquals(1, server.requests.get())
                    server.assertHealthy()
                }
            }
        } finally {
            NativeDownloads.cancelAndWait()
            targets.forEach { remove(it) }
            clearNotices()
        }
    }

    @Test fun notificationStopAndExitCancellation() = runBlocking<Unit> {
        val targets = mutableListOf<Uri>()
        val started = CountDownLatch(2)
        val release = CountDownLatch(1)
        clearNotices()
        try {
            HttpFixture { socket ->
                socket.getInputStream().bufferedReader().readHeader()
                socket.getOutputStream().apply {
                    write("HTTP/1.0 200 OK\r\nContent-Length: 4096\r\n\r\n".toByteArray())
                    write(ByteArray(16)); flush()
                    started.countDown()
                    // Keep a slow, unfinished response alive while the host
                    // expands grouped notifications and performs real clicks.
                    repeat(24) {
                        if (release.await(5, TimeUnit.SECONDS)) return@HttpFixture
                        write(ByteArray(16)); flush()
                    }
                }
            }.use { server ->
                val first = target().also(targets::add)
                val second = target().also(targets::add)
                val jobs = listOf(first, second).map { NativeDownloads.save(context, it, server.source()) }
                assertTrue(started.await(10000, TimeUnit.MILLISECONDS))
                val running = withTimeout(5000) {
                    var found = emptyList<android.service.notification.StatusBarNotification>()
                    while (found.size != 2) {
                        found = notifications.activeNotifications.filter {
                            it.notification.channelId == NativeDownloadNotifications.CHANNEL &&
                                it.notification.extras.getCharSequence(Notification.EXTRA_TEXT) == context.getString(R.string.download_running)
                        }
                        if (found.size != 2) delay(50)
                    }
                    found
                }
                assertEquals(2, running.size)
                val action = running.first().notification.actions.single()
                assertEquals(context.getString(R.string.folder_stop), action.title.toString())
                val interactive = InstrumentationRegistry.getArguments().getString("interactive") == "true"
                if (!interactive) action.actionIntent.send()
                withTimeout(if (interactive) 60000 else 10000) {
                    while (jobs.none { it.isCompleted }) delay(50)
                }
                assertEquals(1, listOf(first, second).count { exists(it) })
                if (interactive) {
                    // The host clicks the real foreground-service Exit action.
                    // Process death is then checked by the host, not claimed as a
                    // successful JUnit return from a deliberately killed runner.
                    withTimeout(60000) { while (true) delay(100) }
                }
                withTimeout(10000) { NativeDownloads.cancelAndWait() }
                assertTrue(jobs.all { it.isCompleted })
                assertFalse(exists(first)); assertFalse(exists(second))
                assertEquals(2, server.requests.get())
                server.assertHealthy()
            }
            val receiver = context.packageManager.getReceiverInfo(
                android.content.ComponentName(context, DownloadCancelReceiver::class.java),
                PackageManager.GET_META_DATA)
            assertFalse(receiver.exported)
        } finally {
            release.countDown()
            NativeDownloads.cancelAndWait()
            targets.forEach { remove(it) }
            clearNotices()
        }
    }

    private fun java.io.BufferedReader.readHeader(): String {
        val lines = mutableListOf<String>()
        while (true) {
            val line = readLine() ?: break
            if (line.isEmpty()) break
            check(lines.size < 100)
            lines.add(line)
        }
        return lines.joinToString("\n")
    }

}
