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
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** Production copy service + real SAF provider, with a loopback-only adversarial HTTP peer. */
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class NativeSftpCopiesTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folders = NativeFolders(context)
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester")
    private val scheduledConnection = connection.copy(user = "tester")
    private val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }
    private val body = "Native SFTP 中文\n".toByteArray(Charsets.UTF_8)

    private suspend fun withFolder(block: suspend (NativeFolders.Root, String, Uri) -> Unit) {
        val root = folders.roots().single { it.name == fixture }
        val parent = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
            folders.destination(root.uri, DocumentsContract.getTreeDocumentId(root.uri)),
            DocumentsContract.Document.MIME_TYPE_DIR, "copies-" + UUID.randomUUID()))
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

    private fun node(name: String, size: Long = body.size.toLong()) =
        NativeSftpSync.Node(null, "/remote/${name.trimEnd('/')}", name.endsWith('/'),
            if (name.endsWith('/')) null else size, if (name.endsWith('/')) null else 1700000000L)
    private fun plan(vararg names: String) = NativeSftpSync.Plan(connection, 0, names.size,
        names.map { NativeSftpSync.Action(it.trimEnd('/'), NativeSftpSync.ActionType.DOWNLOAD,
            NativeSftpSync.Reason.REMOTE_ONLY, null, node(it, if (it.substringAfterLast('/') == "zero.txt") 0 else body.size.toLong())) }, "/remote")
    private suspend fun finished(): NativeSftpCopies.State = withTimeout(15000) {
        NativeSftpCopies.state.first { !it.active }.also { NativeSftpCopies.cancelAndWait() }
    }
    private fun create(parent: Uri, name: String) = checkNotNull(DocumentsContract.createDocument(
        context.contentResolver, parent, "application/octet-stream", name))
    private suspend fun text(root: Uri, id: String, name: String) =
        folders.children(root, id).entries.single { it.name == name }.let {
            folders.openFile(root, it.id).second.use { input -> input.reader(Charsets.UTF_8).readText() }
        }

    private suspend fun child(root: Uri, id: String, name: String) =
        folders.children(root, id).entries.single { it.name == name && it.directory }.id

    private suspend fun withTemporaryScheduleStore(block: suspend (NativeSftpSchedules) -> Unit) {
        val directory = File(context.noBackupFilesDir, "schedule-copy-test-" + UUID.randomUUID())
        assertTrue(directory.mkdir())
        val file = File(directory, "schedules.json")
        try { block(NativeSftpSchedules(file)) }
        finally {
            listOf("", ".bak", ".new").forEach { File(file.path + it).delete() }
            assertTrue(directory.delete())
        }
    }

    private inner class Peer(val names: List<String> = listOf("new.txt"), val fault: String = "",
        val onFetch: (() -> Unit)? = null, val onList: ((String, Int) -> Unit)? = null) : java.io.Closeable {
        val created = AtomicInteger()
        val deleted = AtomicInteger()
        val cancelled = AtomicInteger()
        var account = "tester"
        var jumpId: Int? = null
        var jumpHost = "jump.example.test"
        val waiting = CountDownLatch(1)
        val release = CountDownLatch(1)
        private val id = UUID.randomUUID().toString()
        private var currentName = names.first()
        private val listings = mutableMapOf<String, Int>()
        private val http = HttpFixture { socket ->
            val input = socket.getInputStream()
            fun line(): String {
                val result = StringBuilder()
                while (true) {
                    val char = input.read()
                    check(char >= 0)
                    if (char == 10) return result.toString().removeSuffix("\r")
                    check(result.length < 10000)
                    result.append(char.toChar())
                }
            }
            val first = line().split(' ')
            val headers = mutableMapOf<String, String>()
            while (true) {
                val header = line()
                if (header.isEmpty()) break
                check(headers.size < 100)
                headers[header.substringBefore(':').lowercase()] = header.substringAfter(':').trim()
            }
            assertEquals("fixture-cookie", headers["cookie"])
            val length = headers["content-length"]?.toInt() ?: 0
            require(length in 0..10000)
            val requestBody = ByteArray(length)
            var read = 0
            while (read < length) { val count = input.read(requestBody, read, length - read); check(count > 0); read += count }
            val uri = Uri.parse(first[1])
            val path = checkNotNull(uri.path)
            var code = 200
            var bytes = "{}".toByteArray()
            var expectedLength: Int? = null
            when {
                path == "/api/startup-status" -> assertEquals("GET", first[0])
                path == "/api/connections" -> bytes = JSONArray().put(JSONObject().put("id", 7)
                    .put("name", "Fixture").put("ssh_host", "example.test").put("ssh_port", 22)
                    .put("ssh_user", account).apply { jumpId?.let { put("jump_connection_id", it) } })
                    .apply { if (jumpId != null) put(JSONObject().put("id", jumpId).put("name", "Jump")
                        .put("ssh_host", jumpHost).put("ssh_port", 22).put("ssh_user", "jump-user")) }
                    .toString().toByteArray()
                path.endsWith("/resolve-directory") -> bytes = """{"path":"/remote"}""".toByteArray()
                path == "/api/connections/7/sftp" -> {
                    if (fault == "block-compare") { waiting.countDown(); release.await(10, TimeUnit.SECONDS) }
                    val changed = fault == "stale" || (fault == "changed" && created.get() > 0)
                    val parent = uri.getQueryParameter("path")!!.removePrefix("/remote").trim('/')
                    val listed = listings.getOrDefault(parent, 0) + 1
                    listings[parent] = listed
                    onList?.invoke(parent, listed)
                    val prefix = if (parent.isEmpty()) "" else "$parent/"
                    val listing = names.toMutableList()
                    if (fault == "added" || (fault == "added-after-fetch" && created.get() > 0)) listing.add("tree/late.txt")
                    if (fault == "removed") listing.remove("tree/new.txt")
                    bytes = JSONObject().put("path", uri.getQueryParameter("path")).put("page", 1).put("total_pages", 1)
                        .put("entries", JSONArray(listing.filter { it.trimEnd('/').startsWith(prefix) &&
                            it.trimEnd('/').removePrefix(prefix).let { child -> child.isNotEmpty() && '/' !in child } }.map { name ->
                            JSONObject().put("name", name.trimEnd('/').removePrefix(prefix)).put("type", if (name.endsWith('/')) "dir" else "file")
                            .put("size", if (name.substringAfterLast('/') == "zero.txt") 0 else body.size + if (changed) 1 else 0)
                            .put("mtime", 1700000000L) })).toString().toByteArray()
                }
                path == "/api/connections/7/sftp/download" -> {
                    assertEquals("POST", first[0])
                    val remote = JSONObject(String(requestBody, Charsets.UTF_8)).getString("path")
                    currentName = remote.removePrefix("/remote/")
                    assertTrue(currentName in names)
                    created.incrementAndGet()
                    code = 202; bytes = JSONObject().put("id", id).toString().toByteArray()
                }
                path == "/api/sftp/jobs" -> {
                    if (fault == "block-stage") waiting.countDown()
                    bytes = JSONArray(listOf(JSONObject().put("id", id)
                        .put("connection_id", if (fault == "scope") 8 else 7).put("type", "download")
                        .put("remote_path", "/remote/$currentName")
                        .put("transferred", if (currentName.substringAfterLast('/') == "zero.txt") 0 else body.size)
                        .put("size", if (currentName.substringAfterLast('/') == "zero.txt") 0 else body.size)
                        .put("status", if (fault == "block-stage") "running" else "done")
                        .put("source_changed", fault == "source-changed"))).toString().toByteArray()
                }
                path == "/api/sftp/jobs/$id/fetch" -> {
                    onFetch?.invoke()
                    bytes = if (currentName.substringAfterLast('/') == "zero.txt") byteArrayOf() else body
                    if (fault == "truncated") { expectedLength = bytes.size; bytes = bytes.copyOf(2) }
                    if (fault == "redirect") code = 302
                    if (fault == "block-fetch" || fault == "kill-fetch") {
                        val output = socket.getOutputStream()
                        output.write("HTTP/1.0 200 OK\r\nContent-Length: ${body.size}\r\n\r\n".toByteArray())
                        output.write(body, 0, 2); output.flush()
                        waiting.countDown()
                        release.await(if (fault == "kill-fetch") 60 else 10, TimeUnit.SECONDS)
                        return@HttpFixture
                    }
                }
                path == "/api/sftp/jobs/$id/cancel" -> { assertEquals("POST", first[0]); cancelled.incrementAndGet() }
                path == "/api/sftp/jobs/$id" -> {
                    assertEquals("DELETE", first[0]); deleted.incrementAndGet()
                    if (fault == "cleanup") code = 500
                }
                else -> error("Unexpected path: $path")
            }
            socket.getOutputStream().apply {
                write("HTTP/1.0 $code Result\r\nContent-Length: ${expectedLength ?: bytes.size}\r\n\r\n".toByteArray())
                write(bytes); flush()
            }
        }
        fun session() = http.session()
        fun healthy() = http.assertHealthy()
        override fun close() { release.countDown(); http.close() }
    }

    @Test fun manualCopiesRejectChangedAccountOrJumpAfterComparison() = runBlocking<Unit> {
        for (jump in listOf(false, true)) withFolder { root, id, _ ->
            Peer().use { peer ->
                peer.jumpId = if (jump) 8 else null
                val selected = connection.copy(jumpId = peer.jumpId)
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, selected,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                assertTrue(checkNotNull(comparison.identity).matches(Regex("[a-f0-9]{64}")))
                if (jump) peer.jumpHost = "changed.example.test" else peer.account = "changed-user"
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(0, peer.created.get())
                assertTrue(folders.children(root.uri, id).entries.isEmpty())
                peer.healthy()
            }
        }
    }

    @Test fun comparisonRejectsAccountOrJumpChangesDuringScan() = runBlocking<Unit> {
        for (jump in listOf(false, true)) withFolder { root, id, _ ->
            lateinit var active: Peer
            Peer(onList = { _, _ ->
                if (jump) active.jumpHost = "changed.example.test" else active.account = "changed-user"
            }).use { peer ->
                active = peer
                peer.jumpId = if (jump) 8 else null
                assertThrows(IllegalStateException::class.java) { runBlocking {
                    NativeSftpSync.compare(peer.session(), folders, root.uri, id,
                        connection.copy(jumpId = peer.jumpId), "/remote", NativeSftpSync.Mode.DOWNLOAD)
                } }
                assertEquals(0, peer.created.get())
                assertTrue(folders.children(root.uri, id).entries.isEmpty())
                peer.healthy()
            }
        }
    }

    @Test fun manualDownloadRejectsAccountChangeDuringStagedRead() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            lateinit var active: Peer
            Peer(onFetch = { active.account = "changed-user" }).use { peer ->
                active = peer
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.FAILED, state.phase)
                assertEquals(0, state.copied)
                assertTrue(folders.children(root.uri, id).entries.isEmpty())
                assertEquals(1, peer.created.get()); assertEquals(1, peer.deleted.get())
                assertFalse(state.stagingRetained)
                peer.healthy()
            }
        }
    }

    @Test fun explicitRestoreDownloadsMissingFileAndRejectsStaleSourceAccountOrDestination() = runBlocking<Unit> {
        for (fault in listOf("", "stale", "account", "destination", "race")) withFolder { root, id, parent ->
            Peer(listOf("new.txt", "unselected.txt"), onFetch = {
                if (fault == "race") create(parent, "new.txt").also {
                    context.contentResolver.openOutputStream(it)!!.use { stream -> stream.write("Concurrent".toByteArray()) }
                }
            }).use { peer ->
                val original = NativeSftpSync.compare(peer.session(), folders, root.uri, id,
                    connection, "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                val selected = original.copy(actions = original.actions.map {
                    it.copy(type = NativeSftpSync.ActionType.CONFLICT, reason = NativeSftpSync.Reason.BASELINE_MISSING,
                        remote = if (fault == "stale") it.remote?.copy(size = body.size + 1L) else it.remote)
                })
                if (fault == "account") peer.account = "changed-user"
                if (fault == "destination") create(parent, "new.txt").also {
                    context.contentResolver.openOutputStream(it)!!.use { stream -> stream.write("Concurrent".toByteArray()) }
                }
                assertTrue(NativeSftpCopies.candidates(selected).isEmpty())
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                    selected, selection = NativeSftpCopies.Selection.RESTORE_MISSING, requestedPaths = setOf("new.txt")))
                val result = finished()
                assertEquals(if (fault.isEmpty()) NativeSftpCopies.Phase.COMPLETE else NativeSftpCopies.Phase.FAILED,
                    result.phase)
                if (fault.isEmpty()) assertEquals(String(body, Charsets.UTF_8), text(root.uri, id, "new.txt"))
                else if (fault in listOf("destination", "race")) {
                    assertEquals(listOf("new.txt"), folders.children(root.uri, id).entries.map { it.name })
                    assertEquals("Concurrent", text(root.uri, id, "new.txt"))
                } else assertTrue(folders.children(root.uri, id).entries.isEmpty())
                assertFalse(folders.children(root.uri, id).entries.any { it.name == "unselected.txt" })
                assertEquals(1, result.total)
                if (fault in listOf("stale", "account", "destination")) assertEquals(0, peer.created.get())
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun restoreDownloadsWholeTrackedTreeAndRejectsChangedMembershipOrBaseline() = runBlocking<Unit> {
        for (fault in listOf("", "added", "removed", "baseline", "destination", "account")) withFolder { root, id, parent ->
            val names = mutableListOf("tree/", "tree/new.txt", "tree/empty/", "unselected.txt")
            Peer(names).use { peer ->
                val storeDirectory = File(context.noBackupFilesDir, "restore-tree-" + UUID.randomUUID())
                val store = NativeSftpBaseline(storeDirectory)
                try {
                    val original = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                    val identity = NativeSftpBaseline.identity(connection, NativeSftpSync.connections(peer.session()))
                    val key = NativeSftpBaseline.key(root.uri, id, "/remote", original.mode, identity)
                    store.save(NativeSftpBaseline.Record(key, 1, original.remoteEntries.mapValues { (_, node) ->
                        NativeSftpBaseline.Entry(node.directory, if (node.directory) null else "b".repeat(64))
                    }))
                    val snapshot = store.snapshot(original, root.uri, id, identity)
                    if (fault == "added") names.add("tree/late.txt")
                    if (fault == "removed") names.remove("tree/new.txt")
                    if (fault == "baseline") store.clear(key)
                    if (fault == "account") peer.account = "changed-user"
                    if (fault == "destination") create(parent, "tree")
                    assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                        snapshot.comparison.plan, selection = NativeSftpCopies.Selection.RESTORE_MISSING,
                        requestedPaths = setOf("tree"), baselineSnapshot = snapshot, baselineStore = store))
                    val result = finished()
                    assertEquals(if (fault.isEmpty()) NativeSftpCopies.Phase.COMPLETE else NativeSftpCopies.Phase.FAILED,
                        result.phase)
                    assertEquals(3, result.total)
                    if (fault.isEmpty()) {
                        val tree = child(root.uri, id, "tree")
                        assertEquals(String(body, Charsets.UTF_8), text(root.uri, tree, "new.txt"))
                        assertTrue(folders.children(root.uri, child(root.uri, tree, "empty")).entries.isEmpty())
                        assertEquals(3, result.copied)
                    } else assertEquals(if (fault == "destination") listOf("tree") else emptyList<String>(),
                        folders.children(root.uri, id).entries.map { it.name })
                    assertFalse(folders.children(root.uri, id).entries.any { it.name == "unselected.txt" })
                    assertEquals(if (fault.isEmpty()) 1 else 0, peer.created.get())
                    assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
                } finally { if (storeDirectory.exists()) assertTrue(storeDirectory.deleteRecursively()) }
            }
        }
    }

    @Test fun operationStateKeepsScopeAndSeparatesSuccessiveCopies() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            Peer(listOf("first.txt", "second.txt")).use { peer ->
                val operations = mutableSetOf<String>()
                for (name in listOf("first.txt", "second.txt")) {
                    assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(name)))
                    val checking = NativeSftpCopies.state.value
                    assertTrue(checking.operationId.matches(Regex("[a-f0-9-]{36}")))
                    assertTrue(operations.add(checking.operationId))
                    val completed = finished()
                    assertEquals(NativeSftpCopies.Phase.COMPLETE, completed.phase)
                    assertEquals(checking.operationId, completed.operationId)
                    assertEquals(root.uri, completed.root)
                    assertEquals(id, completed.directory)
                    assertEquals(connection.id, completed.connectionId)
                    assertEquals("/remote", completed.remoteRoot)
                    assertEquals(String(body, Charsets.UTF_8), text(root.uri, id, name))
                }
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun actualFilesAndOwnedJobCleanup() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            Peer(listOf("中文.txt", "zero.txt")).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("中文.txt", "zero.txt")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(2, state.copied)
                assertEquals(body.size.toLong(), state.bytes)
                assertFalse(state.incomplete || state.stagingRetained)
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, id, "中文.txt"))
                assertEquals("", text(root.uri, id, "zero.txt"))
                assertEquals(2, peer.created.get()); assertEquals(2, peer.deleted.get())
                assertEquals(2, peer.cancelled.get()); peer.healthy()
            }
        }
    }

    @Test fun scheduledDownloadCopiesOnlyNewBranchesAndKeepsConflictsAcrossRuns() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            context.contentResolver.openOutputStream(create(parent, "conflict"))!!.use {
                it.write("keep local".toByteArray())
            }
            val remoteNames = mutableListOf("conflict/", "conflict/remote.txt", "new/", "new/first.txt")
            Peer(remoteNames).use { peer ->
                val session = peer.session()
                val comparison = NativeSftpSync.compare(session, folders, root.uri, id, scheduledConnection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                val runner = NativeSftpScheduleRunner(context, folders)
                val task = runner.prepare(session, root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison, 15, false)
                withTemporaryScheduleStore { store ->
                    store.add(task)
                    var enabled = store.enable(task, true, System.currentTimeMillis())
                    var claim = checkNotNull(store.claimDue(enabled.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    enabled = store.list().single()
                    assertEquals(NativeSftpSchedules.Result.COMPLETE, enabled.result)
                    assertTrue(enabled.enabled)
                    assertEquals("keep local", text(root.uri, id, "conflict"))
                    val newDirectory = child(root.uri, id, "new")
                    assertEquals(String(body, Charsets.UTF_8), text(root.uri, newDirectory, "first.txt"))

                    remoteNames.addAll(listOf("second/", "second/later.txt", "new/later.txt", "new/deep/", "new/deep/added.txt"))
                    claim = checkNotNull(store.claimDue(enabled.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertEquals(NativeSftpSchedules.Result.COMPLETE, store.list().single().result)
                    assertEquals(String(body, Charsets.UTF_8), text(root.uri, newDirectory, "first.txt"))
                    assertEquals(String(body, Charsets.UTF_8),
                        text(root.uri, child(root.uri, id, "second"), "later.txt"))
                    assertEquals(String(body, Charsets.UTF_8), text(root.uri, newDirectory, "later.txt"))
                    assertEquals(String(body, Charsets.UTF_8),
                        text(root.uri, child(root.uri, newDirectory, "deep"), "added.txt"))
                    val paused = store.enable(store.list().single(), false, System.currentTimeMillis())
                    val edited = store.edit(paused, "One-off download", 60, System.currentTimeMillis())
                    remoteNames.addAll(listOf("third/", "third/once.txt"))
                    val once = store.runOnce(edited, System.currentTimeMillis())
                    claim = checkNotNull(store.claimDue(once.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertFalse(store.list().single().enabled || store.list().single().runOnce)
                    assertNull(store.claimDue(Long.MAX_VALUE - 1))
                    assertEquals(String(body, Charsets.UTF_8),
                        text(root.uri, child(root.uri, id, "third"), "once.txt"))
                    assertEquals(5, peer.created.get())
                    assertEquals(peer.created.get(), peer.deleted.get())
                    peer.healthy()
                }
            }
        }
    }

    @Test fun scheduledDownloadKeepsTrackedMissingFilesAndPausesOnDamagedBaseline() = runBlocking<Unit> {
        for (verify in listOf(false, true)) withFolder { root, id, parent ->
            val original = create(parent, "tracked.txt")
            context.contentResolver.openOutputStream(original)!!.use { it.write(body) }
            val location = File(context.noBackupFilesDir, "schedule-baseline-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            val names = mutableListOf("tracked.txt")
            try {
                Peer(names).use { peer ->
                    val session = peer.session()
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.DOWNLOAD, NativeTransferResources())
                    val established = baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    assertTrue(DocumentsContract.deleteDocument(context.contentResolver, original))
                    names.add("new.txt")
                    val preview = if (verify) baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.DOWNLOAD, NativeTransferResources()).plan
                    else NativeSftpSync.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.DOWNLOAD)
                    if (verify) assertTrue(preview.actions.any { it.reason == NativeSftpSync.Reason.BASELINE_MISSING })
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview, 15, verify)
                    withTemporaryScheduleStore { store ->
                        store.add(task)
                        store.enable(task, true, System.currentTimeMillis())
                        var claim = checkNotNull(store.claimDue(Long.MAX_VALUE - 1))
                        val first = NativeSftpScheduleRunner.Run()
                        try { runner.execute(session, claim, first) }
                        finally { first.cancel(); first.resources.close() }
                        assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                        assertEquals(listOf("new.txt"), folders.children(root.uri, id).entries.map { it.name })
                        assertEquals(String(body, Charsets.UTF_8), text(root.uri, id, "new.txt"))
                        File(location, "${established.key}.json").writeText("damaged checkpoint")
                        names.add("later.txt")
                        claim = checkNotNull(store.claimDue(Long.MAX_VALUE - 1))
                        val failed = NativeSftpScheduleRunner.Run()
                        try { assertTrue(runCatching { runner.execute(session, claim, failed) }.isFailure) }
                        finally { failed.cancel(); failed.resources.close() }
                        assertTrue(store.finish(claim, false, System.currentTimeMillis()))
                        assertEquals(NativeSftpSchedules.Result.ATTENTION, store.list().single().result)
                        assertFalse(store.list().single().enabled)
                        assertNull(store.claimDue(Long.MAX_VALUE - 1))
                        assertEquals(listOf("new.txt"), folders.children(root.uri, id).entries.map { it.name })
                        assertEquals(String(body, Charsets.UTF_8), text(root.uri, id, "new.txt"))
                        assertEquals(peer.created.get(), peer.deleted.get())
                        peer.healthy()
                    }
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledDownloadRejectsChangedAccountAndStaleDirectoryBeforeWriting() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            Peer().use { peer ->
                val runner = NativeSftpScheduleRunner(context, folders)
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id,
                    scheduledConnection, "/remote", NativeSftpSync.Mode.DOWNLOAD)
                val task = runner.prepare(peer.session(), root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison, 15, false)
                for (invalid in listOf(task.copy(trail = task.trail + "missing-child"), task)) {
                    if (invalid === task) peer.account = "different-account"
                    val run = NativeSftpScheduleRunner.Run()
                    try {
                        assertTrue(runCatching { runner.execute(peer.session(), invalid, run) }.isFailure)
                    } finally { run.cancel(); run.resources.close() }
                    assertTrue(folders.children(root.uri, id).entries.isEmpty())
                    assertEquals(0, peer.created.get())
                }
                peer.healthy()
            }
        }
    }

    @Test fun changedSourcesAndJobBoundariesDoNotWrite() = runBlocking<Unit> {
        for (fault in listOf("stale", "changed", "scope", "source-changed", "truncated", "redirect")) {
            withFolder { root, id, _ ->
                Peer(fault = fault).use { peer ->
                    assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
                    val state = finished()
                    assertEquals(fault, NativeSftpCopies.Phase.FAILED, state.phase)
                    assertFalse(state.incomplete)
                    assertTrue(fault, folders.children(root.uri, id).entries.isEmpty())
                    assertEquals(peer.created.get(), peer.deleted.get())
                    peer.healthy()
                }
            }
        }
    }

    @Test fun destinationRaceKeepsExistingBytes() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            Peer(onFetch = {
                context.contentResolver.openOutputStream(create(parent, "new.txt"))!!.use { it.write("keep".toByteArray()) }
            }).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals("keep", text(root.uri, id, "new.txt"))
                assertEquals(1, folders.children(root.uri, id).entries.size)
                assertEquals(1, peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun cancelBlockedComparisonStageAndFetch() = runBlocking<Unit> {
        for (fault in listOf("block-compare", "block-stage", "block-fetch")) {
            withFolder { root, id, _ ->
                Peer(fault = fault).use { peer ->
                    try {
                        assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
                        assertTrue(fault, peer.waiting.await(5, TimeUnit.SECONDS))
                        assertFalse(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
                        NativeSftpCopies.cancel()
                        peer.release.countDown()
                        val state = finished()
                        assertEquals(fault, NativeSftpCopies.Phase.STOPPED, state.phase)
                        assertFalse(state.incomplete)
                        assertTrue(folders.children(root.uri, id).entries.isEmpty())
                        assertEquals(peer.created.get(), peer.deleted.get())
                    } finally { peer.release.countDown() }
                }
            }
        }
    }

    @Test fun cleanupFailureIsReportedWithoutDiscardingCompletedFile() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            Peer(fault = "cleanup").use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertTrue(state.stagingRetained)
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, id, "new.txt"))
                peer.healthy()
            }
        }
    }

    @Test fun candidateSelectionExcludesOrphansIncompleteBranchesAndOverwrites() {
        val initial = plan("new.txt").actions.single()
        val candidates = NativeSftpSync.Plan(connection, 0, 0, listOf(initial,
            initial.copy(relative = "child/new.txt"),
            initial.copy(relative = "directory", remote = node("directory/")),
            initial.copy(relative = "existing.txt", local = node("existing.txt")),
            initial.copy(relative = "unknown.txt", remote = node("unknown.txt").copy(modifiedAtSeconds = null)),
            initial.copy(relative = "upload.txt", type = NativeSftpSync.ActionType.UPLOAD)))
        assertEquals(listOf("directory", "new.txt"), NativeSftpCopies.candidates(candidates).map { it.relative })
        val branch = plan("tree/", "tree/unknown.txt").let { it.copy(actions = it.actions.map { action ->
            if (action.relative.endsWith(".txt")) action.copy(remote = action.remote!!.copy(modifiedAtSeconds = null)) else action
        }) }
        assertTrue(NativeSftpCopies.candidates(branch).isEmpty())
    }

    @Test fun newDescendantsTraverseSharedDirectoriesAndKeepExistingFiles() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = checkNotNull(DocumentsContract.createDocument(context.contentResolver, parent,
                DocumentsContract.Document.MIME_TYPE_DIR, "tree"))
            context.contentResolver.openOutputStream(create(tree, "existing.txt"))!!.use { it.write("keep".toByteArray()) }
            Peer(listOf("tree/", "tree/existing.txt", "tree/new.txt", "tree/newdir/", "tree/newdir/中文.txt")).use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                assertEquals(setOf("tree/new.txt", "tree/newdir", "tree/newdir/中文.txt"),
                    NativeSftpCopies.candidates(comparison).map { it.relative }.toSet())
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(3, state.copied); assertFalse(state.incomplete || state.stagingRetained)
                val treeId = child(root.uri, id, "tree")
                assertEquals("keep", text(root.uri, treeId, "existing.txt"))
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, treeId, "new.txt"))
                val branch = child(root.uri, treeId, "newdir")
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, branch, "中文.txt"))
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun sharedDestinationParentRacePreservesRenamedOriginal() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = checkNotNull(DocumentsContract.createDocument(context.contentResolver, parent,
                DocumentsContract.Document.MIME_TYPE_DIR, "tree"))
            context.contentResolver.openOutputStream(create(tree, "keep.txt"))!!.use { it.write("original".toByteArray()) }
            Peer(listOf("tree/", "tree/new.txt"), onFetch = {
                assertNotNull(DocumentsContract.renameDocument(context.contentResolver, tree, "preserved"))
                context.contentResolver.openOutputStream(create(parent, "tree"))!!.use { it.write("replacement".toByteArray()) }
            }).use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals("replacement", text(root.uri, id, "tree"))
                assertEquals("original", text(root.uri, child(root.uri, id, "preserved"), "keep.txt"))
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun nestedCandidatesRequireBothParentDirectoriesAndCompleteNewBranches() {
        val localDirectory = NativeSftpSync.Node("local-tree", null, true, null, null)
        val remoteDirectory = node("tree/")
        val original = plan("tree/new.txt", "tree/newdir/", "tree/newdir/unknown.txt")
        val comparison = original.copy(localEntries = mapOf("tree" to localDirectory),
            remoteEntries = mapOf("tree" to remoteDirectory), actions = original.actions.map {
                if (it.relative.endsWith("unknown.txt")) it.copy(remote = it.remote!!.copy(size = null)) else it
            })
        assertEquals(listOf("tree/new.txt"), NativeSftpCopies.candidates(comparison).map { it.relative })
        assertTrue(NativeSftpCopies.candidates(comparison.copy(localEntries = emptyMap())).isEmpty())
        assertTrue(NativeSftpCopies.candidates(comparison.copy(remoteEntries =
            mapOf("tree" to remoteDirectory.copy(directory = false)))).isEmpty())
        assertEquals(setOf("tree/new.txt", "tree/newdir"), NativeSftpCopies.branchRoots(original.actions))
    }

    @Test fun newSelectionOnlyAcceptsCompleteAuthoritativeBranches() {
        val directory = NativeSftpSync.Node("local-tree", null, true, null, null)
        val original = plan("tree/chosen/", "tree/chosen/child.txt", "tree/chosen-other.txt",
            "tree/other/", "tree/other/child.txt").copy(
            localEntries = mapOf("tree" to directory), remoteEntries = mapOf("tree" to node("tree/")))
        val selection = NativeSftpCopies.Selection.NEW_BRANCHES
        assertEquals(setOf("tree/chosen", "tree/chosen/child.txt"),
            NativeSftpCopies.selectedActions(original, false, selection, setOf("tree/chosen"))
                .map { it.relative }.toSet())
        for (paths in listOf(emptySet(), setOf("tree"), setOf("tree/chosen/child.txt"),
            setOf("tree/chosen", "unknown.txt"), setOf("../tree/chosen"), setOf("/tree/chosen"),
            setOf("tree\\chosen"), setOf("tree/chosen/"))) {
            assertThrows(IllegalArgumentException::class.java) {
                NativeSftpCopies.selectedActions(original, false, selection, paths)
            }
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpCopies.selectedActions(original, true, selection, setOf("tree/chosen"))
        }
    }

    @Test fun selectedNewDownloadCopiesOnlyCheckedBranchAndRejectsStaleMembership() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = checkNotNull(DocumentsContract.createDocument(context.contentResolver, parent,
                DocumentsContract.Document.MIME_TYPE_DIR, "tree"))
            val names = mutableListOf("tree/", "tree/chosen/", "tree/chosen/empty/",
                "tree/chosen/中文.txt", "tree/chosen-other.txt")
            Peer(names).use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                names.add("tree/chosen/late.txt")
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    requestedPaths = setOf("tree/chosen")))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertTrue(folders.children(root.uri, DocumentsContract.getDocumentId(tree)).entries.isEmpty())
                assertEquals(0, peer.created.get())
                names.remove("tree/chosen/late.txt")
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    requestedPaths = setOf("tree/chosen")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(3, state.copied)
                assertEquals(listOf("chosen"), folders.children(root.uri, DocumentsContract.getDocumentId(tree))
                    .entries.map { it.name })
                val branch = child(root.uri, DocumentsContract.getDocumentId(tree), "chosen")
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, branch, "中文.txt"))
                assertTrue(folders.children(root.uri, child(root.uri, branch, "empty")).entries.isEmpty())
                assertEquals(1, peer.created.get()); assertEquals(1, peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun selectionLimitsRejectBeforeNetworkAccess() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            val session = RuntimeSession("http://127.0.0.1:1", "fixture-cookie")
            for (invalid in listOf(plan(), plan("new.txt", "new.txt"), plan("A.txt", "a.txt"),
                plan(*(1..1001).map { "$it.txt" }.toTypedArray()),
                plan(*(1..33).map { depth -> (1..depth).joinToString("/") { "d" } + "/" }.toTypedArray()),
                plan(*(1..6).map { "$it.txt" }.toTypedArray()).let { it.copy(actions = it.actions.map { action ->
                    action.copy(remote = action.remote!!.copy(size = NativeSftpSync.MAX_FILE_BYTES))
                }) }, plan("bad\\name.txt"), plan("../"),
                plan("new.txt").let { it.copy(remoteRoot = "/../remote") },
                plan("new.txt").let { it.copy(actions = it.actions.map { action -> action.copy(remote = node("other.txt")) }) },
                plan("new.txt").let { it.copy(actions = it.actions.map { action ->
                    action.copy(remote = action.remote!!.copy(size = NativeSftpSync.MAX_FILE_BYTES + 1))
                }) })) {
                assertThrows(IllegalArgumentException::class.java) {
                    NativeSftpCopies.start(context, session, folders, root.uri, id, invalid)
                }
            }
            assertTrue(folders.children(root.uri, id).entries.isEmpty())
        }
    }

    @Test fun recursiveDirectoriesEmptyFilesAndUnicodeArePreserved() = runBlocking<Unit> {
        val names = arrayOf("tree/", "tree/empty/", "tree/deep/", "tree/deep/中文.txt", "tree/zero.txt")
        withFolder { root, id, _ ->
            Peer(names.toList()).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(*names)))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(5, state.copied)
                val tree = child(root.uri, id, "tree")
                assertTrue(folders.children(root.uri, child(root.uri, tree, "empty")).entries.isEmpty())
                assertEquals("", text(root.uri, tree, "zero.txt"))
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, child(root.uri, tree, "deep"), "中文.txt"))
                assertEquals(2, peer.created.get()); assertEquals(2, peer.deleted.get())
                assertFalse(state.incomplete || state.stagingRetained); peer.healthy()
            }
        }
    }

    @Test fun existingDirectoryAndChangedMembershipPreventAnyWrite() = runBlocking<Unit> {
        val names = arrayOf("tree/", "tree/new.txt")
        for (fault in listOf("existing", "added", "removed")) withFolder { root, id, parent ->
            if (fault == "existing") {
                val tree = DocumentsContract.createDocument(context.contentResolver, parent, DocumentsContract.Document.MIME_TYPE_DIR, "tree")!!
                context.contentResolver.openOutputStream(create(tree, "keep.txt"))!!.use { it.write("keep".toByteArray()) }
            }
            Peer(names.toList(), fault).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(*names)))
                assertEquals(fault, NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(0, peer.created.get())
                if (fault == "existing") assertEquals("keep", text(root.uri, child(root.uri, id, "tree"), "keep.txt"))
                else assertTrue(folders.children(root.uri, id).entries.isEmpty())
                peer.healthy()
            }
        }
    }

    @Test fun directoryChangesDuringCopyKeepCompletedItemsAndReportFailure() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            Peer(listOf("tree/", "tree/new.txt"), "added-after-fetch").use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("tree/", "tree/new.txt")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.FAILED, state.phase)
                assertEquals(2, state.copied)
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, child(root.uri, id, "tree"), "new.txt"))
                assertFalse(state.incomplete); assertEquals(1, peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun cancelNestedFileKeepsCreatedDirectoryAndRemovesPartialFile() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            Peer(listOf("tree/", "tree/new.txt"), "block-fetch").use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("tree/", "tree/new.txt")))
                assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                NativeSftpCopies.cancel(); peer.release.countDown()
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.STOPPED, state.phase)
                assertEquals(1, state.copied)
                assertTrue(folders.children(root.uri, child(root.uri, id, "tree")).entries.isEmpty())
                assertFalse(state.incomplete); assertEquals(1, peer.deleted.get())
            }
        }
    }

    @Test fun interruptedManualCopyBlocksScheduledWritesUntilOriginalScopeIsReviewed() = runBlocking<Unit> {
        when (InstrumentationRegistry.getArguments().getString("processKillPhase")) {
            "prepare" -> { prepareProcessInterruption(); return@runBlocking }
            "verify" -> { verifyProcessInterruption(); return@runBlocking }
            null -> Unit
            else -> error("Unknown process interruption phase")
        }
        withFolder { root, id, _ ->
            val rootId = DocumentsContract.getTreeDocumentId(root.uri)
            val trail = listOf(rootId, id)
            Peer(listOf("tree/", "tree/new.txt"), "block-fetch").use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                val task = NativeSftpScheduleRunner(context, folders).prepare(peer.session(), root.uri, trail,
                    comparison, 15, false)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                    comparison, localTrail = trail))
                assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                val recovery = NativeSftpRecovery(context)
                val pending = recovery.overlapping(root.uri, connection, "/remote", trail).single()
                assertEquals(NativeSftpCopies.state.value.operationId, pending.id)
                assertEquals(setOf("tree", "tree/new.txt"), pending.paths.toSet())
                assertThrows(IllegalStateException::class.java) {
                    recovery.acknowledge(listOf(pending), setOf(pending.id), root.uri, id, comparison, trail)
                }
                NativeSftpCopies.cancel()
                peer.release.countDown()
                assertEquals(NativeSftpCopies.Phase.STOPPED, finished().phase)
                assertTrue(folders.children(root.uri, child(root.uri, id, "tree")).entries.isEmpty())
                assertEquals(listOf(pending), NativeSftpRecovery(context).list().filter { it.id == pending.id })
                val staged = peer.created.get()
                val run = NativeSftpScheduleRunner.Run()
                try {
                    assertThrows(IllegalStateException::class.java) { runBlocking {
                        NativeSftpScheduleRunner(context).execute(peer.session(), task, run)
                    } }
                } finally { run.cancel(); run.resources.close() }
                assertEquals("Blocked schedule must not create another download", staged, peer.created.get())
                val fresh = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                NativeSftpRecovery(context).acknowledge(listOf(pending), setOf(pending.id),
                    root.uri, id, fresh, trail)
                NativeSftpRecovery(context).requireClear(root.uri, connection, "/remote", localTrail = trail)
                assertEquals(staged, peer.deleted.get())
            }
        }
    }

    private suspend fun prepareProcessInterruption() = coroutineScope {
        withFolder { root, id, parent ->
            val trail = listOf(DocumentsContract.getTreeDocumentId(root.uri), id)
            context.contentResolver.openOutputStream(create(parent, "keep.txt"))!!.use {
                it.write("original".toByteArray())
            }
            Peer(listOf("tree/", "tree/new.txt"), "kill-fetch").use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.DOWNLOAD)
                val runner = NativeSftpScheduleRunner(context, folders)
                val task = runner.prepare(peer.session(), root.uri, trail, comparison, 15, false)
                val store = NativeSftpSchedules(File(context.noBackupFilesDir, "$fixture-kill.json"))
                store.add(task)
                store.enable(task, true, System.currentTimeMillis())
                val claim = checkNotNull(store.claimDue(System.currentTimeMillis()))
                val run = NativeSftpScheduleRunner.Run()
                val copying = async(Dispatchers.IO) { runner.execute(peer.session(), claim, run) }
                try {
                    assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                    withTimeout(5000) { while (NativeSftpCopies.state.value.bytes != 2L) delay(20) }
                    val pending = NativeSftpRecovery(context).overlapping(root.uri, connection, "/remote", trail).single()
                    val directory = child(root.uri, id, "tree")
                    assertArrayEquals(body.copyOf(2), text(root.uri, directory, "new.txt").toByteArray())
                    assertEquals("original", text(root.uri, id, "keep.txt"))
                    File(context.noBackupFilesDir, "$fixture-kill.ready").writeText(JSONObject()
                        .put("pid", android.os.Process.myPid()).put("operation", pending.id)
                        .put("directory", id).toString())
                    withTimeout(60000) { awaitCancellation() }
                } finally {
                    run.cancel()
                    peer.release.countDown()
                    copying.cancelAndJoin()
                    run.resources.close()
                }
            }
        }
    }

    private suspend fun verifyProcessInterruption() {
        val root = folders.roots().single { it.name == fixture }
        val marker = JSONObject(File(context.noBackupFilesDir, "$fixture-kill.ready").readText())
        assertNotEquals(marker.getInt("pid"), android.os.Process.myPid())
        assertFalse(NativeSftpCopies.state.value.active)
        val recovery = NativeSftpRecovery(context)
        val pending = recovery.list().single { it.root == root.uri && it.id == marker.getString("operation") }
        assertEquals(connection, pending.connection)
        assertEquals(marker.getString("directory"), pending.directory)
        assertEquals(listOf("tree", "tree/new.txt"), pending.paths)
        val trail = checkNotNull(pending.localTrail)
        val id = pending.directory
        val store = NativeSftpSchedules(File(context.noBackupFilesDir, "$fixture-kill.json"))
        assertEquals(NativeSftpSchedules.Result.RUNNING, store.list().single().result)
        store.recoverInterrupted()
        val task = store.list().single()
        assertEquals(NativeSftpSchedules.Result.INTERRUPTED, task.result)
        assertFalse(task.enabled)
        assertNull(store.claimDue(System.currentTimeMillis() + 60 * 60 * 1000))
        assertEquals(id, NativeSftpSchedules.resolve(folders, task))
        Peer(listOf("tree/", "tree/new.txt", "later.txt")).use { peer ->
            val directory = child(root.uri, id, "tree")
            assertArrayEquals(body.copyOf(2), text(root.uri, directory, "new.txt").toByteArray())
            assertEquals("original", text(root.uri, id, "keep.txt"))
            val run = NativeSftpScheduleRunner.Run()
            try {
                assertThrows(IllegalStateException::class.java) { runBlocking {
                    NativeSftpScheduleRunner(context).execute(peer.session(), task, run)
                } }
            } finally { run.cancel(); run.resources.close() }
            val fresh = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                "/remote", NativeSftpSync.Mode.DOWNLOAD)
            assertEquals(listOf("later.txt"), NativeSftpCopies.candidates(fresh).map { it.relative })
            assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, fresh, localTrail = trail))
            assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
            assertEquals(0, peer.created.get())
            assertEquals(listOf(pending), recovery.overlapping(root.uri, connection, "/remote", trail))
            recovery.acknowledge(listOf(pending), setOf(pending.id), root.uri, id, fresh, trail)
            recovery.requireClear(root.uri, connection, "/remote", localTrail = trail)
            assertArrayEquals(body.copyOf(2), text(root.uri, directory, "new.txt").toByteArray())
            assertEquals("original", text(root.uri, id, "keep.txt"))
            assertFalse(folders.children(root.uri, id).entries.any { it.name == "later.txt" })
            peer.healthy()
        }
    }

    @Test fun directoryCreatedAfterComparisonIsNeverMergedOrRemoved() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            Peer(listOf("tree/", "tree/new.txt"), onList = { path, count ->
                if (path.isEmpty() && count == 2) {
                    val tree = DocumentsContract.createDocument(context.contentResolver, parent,
                        DocumentsContract.Document.MIME_TYPE_DIR, "tree")!!
                    context.contentResolver.openOutputStream(create(tree, "keep.txt"))!!.use { it.write("keep".toByteArray()) }
                }
            }).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("tree/", "tree/new.txt")))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals("keep", text(root.uri, child(root.uri, id, "tree"), "keep.txt"))
                assertEquals(0, peer.created.get()); peer.healthy()
            }
        }
    }

    @Test fun conflictDownloadPreservesFilesAndCopiesCompleteTypeCollisionBranch() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            context.contentResolver.openOutputStream(create(parent, "tree"))!!.use { it.write("keep".toByteArray()) }
            context.contentResolver.openOutputStream(create(parent, "unselected.txt"))!!.use { it.write("local".toByteArray()) }
            Peer(listOf("tree/", "tree/empty/", "tree/new.txt", "tree/zero.txt", "unselected.txt")).use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                assertEquals(NativeSftpSync.Reason.TYPE_COLLISION, comparison.actions.single { it.relative == "tree" }.reason)
                assertEquals(5, NativeSftpCopies.conflictCandidates(comparison, false).size)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    selection = NativeSftpCopies.Selection.CONFLICT_COPIES, requestedPaths = setOf("tree")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(4, state.copied); assertFalse(state.incomplete || state.stagingRetained)
                assertEquals("keep", text(root.uri, id, "tree"))
                assertEquals("local", text(root.uri, id, "unselected.txt"))
                assertEquals(listOf("tree"), folders.children(root.uri,
                    child(root.uri, id, state.conflictDirectory)).entries.map { it.name })
                val copy = child(root.uri, child(root.uri, id, state.conflictDirectory), "tree")
                assertEquals(String(body, Charsets.UTF_8), text(root.uri, copy, "new.txt"))
                assertEquals("", text(root.uri, copy, "zero.txt"))
                assertTrue(folders.children(root.uri, child(root.uri, copy, "empty")).entries.isEmpty())
                assertEquals(peer.created.get(), peer.deleted.get()); peer.healthy()
            }
        }
    }

    @Test fun conflictDownloadRejectsStaleMembershipBeforeCreatingDirectory() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "tree")
            val names = mutableListOf("tree/", "tree/new.txt")
            Peer(names).use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                names.add("tree/late.txt")
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    selection = NativeSftpCopies.Selection.CONFLICT_COPIES))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(listOf("tree"), folders.children(root.uri, id).entries.map { it.name })
                assertEquals(0, peer.created.get()); peer.healthy()
            }
        }
    }

    @Test fun conflictDownloadCancellationKeepsOriginalAndReportsPartialDirectory() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            context.contentResolver.openOutputStream(create(parent, "new.txt"))!!.use { it.write("keep".toByteArray()) }
            Peer(fault = "block-fetch").use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    selection = NativeSftpCopies.Selection.CONFLICT_COPIES))
                assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                NativeSftpCopies.cancel(); peer.release.countDown()
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.STOPPED, state.phase)
                assertTrue(state.incomplete)
                assertEquals("keep", text(root.uri, id, "new.txt"))
                assertTrue(folders.children(root.uri, child(root.uri, id, state.conflictDirectory)).entries.isEmpty())
                assertEquals(peer.created.get(), peer.deleted.get())
            }
        }
    }

    @Test fun conflictDirectoryRaceKeepsPreexistingDirectory() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "new.txt")
            Peer(onList = { path, count ->
                if (path.isEmpty() && count == 2) {
                    val existing = DocumentsContract.createDocument(context.contentResolver, parent,
                        DocumentsContract.Document.MIME_TYPE_DIR, NativeSftpCopies.state.value.conflictDirectory)!!
                    context.contentResolver.openOutputStream(create(existing, "keep.txt"))!!.use { it.write("keep".toByteArray()) }
                }
            }).use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    selection = NativeSftpCopies.Selection.CONFLICT_COPIES))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.FAILED, state.phase)
                assertEquals("keep", text(root.uri, child(root.uri, id, state.conflictDirectory), "keep.txt"))
                assertEquals(0, peer.created.get()); peer.healthy()
            }
        }
    }

    @Test fun conflictSelectionIncludesUnchangedChildrenAndRespectsDirectionAndLimits() {
        val source = mapOf("tree" to node("tree/"), "tree/changed.txt" to node("tree/changed.txt"),
            "tree/unchanged.txt" to node("tree/unchanged.txt"), "tree/empty" to node("tree/empty/"))
        val local = mapOf("tree" to NativeSftpSync.Node("dir", null, true, null, null),
            "tree/changed.txt" to NativeSftpSync.Node("file", null, false, 1, 100))
        val comparison = NativeSftpSync.Plan(connection, local.size, source.size,
            NativeSftpSync.plan(local, source, NativeSftpSync.Mode.BIDIRECTIONAL), "/remote", local, source)
        assertEquals(source.keys, NativeSftpCopies.conflictCandidates(comparison, false).map { it.relative }.toSet())
        assertEquals(source.keys, NativeSftpCopies.selectedActions(comparison, false,
            NativeSftpCopies.Selection.CONFLICT_COPIES, setOf("tree")).map { it.relative }.toSet())
        for (paths in listOf(emptySet(), setOf("tree/changed.txt"), setOf("../tree"), setOf("Tree"), setOf("unknown")))
            assertThrows(IllegalArgumentException::class.java) {
                NativeSftpCopies.selectedActions(comparison, false, NativeSftpCopies.Selection.CONFLICT_COPIES, paths)
            }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpCopies.selectedActions(comparison.copy(actions = emptyList()), false,
                NativeSftpCopies.Selection.CONFLICT_COPIES, setOf("tree"))
        }
        assertTrue(NativeSftpCopies.conflictCandidates(comparison.copy(mode = NativeSftpSync.Mode.UPLOAD), false).isEmpty())
        assertTrue(NativeSftpCopies.conflictCandidates(comparison.copy(localEntries = emptyMap()), false).isEmpty())
        assertTrue(NativeSftpCopies.conflictCandidates(comparison.copy(remoteEntries = source +
            ("tree/unknown" to node("tree/unknown").copy(size = null))), false).isEmpty())
        assertTrue(NativeSftpCopies.conflictCandidates(comparison.copy(remoteEntries = source +
            ("tree/missing/child" to node("tree/missing/child"))), false).isEmpty())
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpCopies.start(context, RuntimeSession("http://127.0.0.1:1", "fixture-cookie"), folders, Uri.EMPTY, "x",
                comparison.copy(remoteEntries = source + ("tree/../escape" to node("tree/../escape"))),
                selection = NativeSftpCopies.Selection.CONFLICT_COPIES)
        }
    }

    @Test fun zWriteRevocationDuringStagingPreventsDocumentCreation() = runBlocking<Unit> {
        val root = folders.roots().single { it.name == fixture }
        val id = DocumentsContract.getTreeDocumentId(root.uri)
        Peer(fault = "block-stage").use { peer ->
            assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan("new.txt")))
            assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
            context.contentResolver.releasePersistableUriPermission(root.uri, android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            val state = finished()
            assertEquals(NativeSftpCopies.Phase.FAILED, state.phase)
            assertFalse(folders.children(root.uri, id).entries.any { it.name == "new.txt" })
            assertEquals(1, peer.deleted.get()); peer.healthy()
        }
    }
}
