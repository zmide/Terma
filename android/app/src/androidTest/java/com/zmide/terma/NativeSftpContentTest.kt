package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.FixMethodOrder
import org.junit.Test
import org.junit.runners.MethodSorters
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class NativeSftpContentTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folders = NativeFolders(context)
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "fixture")
    private val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }
    private val body = "Original 中文\n".toByteArray(Charsets.UTF_8)

    private suspend fun withFolder(block: suspend (NativeFolders.Root, String, Uri, Uri) -> Unit) {
        val root = folders.roots().single { it.name == fixture }
        val parent = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
            folders.destination(root.uri, DocumentsContract.getTreeDocumentId(root.uri)),
            DocumentsContract.Document.MIME_TYPE_DIR, "content-" + UUID.randomUUID()))
        try {
            val file = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
                parent, "application/octet-stream", "shared.txt"))
            context.contentResolver.openOutputStream(file)!!.use { it.write(body) }
            folders.children(root.uri, DocumentsContract.getTreeDocumentId(root.uri))
            block(root, DocumentsContract.getDocumentId(parent), parent, file)
        } finally {
            NativeSftpCopies.cancelAndWait()
            val recovery = NativeSftpRecovery(context)
            recovery.list().filter { it.root == root.uri &&
                it.directory == DocumentsContract.getDocumentId(parent) && it.connection.id == connection.id }
                .forEach(recovery::complete)
            assertTrue(DocumentsContract.deleteDocument(context.contentResolver, parent))
        }
    }

    private inner class Peer(val local: NativeSftpSync.Node, var bytes: ByteArray = body,
        val fault: String = "", val onFetch: (() -> Unit)? = null) : java.io.Closeable {
        val created = AtomicInteger()
        val deleted = AtomicInteger()
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        private val id = UUID.randomUUID().toString()
        private val http = HttpFixture { socket ->
            val request = HttpFixture.readRequest(socket)
            assertEquals("fixture-cookie", request.headers["cookie"])
            val path = checkNotNull(request.uri.path)
            var code = 200
            var payload = "{}".toByteArray()
            var declared: Int? = null
            when {
                path == "/api/startup-status" -> assertEquals("GET", request.method)
                path == "/api/connections" -> payload = JSONArray(listOf(JSONObject()
                    .put("id", connection.id).put("name", connection.name).put("ssh_host", connection.host)
                    .put("ssh_port", connection.port).put("ssh_user",
                        if (fault == "identity-change" && created.get() > 0) "changed-user" else connection.user)))
                    .toString().toByteArray()
                path.endsWith("/resolve-directory") -> payload = """{"path":"/remote"}""".toByteArray()
                path == "/api/connections/7/sftp" -> {
                    assertEquals("/remote", request.uri.getQueryParameter("path"))
                    assertEquals("1", request.uri.getQueryParameter("refresh"))
                    payload = JSONObject().put("path", "/remote").put("page", 1).put("total_pages", 1)
                        .put("entries", JSONArray(listOf(JSONObject().put("name", "shared.txt").put("type", "file")
                            .put("size", bytes.size).put("mtime", if (fault == "old-time") 1700000000L else
                                checkNotNull(local.modifiedAtSeconds) + if (fault == "changed" && created.get() > 0) 10 else 0))))
                        .toString().toByteArray()
                }
                path.endsWith("/sftp/download") -> {
                    assertEquals("POST", request.method)
                    assertEquals("/remote/shared.txt", JSONObject(String(request.body)).getString("path"))
                    created.incrementAndGet()
                    code = 202; payload = JSONObject().put("id", id).toString().toByteArray()
                }
                path == "/api/sftp/jobs" -> payload = JSONArray(listOf(JSONObject().put("id", id)
                    .put("connection_id", if (fault == "scope") 8 else 7).put("type", "download")
                    .put("remote_path", "/remote/shared.txt").put("status", "done")
                    .put("transferred", bytes.size).put("size", bytes.size)
                    .put("source_changed", fault == "source-changed"))).toString().toByteArray()
                path == "/api/sftp/jobs/$id/fetch" -> {
                    onFetch?.invoke()
                    payload = bytes
                    if (fault == "truncated") { declared = bytes.size; payload = bytes.copyOf(2) }
                    if (fault == "length") declared = bytes.size + 1
                    if (fault == "redirect") code = 302
                    if (fault.startsWith("block")) {
                        socket.getOutputStream().apply {
                            write("HTTP/1.0 200 OK\r\nContent-Length: ${bytes.size}\r\n\r\n".toByteArray())
                            write(bytes, 0, 2); flush()
                        }
                        waiting.countDown(); release.await(10, TimeUnit.SECONDS)
                        return@HttpFixture
                    }
                }
                path == "/api/sftp/jobs/$id/cancel" -> assertEquals("POST", request.method)
                path == "/api/sftp/jobs/$id" -> {
                    assertEquals("DELETE", request.method)
                    deleted.incrementAndGet()
                    if (fault.endsWith("cleanup")) code = 500
                }
                else -> error("Unexpected request")
            }
            socket.getOutputStream().apply {
                write("HTTP/1.0 $code Result\r\nContent-Length: ${declared ?: payload.size}\r\n\r\n".toByteArray())
                write(payload); flush()
            }
        }
        fun session() = http.session()
        fun healthy() = http.assertHealthy()
        override fun close() { release.countDown(); http.close() }
    }

    private suspend fun compare(peer: Peer, root: NativeFolders.Root, id: String, resources: NativeTransferResources = NativeTransferResources()) =
        NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection, "/remote",
            NativeSftpSync.Mode.BIDIRECTIONAL, resources, verifyContents = true)

    @Test fun sameMetadataDifferentBytesAreNotSkipped() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            val changed = body.copyOf().also { it[0] = 'X'.code.toByte() }
            Peer(local, changed).use { peer ->
                val plan = compare(peer, root, id)
                assertEquals(1, plan.content!!.checked)
                assertEquals(0, plan.content.unchecked)
                assertEquals(NativeSftpSync.ActionType.CONFLICT, plan.actions.single().type)
                assertEquals(NativeSftpSync.Reason.CONTENT_DIFFERENT, plan.actions.single().reason)
                assertArrayEquals(body, context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                assertEquals(1, peer.created.get()); assertEquals(1, peer.deleted.get()); peer.healthy()
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan,
                    selection = NativeSftpCopies.Selection.CONFLICT_COPIES))
                val state = withTimeout(15000) { NativeSftpCopies.state.first { !it.active } }
                NativeSftpCopies.cancelAndWait()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertFalse(state.incomplete || state.stagingRetained)
                val copyDirectory = folders.children(root.uri, id).entries.single { it.name == state.conflictDirectory }
                val copy = folders.children(root.uri, copyDirectory.id).entries.single { it.name == "shared.txt" }
                assertArrayEquals(changed, folders.openFile(root.uri, copy.id).second.use { it.readBytes() })
                assertArrayEquals(body, context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                assertEquals(3, peer.created.get()); assertEquals(3, peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun sameBytesWithDifferentTimesAndZeroBytesAreVerified() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            for (empty in listOf(false, true)) {
                val bytes = if (empty) byteArrayOf() else body
                context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(bytes) }
                val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
                Peer(local, bytes, "old-time").use { peer ->
                    val plan = compare(peer, root, id)
                    assertTrue(plan.actions.isEmpty())
                    assertEquals(NativeSftpContent.Match.SAME, plan.content!!.files["shared.txt"])
                    assertEquals(1, peer.deleted.get()); peer.healthy()
                }
            }
        }
    }

    @Test fun malformedDownloadsAndSourceChangesNeverProduceVerifiedResult() = runBlocking<Unit> {
        withFolder { root, id, _, _ ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            for (fault in listOf("truncated", "length", "redirect", "scope", "source-changed", "changed", "cleanup")) {
                Peer(local, fault = fault).use { peer ->
                    assertThrows(Exception::class.java) { runBlocking { compare(peer, root, id) } }
                    assertEquals(fault, 1, peer.created.get())
                    assertEquals(fault, 1, peer.deleted.get())
                    peer.healthy()
                }
            }
        }
    }

    @Test fun localChangeDuringRemoteReadRejectsResult() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            Peer(local, onFetch = {
                context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(body + 42.toByte()) }
            }).use { peer ->
                assertThrows(IllegalStateException::class.java) { runBlocking { compare(peer, root, id) } }
                assertEquals(1, peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun cancellationDuringFetchAbortsAndCleansOwnedTask() = runBlocking<Unit> {
        withFolder { root, id, _, _ ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            for (fault in listOf("block", "block-cleanup")) Peer(local, fault = fault).use { peer ->
                val resources = NativeTransferResources()
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
                val failure = AtomicReference<Throwable>()
                try {
                    val task = scope.async {
                        try { compare(peer, root, id, resources) }
                        catch (error: Throwable) { failure.set(error); throw error }
                    }
                    assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                    task.cancel(); resources.cancel()
                    withTimeout(5000) { task.join() }
                    assertTrue(task.isCancelled)
                    assertEquals(1, peer.deleted.get())
                    assertTrue(failure.get() is CancellationException)
                    assertEquals(fault == "block-cleanup",
                        failure.get().suppressed.any { it is NativeSftpContent.CleanupFailure })
                    peer.release.countDown(); peer.healthy()
                } finally { scope.cancel(); resources.cancel() }
            }
        }
    }

    @Test fun readLimitsAndUnknownMetadataRemainUnverified() {
        val size = NativeSftpContent.MAX_FILE_BYTES
        fun node(bytes: Long?, time: Long? = 100) = NativeSftpSync.Node("id", null, false, bytes, time)
        val local = (1..5).associate { "file-$it" to node(size) } +
            mapOf("large" to node(size + 1), "missing" to node(10, null), "zero" to node(0))
        val remote = local.mapValues { (_, node) -> node.copy(id = null, remotePath = "/remote/file") }
        val selected = NativeSftpContent.selection(local, remote)
        assertEquals(listOf("file-1", "file-2", "file-3", "file-4", "zero"), selected.filterValues { it }.keys.toList())
        assertEquals(setOf("file-5", "large", "missing"), selected.filterValues { !it }.keys)
        val unchecked = selected.filterValues { !it }.mapValues { NativeSftpContent.Match.UNCHECKED }
        val plan = NativeSftpSync.plan(local.filterKeys { it in unchecked }, remote.filterKeys { it in unchecked },
            NativeSftpSync.Mode.BIDIRECTIONAL, unchecked)
        assertEquals(3, plan.size)
        assertTrue(plan.all { it.type == NativeSftpSync.ActionType.CONFLICT && it.reason == NativeSftpSync.Reason.CONTENT_UNCHECKED })
        val overLimit = (0..NativeSftpSync.MAX_ENTRIES).associate { "file-$it" to node(0) }
        assertThrows(IllegalArgumentException::class.java) { NativeSftpContent.selection(overLimit, emptyMap()) }
    }

    @Test fun digestBoundsAndPermissionFailureAreEnforced() = runBlocking<Unit> {
        val bytes = ByteArray(150000) { (it % 127).toByte() }
        assertArrayEquals(MessageDigest.getInstance("SHA-256").digest(bytes),
            NativeSftpContent.digest(ByteArrayInputStream(bytes), bytes.size.toLong()) {})
        assertArrayEquals(MessageDigest.getInstance("SHA-256").digest(byteArrayOf()),
            NativeSftpContent.digest(ByteArrayInputStream(byteArrayOf()), 0) {})
        for (size in listOf(1L, bytes.size + 1L)) assertThrows(IllegalStateException::class.java) {
            runBlocking { NativeSftpContent.digest(ByteArrayInputStream(bytes), size) {} }
        }
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { NativeSftpContent.digest(ByteArrayInputStream(bytes), NativeSftpContent.MAX_FILE_BYTES + 1) {} }
        }
        assertThrows(SecurityException::class.java) {
            runBlocking { NativeSftpContent.digest(ByteArrayInputStream(bytes), bytes.size.toLong()) { throw SecurityException() } }
        }
        val stalled = object : InputStream() {
            override fun read() = 0
            override fun read(buffer: ByteArray, offset: Int, length: Int) = 0
        }
        assertThrows(IllegalStateException::class.java) { runBlocking { NativeSftpContent.digest(stalled, 0) {} } }
    }

    @Test fun verifiedBaselinePersistsAndDistinguishesChangesWithoutReplacingOriginals() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val storeDirectory = java.io.File(context.noBackupFilesDir, "baseline-test-" + UUID.randomUUID())
            val store = NativeSftpBaseline(storeDirectory)
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            Peer(local).use { peer ->
                suspend fun preview() = store.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                try {
                    val initial = preview()
                    assertEquals(NativeSftpBaseline.Status.MISSING, initial.loaded.status)
                    assertTrue(NativeSftpBaseline.canEstablish(initial.plan))
                    val saved = store.establish(peer.session(), folders, root.uri, id, initial, NativeTransferResources())
                    val record = checkNotNull(saved.loaded.record)
                    assertEquals(record, NativeSftpBaseline(storeDirectory).load(saved.key).record)
                    assertTrue(preview().plan.actions.isEmpty())
                    val changed = body + 42.toByte()
                    context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(changed) }
                    var action = preview().plan.actions.single()
                    assertEquals(NativeSftpSync.ActionType.UPLOAD, action.type)
                    assertEquals(NativeSftpSync.Reason.BASELINE_LOCAL, action.reason)
                    peer.bytes = body + 43.toByte()
                    action = preview().plan.actions.single()
                    assertEquals(NativeSftpSync.ActionType.CONFLICT, action.type)
                    assertEquals(NativeSftpSync.Reason.BASELINE_BOTH, action.reason)
                    context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(body) }
                    action = preview().plan.actions.single()
                    assertEquals(NativeSftpSync.ActionType.DOWNLOAD, action.type)
                    assertEquals(NativeSftpSync.Reason.BASELINE_REMOTE, action.reason)
                    assertArrayEquals(body, context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                    assertArrayEquals(body + 43.toByte(), peer.bytes)
                    assertEquals(record, store.load(saved.key).record)
                    store.clear(saved.key)
                    assertEquals(NativeSftpBaseline.Status.MISSING, preview().loaded.status)
                    assertEquals(peer.created.get(), peer.deleted.get())
                    peer.healthy()
                } finally { assertTrue(storeDirectory.deleteRecursively()) }
            }
        }
    }

    @Test fun baselineRejectsChangedIdentityAndStaleCheckpoint() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val storeDirectory = java.io.File(context.noBackupFilesDir, "baseline-test-" + UUID.randomUUID())
            val store = NativeSftpBaseline(storeDirectory)
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            try {
                Peer(local, fault = "identity-change").use { peer ->
                    assertThrows(IllegalStateException::class.java) { runBlocking {
                        store.compare(peer.session(), folders, root.uri, id, connection, "/remote",
                            NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    } }
                    assertEquals(1, peer.created.get()); assertEquals(1, peer.deleted.get()); peer.healthy()
                }
                Peer(local).use { peer ->
                    val first = store.compare(peer.session(), folders, root.uri, id, connection, "/remote",
                        NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(body + 42.toByte()) }
                    peer.bytes = body + 42.toByte()
                    assertThrows(IllegalStateException::class.java) { runBlocking {
                        store.establish(peer.session(), folders, root.uri, id, first, NativeTransferResources())
                    } }
                    assertEquals(NativeSftpBaseline.Status.MISSING, store.load(first.key).status)
                    assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
                }
            } finally { if (storeDirectory.exists()) assertTrue(storeDirectory.deleteRecursively()) }
        }
    }

    private suspend fun updatePlan(peer: Peer, root: NativeFolders.Root, id: String) =
        NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection, "/remote",
            NativeSftpSync.Mode.DOWNLOAD, verifyContents = true)

    private suspend fun update(peer: Peer, root: NativeFolders.Root, id: String, plan: NativeSftpSync.Plan): NativeSftpCopies.State {
        assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan,
            selection = NativeSftpCopies.Selection.VERIFIED_UPDATES, requestedPaths = setOf("shared.txt")))
        return withTimeout(15000) { NativeSftpCopies.state.first { !it.active } }
            .also { NativeSftpCopies.cancelAndWait() }
    }

    @Test fun updateExistingFileKeepsVerifiedOriginalAndInstallsUtf8OrEmptyContents() = runBlocking<Unit> {
        for (replacement in listOf("Remote 中文\n".toByteArray(), byteArrayOf())) withFolder { root, id, _, _ ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            Peer(local, replacement).use { peer ->
                val plan = updatePlan(peer, root, id)
                assertEquals(1, NativeSftpUpdates.candidates(plan).size)
                val result = update(peer, root, id, plan)
                assertEquals(NativeSftpCopies.Phase.COMPLETE, result.phase)
                assertFalse(result.incomplete || result.stagingRetained)
                val listing = folders.children(root.uri, id).entries
                assertEquals(2, listing.size)
                val current = listing.single { it.name == "shared.txt" }
                val backup = listing.single { NativeFolderReplacement.isBackup(it.name) }
                assertEquals(result.backupPath, backup.name)
                assertArrayEquals(replacement, folders.openFile(root.uri, current.id).second.use { it.readBytes() })
                assertArrayEquals(body, folders.openFile(root.uri, backup.id).second.use { it.readBytes() })
                assertEquals(setOf("shared.txt"), NativeSftpSync.scanLocal(folders, root.uri, id).keys)
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun updateRejectsSameMetadataEditAfterPreviewWithoutRenamingOriginal() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            Peer(local, "Remote version".toByteArray()).use { peer ->
                val plan = updatePlan(peer, root, id)
                val changed = body.copyOf().also { it[0] = 'X'.code.toByte() }
                context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(changed) }
                val result = update(peer, root, id, plan)
                assertEquals(NativeSftpCopies.Phase.FAILED, result.phase)
                assertTrue(result.backupPath.isEmpty())
                assertEquals(listOf("shared.txt"), folders.children(root.uri, id).entries.map { it.name })
                assertArrayEquals(changed, context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun updateRejectsChangedStagedBytesAndCleansOnlyItsNewDocument() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            lateinit var peer: Peer
            peer = Peer(local, body.copyOf().also { it[0] = 'Y'.code.toByte() }, onFetch = {
                if (peer.created.get() >= 3) peer.bytes = body.copyOf().also { it[0] = 'Z'.code.toByte() }
            })
            peer.use {
                val result = update(peer, root, id, updatePlan(peer, root, id))
                assertEquals(NativeSftpCopies.Phase.FAILED, result.phase)
                assertTrue(result.backupPath.isEmpty())
                assertEquals(listOf("shared.txt"), folders.children(root.uri, id).entries.map { it.name })
                assertArrayEquals(body, context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun updateRejectsLocalConcurrentEditAtFinalDownloadAndKeepsRecoveryStage() = runBlocking<Unit> {
        withFolder { root, id, _, file ->
            val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            val changed = body.copyOf().also { it[0] = 'X'.code.toByte() }
            lateinit var peer: Peer
            peer = Peer(local, "Remote version".toByteArray(), onFetch = {
                if (peer.created.get() >= 3)
                    context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(changed) }
            })
            peer.use {
                val result = update(peer, root, id, updatePlan(peer, root, id))
                assertEquals(NativeSftpCopies.Phase.FAILED, result.phase)
                assertTrue(result.incomplete)
                assertTrue(result.backupPath.isEmpty())
                assertTrue(folders.children(root.uri, id).entries.none { NativeFolderReplacement.isBackup(it.name) })
                assertArrayEquals(changed, context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun updateSelectionRequiresDirectionVerifiedHashesAndRegularFilePair() {
        val local = NativeSftpSync.Node("local-id", null, false, 1, 100)
        val remote = local.copy(id = null, remotePath = "/remote/shared.txt")
        val action = NativeSftpSync.Action("shared.txt", NativeSftpSync.ActionType.DOWNLOAD,
            NativeSftpSync.Reason.DIRECTION, local, remote)
        val report = NativeSftpContent.Report(mapOf("shared.txt" to NativeSftpContent.Match.DIFFERENT),
            mapOf("shared.txt" to NativeSftpContent.Hashes("a".repeat(64), "b".repeat(64))))
        val plan = NativeSftpSync.Plan(connection, 1, 1, listOf(action), "/remote",
            mapOf("shared.txt" to local), mapOf("shared.txt" to remote), NativeSftpSync.Mode.DOWNLOAD, report)
        assertEquals(listOf(action), NativeSftpUpdates.candidates(plan))
        for (invalid in listOf(plan.copy(content = null), plan.copy(mode = NativeSftpSync.Mode.UPLOAD),
            plan.copy(actions = listOf(action.copy(type = NativeSftpSync.ActionType.CONFLICT))),
            plan.copy(actions = listOf(action.copy(local = local.copy(directory = true)))),
            plan.copy(actions = listOf(action.copy(remote = remote.copy(size = NativeSftpContent.MAX_FILE_BYTES + 1)))),
            plan.copy(content = report.copy(hashes = emptyMap()))))
            assertTrue(NativeSftpUpdates.candidates(invalid).isEmpty())
        assertFalse(NativeFolderReplacement.supported(Uri.parse("content://other.documents/tree/root")))
    }

    @Test fun updateInterruptedAfterBackupPreservesBothVersionsAndDestinationRace() = runBlocking<Unit> {
        for (race in listOf(false, true)) withFolder { root, id, parent, _ ->
            val original = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
            val name = ".terma-update-${UUID.randomUUID()}.tmp"
            val staged = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
                parent, "application/octet-stream", name))
            val replacement = "Replacement 中文".toByteArray()
            context.contentResolver.openOutputStream(staged)!!.use { it.write(replacement) }
            folders.children(root.uri, id)
            fun hash(bytes: ByteArray) = with(NativeSftpContent) { MessageDigest.getInstance("SHA-256").digest(bytes).toHex() }
            var writes = 0
            var backupName = ""
            val resources = NativeTransferResources()
            try {
                assertThrows(Exception::class.java) { runBlocking {
                    NativeFolderReplacement(context, folders, root.uri, id).commit("shared.txt", original,
                        hash(body), staged, replacement.size.toLong(), hash(replacement), resources,
                        beforeWrite = {
                            if (++writes == 2) {
                                if (race) {
                                    val concurrent = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
                                        parent, "application/octet-stream", "shared.txt"))
                                    context.contentResolver.openOutputStream(concurrent)!!.use { it.write("Keep concurrent".toByteArray()) }
                                } else throw CancellationException("Stop after original backup")
                            }
                        }, onBackup = { backupName = it })
                } }
                assertTrue(NativeFolderReplacement.isBackup(backupName))
                val entries = folders.children(root.uri, id).entries
                val backup = entries.single { it.name == backupName }
                val temporary = entries.single { it.name == name }
                assertArrayEquals(body, folders.openFile(root.uri, backup.id).second.use { it.readBytes() })
                assertArrayEquals(replacement, folders.openFile(root.uri, temporary.id).second.use { it.readBytes() })
                assertEquals(race, entries.any { it.name == "shared.txt" })
                if (race) assertArrayEquals("Keep concurrent".toByteArray(),
                    folders.openFile(root.uri, entries.single { it.name == "shared.txt" }.id).second.use { it.readBytes() })
            } finally { resources.close() }
        }
    }

    @Test fun zReadRevocationDuringFetchRejectsResultAndCleansTask() = runBlocking<Unit> {
        val root = folders.roots().single { it.name == fixture }
        val id = DocumentsContract.getTreeDocumentId(root.uri)
        val file = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
            folders.destination(root.uri, id), "application/octet-stream", "shared.txt"))
        context.contentResolver.openOutputStream(file)!!.use { it.write(body) }
        val local = NativeSftpSync.scanLocal(folders, root.uri, id).getValue("shared.txt")
        // The owning adb fixture removes its whole tree after the grant is revoked.
        Peer(local, onFetch = { folders.forget(root.uri) }).use { peer ->
            assertThrows(SecurityException::class.java) { runBlocking { compare(peer, root, id) } }
            assertEquals(1, peer.created.get()); assertEquals(1, peer.deleted.get()); peer.healthy()
        }
    }
}
