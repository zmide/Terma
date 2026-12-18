package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.FixMethodOrder
import org.junit.runners.MethodSorters
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Reads an actual user-authorized SAF tree through the production comparison service. */
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class NativeSftpSyncCompareTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val folders = NativeFolders(context)
    private val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "fixture")

    private suspend fun withFolder(block: suspend (NativeFolders.Root, String, Uri) -> Unit) {
        val root = folders.roots().single { it.name == fixture }
        val rootId = DocumentsContract.getTreeDocumentId(root.uri)
        val parent = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
            folders.destination(root.uri, rootId), DocumentsContract.Document.MIME_TYPE_DIR, "sync-" + UUID.randomUUID()))
        try {
            val id = DocumentsContract.getDocumentId(parent)
            folders.children(root.uri, rootId)
            block(root, id, parent)
        } finally { assertTrue(DocumentsContract.deleteDocument(context.contentResolver, parent)) }
    }

    private fun create(parent: Uri, name: String, directory: Boolean = false): Uri = checkNotNull(
        DocumentsContract.createDocument(context.contentResolver, parent,
            if (directory) DocumentsContract.Document.MIME_TYPE_DIR else "application/octet-stream", name))

    private fun row(name: String, type: String = "file", size: Long = 0) = JSONObject()
        .put("name", name).put("type", type).put("size", size).put("mtime", 1700000000L)
    private fun listing(path: String, page: Int = 1, pages: Int = 1, entries: List<JSONObject> = emptyList()) =
        JSONObject().put("path", path).put("page", page).put("total_pages", pages).put("entries", JSONArray(entries))

    private fun server(handler: (Uri) -> Pair<Int, String>) = HttpFixture { socket ->
        val reader = socket.getInputStream().bufferedReader()
        val first = checkNotNull(reader.readLine()).split(' ')
        assertEquals("GET", first[0])
        val headers = mutableListOf<String>()
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            require(headers.size < 100)
            headers.add(line)
        }
        assertTrue(headers.any { it == "Cookie: fixture-cookie" })
        val uri = Uri.parse(first[1])
        val response = when (uri.path) {
            "/api/startup-status" -> 200 to "{}"
            "/api/connections" -> 200 to JSONArray(listOf(JSONObject().put("id", connection.id)
                .put("name", connection.name).put("ssh_host", connection.host).put("ssh_port", connection.port)
                .put("ssh_user", connection.user).put("ssh_password", "synthetic-secret"))).toString()
            else -> handler(uri)
        }
        val bytes = response.second.toByteArray(Charsets.UTF_8)
        socket.getOutputStream().apply {
            write("HTTP/1.0 ${response.first} Result\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\n\r\n".toByteArray())
            write(bytes); flush()
        }
    }

    @Test fun actualTreeAndPaginatedRemoteComparisonDoNotWrite() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val local = create(parent, "local 中文.txt")
            context.contentResolver.openOutputStream(local)!!.use { it.write("local copy".toByteArray()) }
            create(parent, ".git", true).also { create(it, "ignored.txt") }
            create(parent, "Terma-conflicts-${UUID.randomUUID()}", true).also { create(it, "copy.txt") }
            val nested = create(parent, "nested", true)
            create(nested, "zero.txt")
            server { uri ->
                when {
                    uri.path!!.endsWith("resolve-directory") -> {
                        assertEquals("/remote 中文", uri.getQueryParameter("path"))
                        200 to JSONObject().put("path", "/remote 中文").toString()
                    }
                    else -> {
                        assertEquals("200", uri.getQueryParameter("page_size"))
                        val path = uri.getQueryParameter("path")!!
                        val page = uri.getQueryParameter("page")!!.toInt()
                        assertEquals(if (page == 1) "1" else "0", uri.getQueryParameter("refresh"))
                        val body = if (path == "/remote 中文") {
                            if (page == 1) listing(path, 1, 2, (1..200).map { row("remote-$it.txt") })
                            else listing(path, 2, 2, listOf(row("nested", "dir"),
                                row("Terma-conflicts-${UUID.randomUUID()}", "dir")))
                        } else {
                            assertEquals("/remote 中文/nested", path)
                            listing(path, entries = listOf(row("remote-child.txt")))
                        }
                        200 to body.toString()
                    }
                }
            }.use { peer ->
                assertEquals(listOf(connection), NativeSftpSync.connections(peer.session()))
                val plan = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote 中文", NativeSftpSync.Mode.BIDIRECTIONAL)
                assertEquals(3, plan.localCount)
                assertEquals(202, plan.remoteCount)
                assertEquals(NativeSftpSync.ActionType.UPLOAD, plan.actions.single { it.relative == "local 中文.txt" }.type)
                assertTrue(plan.actions.any { it.relative == "nested/remote-child.txt" })
                assertFalse(plan.actions.any { it.relative.startsWith(".git") })
                assertEquals("local copy", context.contentResolver.openInputStream(local)!!.reader().use { it.readText() })
                assertEquals(4, folders.children(root.uri, id).entries.size)
                peer.assertHealthy()
            }
        }
    }

    @Test fun malformedRemoteEntriesAndRedirectAreRejected() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            val invalid = listOf(
                listing("/remote", entries = listOf(row("../escape"))),
                listing("/remote", entries = listOf(row("bad\nname.txt"))),
                listing("/remote", entries = listOf(row("link").put("is_symlink", true))),
                listing("/remote", entries = listOf(row("same"), row("same"))),
                listing("/elsewhere"), listing("/remote", pages = 6),
                listing("/remote", entries = listOf(row("huge", size = NativeSftpSync.MAX_FILE_BYTES + 1)))
            )
            for (bad in invalid) server { uri ->
                200 to (if (uri.path!!.endsWith("resolve-directory")) "{\"path\":\"/remote\"}" else bad.toString())
            }.use { peer ->
                assertThrows(IllegalArgumentException::class.java) {
                    runBlocking { NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL) }
                }
                peer.assertHealthy()
            }
            HttpFixture { socket ->
                socket.getInputStream().bufferedReader().apply {
                    while (!readLine().isNullOrEmpty()) { /* Consume the request headers. */ }
                }
                socket.getOutputStream().apply {
                    write("HTTP/1.0 302 Found\r\nLocation: http://example.test/\r\nContent-Length: 0\r\n\r\n".toByteArray()); flush()
                }
            }.use { peer ->
                assertThrows(IllegalStateException::class.java) { runBlocking { NativeSftpSync.connections(peer.session()) } }
                assertEquals(1, peer.requests.get())
                peer.assertHealthy()
            }
            assertTrue(folders.children(root.uri, id).entries.isEmpty())
        }
    }

    @Test fun zLocalBoundaryAndPermissionRevocationAreEnforced() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "bad\nname.txt")
            val entry = folders.children(root.uri, id).entries.single()
            server { uri -> 200 to if (uri.path!!.endsWith("resolve-directory")) "{\"path\":\"/remote\"}"
                else listing("/remote").toString() }.use { peer ->
                for ((localId, path, error) in listOf(
                    Triple(id, "../escape", IllegalArgumentException::class.java),
                    Triple("primary:Download", "/remote", SecurityException::class.java))) {
                    assertThrows(error) { runBlocking {
                        NativeSftpSync.compare(peer.session(), folders, root.uri, localId, connection,
                            path, NativeSftpSync.Mode.BIDIRECTIONAL)
                    } }
                }
                if (entry.nameExact) {
                    // The platform provider may sanitize the requested filename itself.
                    // Compare its actual name, never the name requested on creation.
                    WorkspaceFileImports.requireName(entry.name)
                    val plan = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD)
                    assertEquals(entry.name, plan.actions.single().relative)
                } else assertThrows(IllegalArgumentException::class.java) { runBlocking {
                    NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD)
                } }
                peer.assertHealthy()
            }
        }
        val root = folders.roots().single { it.name == fixture }
        context.contentResolver.releasePersistableUriPermission(root.uri,
            android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        assertThrows(SecurityException::class.java) { folders.requireWrite(root.uri) }
        server { uri -> 200 to if (uri.path!!.endsWith("resolve-directory")) "{\"path\":\"/remote\"}"
            else listing("/remote").toString() }.use { peer ->
            NativeSftpSync.compare(peer.session(), folders, root.uri,
                DocumentsContract.getTreeDocumentId(root.uri), connection, "/remote", NativeSftpSync.Mode.UPLOAD)
            peer.assertHealthy()
        }
        folders.forget(root.uri)
        assertThrows(SecurityException::class.java) { runBlocking {
            NativeSftpSync.compare(RuntimeSession("http://127.0.0.1:1", "fixture-cookie"), folders, root.uri,
                DocumentsContract.getTreeDocumentId(root.uri), connection, "/remote", NativeSftpSync.Mode.UPLOAD)
        } }
    }

    @Test fun blockedListingCanBeCancelledWithoutOutput() = runBlocking<Unit> {
        withFolder { root, id, _ ->
            val started = CountDownLatch(1)
            val released = CountDownLatch(1)
            server { uri ->
                if (uri.path!!.endsWith("resolve-directory")) 200 to "{\"path\":\"/remote\"}"
                else {
                    started.countDown()
                    assertTrue(released.await(10, TimeUnit.SECONDS))
                    200 to listing("/remote").toString()
                }
            }.use { peer ->
                val resources = NativeTransferResources()
                val task = async(Dispatchers.IO) { NativeSftpSync.compare(peer.session(), folders, root.uri, id,
                    connection, "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, resources) }
                try {
                    assertTrue(started.await(5, TimeUnit.SECONDS))
                    task.cancel(); resources.cancel()
                    released.countDown()
                    withTimeout(5000) { task.join() }
                    assertTrue(task.isCancelled)
                    assertTrue(folders.children(root.uri, id).entries.isEmpty())
                } finally { released.countDown(); task.cancelAndJoin() }
            }
        }
    }
}
