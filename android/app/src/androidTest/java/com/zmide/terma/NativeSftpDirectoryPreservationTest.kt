package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger

/** Production protected deletion with real SAF directories and a strict loopback subtree-rename peer. */
class NativeSftpDirectoryPreservationTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folders = NativeFolders(context)
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester")
    private val body = "Directory 中文\n".toByteArray()
    private val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }

    private fun create(parent: Uri, name: String, contents: ByteArray? = null): Uri {
        val uri = checkNotNull(DocumentsContract.createDocument(context.contentResolver, parent,
            if (contents == null) DocumentsContract.Document.MIME_TYPE_DIR else "application/octet-stream", name))
        contents?.let { context.contentResolver.openOutputStream(uri)!!.use { output -> output.write(it) } }
        return uri
    }

    private inner class Peer(val fault: String) : java.io.Closeable {
        val entries = linkedMapOf<String, ByteArray?>()
        val renamed = AtomicInteger()
        val downloaded = AtomicInteger()
        val cleaned = AtomicInteger()
        var onHash: (() -> Unit)? = null
        var treePath = "/remote/tree"
        var linked = false
        private val tasks = linkedMapOf<String, JSONObject>()
        private val http = HttpFixture { socket ->
            val request = HttpFixture.readRequest(socket)
            assertEquals("fixture-cookie", request.headers["cookie"])
            val path = checkNotNull(request.uri.path)
            fun json() = JSONObject(String(request.body))
            var code = 200
            var data: Any = JSONObject()
            when {
                path == "/api/startup-status" -> assertEquals("GET", request.method)
                path == "/api/connections" -> data = JSONArray().put(JSONObject().put("id", 7)
                    .put("name", "Fixture").put("ssh_host", "example.test").put("ssh_port", 22).put("ssh_user", "tester"))
                path.endsWith("/resolve-directory") -> data = JSONObject().put("path", "/remote")
                path == "/api/connections/7/sftp" -> {
                    val parent = request.uri.getQueryParameter("path")!!
                    val prefix = "$parent/"
                    data = JSONObject().put("path", parent).put("page", 1).put("total_pages", 1)
                        .put("entries", JSONArray(entries.filterKeys { it.startsWith(prefix) && '/' !in it.removePrefix(prefix) }
                            .map { (name, content) -> JSONObject().put("name", name.removePrefix(prefix))
                                .put("type", if (content == null) "dir" else "file").put("size", content?.size ?: 0)
                                .put("mtime", 1700000000L).put("is_symlink", linked && name.endsWith("/文件.txt")) }))
                }
                path.endsWith("/download") -> {
                    assertEquals("POST", request.method)
                    val remote = json().getString("path")
                    val bytes = checkNotNull(entries[remote])
                    val id = UUID.randomUUID().toString()
                    val task = JSONObject().put("id", id).put("type", "download").put("connection_id", 7)
                        .put("remote_path", remote).put("size", bytes.size).put("transferred", bytes.size).put("status", "done")
                    tasks[id] = task
                    downloaded.incrementAndGet()
                    data = JSONObject().put("id", id); code = 202
                    onHash?.invoke()
                }
                path == "/api/sftp/jobs" -> data = JSONArray(tasks.values.toList())
                path.endsWith("/fetch") -> {
                    val task = tasks.getValue(path.split('/')[4])
                    data = checkNotNull(entries[task.getString("remote_path")])
                }
                path.endsWith("/cancel") -> assertEquals("POST", request.method)
                path.startsWith("/api/sftp/jobs/") -> {
                    assertEquals("DELETE", request.method)
                    checkNotNull(tasks.remove(path.substringAfterLast('/')))
                    cleaned.incrementAndGet()
                }
                path.endsWith("/rename") -> {
                    assertEquals("POST", request.method)
                    val from = json().getString("from")
                    val to = json().getString("to")
                    assertEquals(treePath, from)
                    assertTrue(NativeFolderReplacement.isBackup(to.substringAfterLast('/')))
                    renamed.incrementAndGet()
                    if (fault == "race") entries[to] = null
                    if (entries.containsKey(to)) code = 409
                    else {
                        val moving = entries.filterKeys { it == from || it.startsWith("$from/") }
                        check(moving.containsKey(from) && moving[from] == null)
                        moving.forEach { (name, content) -> entries.remove(name); entries[to + name.removePrefix(from)] = content }
                        data = JSONObject().put("ok", true)
                        if (fault == "ack") code = 500
                        if (fault == "cancel") {
                            NativeSftpCopies.cancel()
                            // Cancellation deliberately closes the request socket.
                            // Do not race a response write against that owned close.
                            return@HttpFixture
                        }
                        if (fault == "backup-change") entries["$to/文件.txt"] = body.copyOf().also { it[0] = 'X'.code.toByte() }
                    }
                }
                else -> error("Unexpected directory preservation request: $path")
            }
            val output = if (data is ByteArray) data else data.toString().toByteArray()
            socket.getOutputStream().apply {
                write("HTTP/1.0 $code Result\r\nContent-Length: ${output.size}\r\n\r\n".toByteArray())
                write(output); flush()
            }
        }
        fun session() = http.session()
        fun healthy() { assertTrue(tasks.isEmpty()); assertEquals(downloaded.get(), cleaned.get()); http.assertHealthy() }
        override fun close() = http.close()
    }

    private suspend fun withTree(upload: Boolean, fault: String = "", empty: Boolean = false, nested: Boolean = false,
        trackedKeepCount: Int = 0,
        block: suspend (NativeFolders.Root, String, Uri, Peer, NativeSftpBaseline, NativeSftpBaseline.Comparison) -> Unit) {
        val root = folders.roots().single { it.name == fixture }
        val parent = create(folders.destination(root.uri, DocumentsContract.getTreeDocumentId(root.uri)),
            "directory-" + UUID.randomUUID())
        val id = DocumentsContract.getDocumentId(parent)
        val storage = File(context.noBackupFilesDir, "directory-baseline-" + UUID.randomUUID())
        try {
            folders.children(root.uri, DocumentsContract.getTreeDocumentId(root.uri))
            val shared = if (nested) create(parent, "shared") else parent
            val relative = if (nested) "shared/tree" else "tree"
            val tree = create(shared, "tree")
            if (!empty) {
                create(tree, "empty")
                create(tree, "zero.txt", byteArrayOf())
                create(tree, "文件.txt", body)
            }
            create(parent, "keep.txt", "unrelated".toByteArray())
            repeat(trackedKeepCount) { create(parent, "tracked-$it.txt", body) }
            Peer(fault).use { peer ->
                if (trackedKeepCount > 0) {
                    peer.entries["/remote/keep.txt"] = "unrelated".toByteArray()
                    repeat(trackedKeepCount) { peer.entries["/remote/tracked-$it.txt"] = body }
                }
                peer.treePath = "/remote/$relative"
                if (nested) peer.entries["/remote/shared"] = null
                peer.entries[peer.treePath] = null
                if (!empty) {
                    peer.entries["${peer.treePath}/empty"] = null
                    peer.entries["${peer.treePath}/zero.txt"] = byteArrayOf()
                    peer.entries["${peer.treePath}/文件.txt"] = body
                }
                val store = NativeSftpBaseline(storage)
                val original = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, verifyContents = trackedKeepCount > 0)
                val identity = NativeSftpBaseline.identity(connection, listOf(connection))
                val key = NativeSftpBaseline.key(root.uri, id, "/remote", original.mode, identity)
                val record = if (trackedKeepCount > 0) NativeSftpBaseline.record(original, key)
                    else NativeSftpBaseline.Record(key, System.currentTimeMillis(), original.localEntries
                    .filterKeys { it == "shared" || it == relative || it.startsWith("$relative/") }.mapValues { (path, node) ->
                        NativeSftpBaseline.Entry(node.directory, if (node.directory) null else with(NativeSftpContent) {
                            java.security.MessageDigest.getInstance("SHA-256")
                                .digest(if (path.endsWith("zero.txt")) byteArrayOf() else body).toHex()
                        })
                    })
                store.save(record)
                if (upload) assertTrue(DocumentsContract.deleteDocument(context.contentResolver, tree))
                else peer.entries.keys.filter { it == peer.treePath || it.startsWith("${peer.treePath}/") }
                    .toList().forEach(peer.entries::remove)
                val current = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, verifyContents = trackedKeepCount > 0)
                val preview = store.snapshot(current, root.uri, id, identity).comparison
                block(root, id, parent, peer, store, preview)
                peer.healthy()
                val keep = folders.children(root.uri, id).entries.single { it.name == "keep.txt" }
                assertEquals("unrelated", folders.openFile(root.uri, keep.id).second.use { String(it.readBytes()) })
            }
        } finally {
            NativeSftpCopies.cancelAndWait()
            val recovery = NativeSftpRecovery(context)
            recovery.list().filter { it.root == root.uri && it.directory == id && it.connection == connection }
                .forEach(recovery::complete)
            if (storage.exists()) assertTrue(storage.deleteRecursively())
            assertTrue(DocumentsContract.deleteDocument(context.contentResolver, parent))
        }
    }

    private suspend fun execute(root: NativeFolders.Root, id: String, peer: Peer,
        store: NativeSftpBaseline, preview: NativeSftpBaseline.Comparison, upload: Boolean,
        relative: String = "tree"): NativeSftpCopies.State {
        assertEquals(listOf(relative), NativeSftpDeletions.selected(preview.plan, preview, upload, null).map { it.relative })
        assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, preview.plan,
            upload, NativeSftpCopies.Selection.PROTECTED_DELETIONS, requestedPaths = setOf(relative),
            baselineSnapshot = store.snapshot(preview), baselineStore = store))
        return withTimeout(20000) { NativeSftpCopies.state.first { !it.active }
            .also { NativeSftpCopies.cancelAndWait() } }
    }

    @Test fun completeOrEmptyTreesKeepOneRecoverableBackupInEitherDirection() = runBlocking<Unit> {
        for (upload in listOf(false, true)) for (empty in listOf(false, true)) withTree(upload, empty = empty) {
                root, id, _, peer, store, preview ->
            val result = execute(root, id, peer, store, preview, upload)
            assertEquals(NativeSftpCopies.Phase.COMPLETE, result.phase)
            assertFalse(result.incomplete)
            assertEquals(1, result.copied)
            assertTrue(NativeFolderReplacement.isBackup(result.backupPath))
            if (upload) {
                assertFalse(peer.entries.containsKey("/remote/tree"))
                assertTrue(peer.entries.containsKey("/remote/${result.backupPath}"))
                if (!empty) {
                    assertArrayEquals(body, peer.entries["/remote/${result.backupPath}/文件.txt"])
                    assertArrayEquals(byteArrayOf(), peer.entries["/remote/${result.backupPath}/zero.txt"])
                    assertTrue(peer.entries.containsKey("/remote/${result.backupPath}/empty"))
                }
            } else {
                val listed = folders.children(root.uri, id).entries
                assertFalse(listed.any { it.name == "tree" })
                val backup = listed.single { it.name == result.backupPath && it.directory }
                val contents = NativeSftpSync.scanLocal(folders, root.uri, backup.id, includeExcluded = true)
                assertEquals(if (empty) emptySet() else setOf("empty", "zero.txt", "文件.txt"), contents.keys)
                if (!empty) assertArrayEquals(body,
                    folders.openFile(root.uri, contents.getValue("文件.txt").id!!).second.use { it.readBytes() })
            }
            assertTrue(NativeSftpRecovery(context).list().none { it.root == root.uri && it.directory == id })
        }
    }

    @Test fun changedNewExcludedOrReappearedChildrenNeverRenameTheTree() = runBlocking<Unit> {
        for (upload in listOf(false, true)) for (fault in listOf("new", "missing", "content", "excluded", "reappeared")) {
            withTree(upload) { root, id, parent, peer, store, preview ->
                val changed = body.copyOf().also { it[0] = 'X'.code.toByte() }
                if (fault == "reappeared") {
                    if (upload) create(parent, "tree") else peer.entries["/remote/tree"] = null
                } else if (upload) when (fault) {
                    "new" -> peer.entries["/remote/tree/new.txt"] = body
                    "missing" -> peer.entries.remove("/remote/tree/empty")
                    "content" -> peer.entries["/remote/tree/文件.txt"] = changed
                    "excluded" -> peer.entries["/remote/tree/Terma-original-${UUID.randomUUID()}"] = body
                } else {
                    val tree = folders.children(root.uri, id).entries.single { it.name == "tree" }
                    val uri = folders.destination(root.uri, tree.id)
                    when (fault) {
                        "new" -> create(uri, "new.txt", body)
                        "excluded" -> create(uri, "Terma-original-${UUID.randomUUID()}", body)
                        "missing" -> {
                            val child = folders.children(root.uri, tree.id).entries.single { it.name == "empty" }
                            assertTrue(DocumentsContract.deleteDocument(context.contentResolver,
                                DocumentsContract.buildDocumentUriUsingTree(root.uri, child.id)))
                        }
                        "content" -> {
                            val child = folders.children(root.uri, tree.id).entries.single { it.name == "文件.txt" }
                            context.contentResolver.openOutputStream(
                                DocumentsContract.buildDocumentUriUsingTree(root.uri, child.id), "wt")!!.use { it.write(changed) }
                        }
                    }
                }
                val result = execute(root, id, peer, store, preview, upload)
                assertEquals("$upload:$fault", NativeSftpCopies.Phase.FAILED, result.phase)
                assertFalse(result.incomplete)
                assertTrue(result.backupPath.isEmpty())
                assertEquals(0, peer.renamed.get())
                if (upload) assertTrue(peer.entries.containsKey("/remote/tree"))
                else assertTrue(folders.children(root.uri, id).entries.any { it.name == "tree" })
            }
        }
    }

    @Test fun renameFailureCancellationAndChangedBackupNeverDiscardContents() = runBlocking<Unit> {
        for (fault in listOf("race", "ack", "cancel", "backup-change")) withTree(true, fault) {
                root, id, _, peer, store, preview ->
            val result = execute(root, id, peer, store, preview, true)
            assertEquals(if (fault == "cancel") NativeSftpCopies.Phase.STOPPED else NativeSftpCopies.Phase.FAILED, result.phase)
            assertTrue(result.incomplete)
            assertEquals(1, peer.renamed.get())
            val base = if (fault == "race") "/remote/tree" else "/remote/${result.backupPath}"
            assertTrue(peer.entries.containsKey("$base/empty"))
            assertArrayEquals(byteArrayOf(), peer.entries["$base/zero.txt"])
            assertArrayEquals(if (fault == "backup-change") body.copyOf().also { it[0] = 'X'.code.toByte() } else body,
                peer.entries["$base/文件.txt"])
            assertEquals(1, NativeSftpRecovery(context).list().count { it.root == root.uri && it.directory == id })
        }
    }

    @Test fun sharedParentsKeepTheirIdentityWhileOnlyTheMissingBranchIsPreserved() = runBlocking<Unit> {
        for (upload in listOf(false, true)) withTree(upload, nested = true) { root, id, _, peer, store, preview ->
            val parent = folders.children(root.uri, id).entries.single { it.name == "shared" }
            val result = execute(root, id, peer, store, preview, upload, relative = "shared/tree")
            assertEquals(NativeSftpCopies.Phase.COMPLETE, result.phase)
            assertEquals(parent.id, folders.children(root.uri, id).entries.single { it.name == "shared" }.id)
            assertTrue(result.backupPath.startsWith("shared/Terma-original-"))
            assertFalse(peer.entries.containsKey("/remote/shared/tree"))
            if (upload) assertArrayEquals(body, peer.entries["/remote/${result.backupPath}/文件.txt"])
            else {
                val backup = folders.children(root.uri, parent.id).entries.single()
                assertEquals(result.backupPath.substringAfterLast('/'), backup.name)
                val contents = NativeSftpSync.scanLocal(folders, root.uri, backup.id, includeExcluded = true)
                assertArrayEquals(body, folders.openFile(root.uri, contents.getValue("文件.txt").id!!).second.use { it.readBytes() })
            }
        }
    }

    @Test fun lateNewChildOrRemoteLinkFailsBeforeAnyRename() = runBlocking<Unit> {
        for (linked in listOf(false, true)) withTree(true) { root, id, _, peer, store, preview ->
            if (linked) peer.linked = true else peer.onHash = {
                peer.entries["/remote/tree/late.txt"] = body
            }
            val result = execute(root, id, peer, store, preview, true)
            assertEquals(NativeSftpCopies.Phase.FAILED, result.phase)
            assertEquals(0, peer.renamed.get())
            assertTrue(peer.entries.containsKey("/remote/tree"))
            assertFalse(result.incomplete)
        }
    }

    @Test fun scheduledDirectoryPreservationNeedsItsOwnGrantAndDoesNotReplayTheBackup() = runBlocking<Unit> {
        for (upload in listOf(false, true)) withTree(upload, trackedKeepCount = 20) {
                root, id, _, peer, store, preview ->
            val runner = NativeSftpScheduleRunner(context, folders, store)
            val task = runner.prepare(peer.session(), root.uri,
                listOf(DocumentsContract.getTreeDocumentId(root.uri), id), preview.plan, 15, true,
                deleteRemote = upload, deleteDevice = !upload, deleteDirectories = true)
            suspend fun run(value: NativeSftpSchedules.Task): Throwable? {
                val run = NativeSftpScheduleRunner.Run()
                return try { runCatching { runner.execute(peer.session(), value, run) }.exceptionOrNull() }
                finally { run.cancel(); run.resources.close() }
            }
            assertNotNull(run(task.copy(deleteDirectories = false)))
            assertEquals(0, peer.renamed.get())
            assertNull(run(task))
            val result = NativeSftpCopies.state.value
            assertEquals(NativeSftpCopies.Phase.COMPLETE, result.phase)
            assertFalse(result.incomplete)
            assertTrue(NativeFolderReplacement.isBackup(result.backupPath))
            assertNull(run(task))
            if (upload) {
                assertEquals(1, peer.renamed.get())
                assertFalse(peer.entries.containsKey("/remote/tree"))
                assertArrayEquals(body, peer.entries["/remote/${result.backupPath}/文件.txt"])
                assertTrue(peer.entries.containsKey("/remote/${result.backupPath}/empty"))
            } else {
                val listed = folders.children(root.uri, id).entries
                assertFalse(listed.any { it.name == "tree" })
                assertEquals(1, listed.count { NativeFolderReplacement.isBackup(it.name) })
                val backup = listed.single { it.name == result.backupPath }
                val contents = NativeSftpSync.scanLocal(folders, root.uri, backup.id, includeExcluded = true)
                assertArrayEquals(body, folders.openFile(root.uri, contents.getValue("文件.txt").id!!).second.use { it.readBytes() })
                assertTrue(contents.getValue("empty").directory)
            }
        }
    }

    @Test fun scheduledDirectoryFailuresPauseWithoutStartingFurtherWork() = runBlocking<Unit> {
        for (fault in listOf("limit", "ack", "cancel", "changed")) withTree(true,
            fault = if (fault == "ack") "ack" else "", trackedKeepCount = if (fault == "limit") 0 else 20) {
                root, id, _, peer, baseline, preview ->
            val runner = NativeSftpScheduleRunner(context, folders, baseline)
            val prepared = if (fault == "limit") {
                NativeSftpSchedules.Task(UUID.randomUUID().toString(), "Fixture", root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), connection,
                    NativeSftpSchedules.identity(connection, listOf(connection)), "/remote", preview.plan.mode,
                    15, true, false, 1, deleteRemote = true, deleteDirectories = true)
            } else runner.prepare(peer.session(), root.uri,
                listOf(DocumentsContract.getTreeDocumentId(root.uri), id), preview.plan, 15, true,
                deleteRemote = true, deleteDirectories = true)
            if (fault == "changed") peer.onHash = {
                peer.entries["/remote/tree/文件.txt"] = body.copyOf().also { it[0] = 'X'.code.toByte() }
            }
            val file = File(context.noBackupFilesDir, "$fixture-directory-${UUID.randomUUID()}.json")
            try {
                val schedules = NativeSftpSchedules(file)
                schedules.add(prepared)
                schedules.enable(prepared, true, 1000)
                val claimed = checkNotNull(schedules.claimDue(1000))
                val run = NativeSftpScheduleRunner.Run()
                if (fault == "cancel") run.cancel()
                val failure = try { runCatching { runner.execute(peer.session(), claimed, run) }.exceptionOrNull() }
                    finally { run.cancel(); run.resources.close() }
                assertNotNull(failure)
                assertTrue(schedules.finish(claimed, false, 2000))
                assertFalse(schedules.list().single().enabled)
                assertEquals(NativeSftpSchedules.Result.ATTENTION, schedules.list().single().result)
                assertNull(schedules.claimDue(Long.MAX_VALUE - 1))
                assertEquals(if (fault == "ack") 1 else 0, peer.renamed.get())
                assertTrue(peer.entries.keys.any { it.endsWith("/文件.txt") })
                assertTrue(peer.entries.keys.any { it.endsWith("/empty") })
            } finally {
                listOf("", ".bak", ".new").forEach { suffix ->
                    val item = File(file.path + suffix); assertTrue(!item.exists() || item.delete())
                }
            }
        }
    }
}
