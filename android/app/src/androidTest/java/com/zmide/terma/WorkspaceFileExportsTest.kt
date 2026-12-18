package com.zmide.terma

import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.FixMethodOrder
import org.junit.runners.MethodSorters
import java.util.UUID

@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class WorkspaceFileExportsTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val fixture get() = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        .also { require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}"))) }

    @Test fun exportAndDestinationBoundaries() = runBlocking<Unit> {
        val folders = NativeFolders(context)
        val root = folders.roots().single { it.name == fixture }
        assertTrue(root.writable)
        val parent = DocumentsContract.getTreeDocumentId(root.uri)
        val session = RuntimeSession.connect(context)
        val workspace = NativeWorkspaceFiles.root(session)
        val name = "export-" + UUID.randomUUID() + "-中文.txt"
        val zero = name + ".empty"
        val paths = listOf(name, zero).map { "$workspace/$it" }
        val exported = mutableSetOf<android.net.Uri>()
        fun post(route: String, body: JSONObject): Int {
            val request = session.request(route)
            try {
                request.requestMethod = "POST"; request.doOutput = true
                request.setRequestProperty("Content-Type", "application/json")
                request.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                return request.responseCode
            } finally { request.disconnect() }
        }
        suspend fun finished() = withTimeout(20000) {
            WorkspaceFileExports.state.first { !it.active }.also { delay(100) }
        }
        try {
            for (file in listOf(name, zero)) assertEquals(200, post("/api/server-files/create",
                JSONObject().put("directory", workspace).put("name", file).put("type", "file")))
            val text = "Native export 中文\n"
            assertEquals(200, post("/api/server-files/text", JSONObject().put("path", paths[0]).put("content", text)))
            val entries = NativeWorkspaceFiles.list(session, workspace).entries.filter { it.path in paths }
            assertEquals(2, entries.size)
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, entries))
            val completed = finished()
            assertEquals(WorkspaceFileExports.Phase.COMPLETE, completed.phase)
            assertEquals(2, completed.copied)
            assertFalse(completed.incomplete)
            val listing = folders.children(root.uri, parent).entries
            for (file in listOf(name, zero)) {
                val entry = listing.single { it.name == file }
                exported.add(DocumentsContract.buildDocumentUriUsingTree(root.uri, entry.id))
                folders.openFile(root.uri, entry.id).second.use {
                    assertEquals(if (file == name) text else "", it.reader(Charsets.UTF_8).readText())
                }
            }
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, entries))
            assertEquals(WorkspaceFileExports.Phase.FAILED, finished().phase)
            assertEquals(0, WorkspaceFileExports.state.value.copied)
            val sourceChanged = entries.first().copy(size = entries.first().size + 1)
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(sourceChanged)))
            assertEquals(WorkspaceFileExports.Phase.FAILED, finished().phase)
            assertThrows(SecurityException::class.java) { folders.destination(root.uri, "primary:Download") }
            for (bad in listOf("", "/data/private", "/0123456789abcdef/../secret", "/0123456789abcdef/a\\b")) {
                assertThrows(IllegalArgumentException::class.java) { NativeWorkspaceFiles.requirePath(bad) }
            }
            assertThrows(IllegalArgumentException::class.java) {
                WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entries[0], entries[0]))
            }
        } finally {
            WorkspaceFileExports.cancel()
            for (uri in exported) assertTrue(DocumentsContract.deleteDocument(context.contentResolver, uri))
            assertEquals(200, post("/api/server-files/delete", JSONObject().put("paths", JSONArray(paths))))
        }
    }

    @Test fun incompleteDestinationAndRevocation() = runBlocking {
        val folders = NativeFolders(context)
        val root = folders.roots().single { it.name == fixture }
        val parent = DocumentsContract.getTreeDocumentId(root.uri)
        val target = NativeFolderDestination(context, folders, root.uri, parent)
        val name = "partial-" + UUID.randomUUID() + ".txt"
        val created = target.create(name)
        try {
            target.open(created).use { it.write("partial".toByteArray()) }
            assertTrue(target.hasIncomplete)
            assertThrows(IllegalStateException::class.java) { runBlocking { target.create(name) } }
            target.discard(created)
            assertFalse(target.hasIncomplete)
            assertFalse(folders.children(root.uri, parent).entries.any { it.name == name })
            assertThrows(IllegalStateException::class.java) { target.open(created) }
        } finally {
            if (target.hasIncomplete) target.discard(created)
        }
        // Releasing the write bit retains browsing but must immediately prevent writes.
        context.contentResolver.releasePersistableUriPermission(root.uri, android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        assertThrows(SecurityException::class.java) { folders.requireWrite(root.uri) }
        assertTrue(folders.roots().single { it.uri == root.uri }.available)
        assertFalse(folders.roots().single { it.uri == root.uri }.writable)
    }

    @Test fun forestCopyAndScanBoundaries() = runBlocking<Unit> {
        val folders = NativeFolders(context)
        val root = folders.roots().single { it.name == fixture }
        val parent = DocumentsContract.getTreeDocumentId(root.uri)
        val session = RuntimeSession.connect(context)
        val workspace = NativeWorkspaceFiles.root(session)
        val name = "export-tree-" + UUID.randomUUID()
        val workspaceDirectory = java.io.File(context.filesDir, "data/files").canonicalFile
        val source = java.io.File(workspaceDirectory, name)
        assertEquals(workspaceDirectory, source.canonicalFile.parentFile)
        assertTrue(source.mkdir())
        var exported: android.net.Uri? = null
        suspend fun finished() = withTimeout(30000) {
            WorkspaceFileExports.state.first { !it.active }.also { delay(100) }
        }
        fun entry() = NativeWorkspaceFiles.list(session, workspace).entries.single { it.name == name }
        try {
            val deeper = java.io.File(source, "deeper")
            assertTrue(deeper.mkdir())
            java.io.File(deeper, "中文.txt").writeText("Recursive export 中文\n")
            assertTrue(java.io.File(source, "zero.txt").createNewFile())
            assertTrue(java.io.File(source, "empty").mkdir())
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry())))
            assertEquals(WorkspaceFileExports.Phase.COMPLETE, finished().phase)
            assertEquals(5, WorkspaceFileExports.state.value.copied)
            val target = folders.children(root.uri, parent).entries.single { it.name == name }
            exported = DocumentsContract.buildDocumentUriUsingTree(root.uri, target.id)
            val children = folders.children(root.uri, target.id).entries
            val empty = children.single { it.name == "empty" }
            assertTrue(folders.children(root.uri, empty.id).entries.isEmpty())
            val zero = children.single { it.name == "zero.txt" }
            folders.openFile(root.uri, zero.id).second.use { assertEquals(-1, it.read()) }
            val nested = folders.children(root.uri, children.single { it.name == "deeper" }.id).entries.single()
            folders.openFile(root.uri, nested.id).second.use {
                assertEquals("Recursive export 中文\n", it.reader(Charsets.UTF_8).readText())
            }
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry())))
            assertEquals(WorkspaceFileExports.Phase.FAILED, finished().phase)
            assertEquals(0, WorkspaceFileExports.state.value.copied)
            assertEquals("Recursive export 中文\n", java.io.File(deeper, "中文.txt").readText())
            assertTrue(DocumentsContract.deleteDocument(context.contentResolver, checkNotNull(exported)))
            exported = null

            val wide = java.io.File(source, "wide")
            assertTrue(wide.mkdir())
            repeat(1001) { assertTrue(java.io.File(wide, "$it").createNewFile()) }
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry())))
            assertEquals(WorkspaceFileExports.Phase.FAILED, finished().phase)
            assertEquals(0, WorkspaceFileExports.state.value.copied)
            assertFalse(folders.children(root.uri, parent).entries.any { it.name == name })
            assertTrue(wide.deleteRecursively())
            var deep = java.io.File(source, "deep")
            repeat(32) { assertTrue(deep.mkdir()); deep = java.io.File(deep, "d") }
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry())))
            assertEquals(WorkspaceFileExports.Phase.FAILED, finished().phase)
            assertFalse(folders.children(root.uri, parent).entries.any { it.name == name })

            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry())))
            WorkspaceFileExports.cancel()
            assertEquals(WorkspaceFileExports.Phase.STOPPED, finished().phase)
            assertFalse(folders.children(root.uri, parent).entries.any { it.name == name })
            assertThrows(IllegalArgumentException::class.java) {
                NativeWorkspaceExportPlan(listOf(entry().copy(path = "$workspace/../outside")))
            }
            assertThrows(IllegalArgumentException::class.java) {
                NativeWorkspaceExportPlan(listOf(NativeWorkspaceFiles.Entry("$workspace/huge", "huge", false,
                    WorkspaceFileImports.MAX_FILE_BYTES + 1)))
            }
        } finally {
            WorkspaceFileExports.cancelAndWait()
            exported?.let { assertTrue(DocumentsContract.deleteDocument(context.contentResolver, it)) }
            assertTrue(source.deleteRecursively())
        }
    }

    @Test fun haltTransferBeforeCommit() = runBlocking {
        val folders = NativeFolders(context)
        val root = folders.roots().single { it.name == fixture }
        val parent = DocumentsContract.getTreeDocumentId(root.uri)
        val session = RuntimeSession.connect(context)
        val workspace = NativeWorkspaceFiles.root(session)
        val name = "cancel-" + UUID.randomUUID() + ".bin"
        val path = "$workspace/$name"
        val request = session.request(android.net.Uri.Builder().path("/api/server-files/upload-content")
            .appendQueryParameter("path", workspace).appendQueryParameter("name", name).build().toString())
        try {
            request.requestMethod = "POST"; request.doOutput = true
            request.setRequestProperty("Content-Type", "application/octet-stream")
            request.setFixedLengthStreamingMode(64L * 1024 * 1024)
            request.outputStream.use { output -> repeat(1024) { output.write(ByteArray(65536)) } }
            assertEquals(200, request.responseCode)
            request.inputStream.close()
            val entry = NativeWorkspaceFiles.list(session, workspace).entries.single { it.path == path }
            assertTrue(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry)))
            withTimeout(15000) { WorkspaceFileExports.state.first { it.bytes >= 65536 } }
            assertFalse(WorkspaceFileExports.start(context, session, folders, root.uri, parent, listOf(entry)))
            WorkspaceFileExports.cancel()
            val state = withTimeout(15000) { WorkspaceFileExports.state.first { !it.active } }
            assertEquals(WorkspaceFileExports.Phase.STOPPED, state.phase)
            assertFalse(state.incomplete)
            assertFalse(folders.children(root.uri, parent).entries.any { it.name == name })
        } finally {
            request.disconnect()
            WorkspaceFileExports.cancel()
            val cleanup = session.request("/api/server-files/delete")
            try {
                cleanup.requestMethod = "POST"; cleanup.doOutput = true
                cleanup.setRequestProperty("Content-Type", "application/json")
                cleanup.outputStream.use { it.write(JSONObject().put("paths", JSONArray(listOf(path)))
                    .toString().toByteArray(Charsets.UTF_8)) }
                assertEquals(200, cleanup.responseCode)
            } finally { cleanup.disconnect() }
        }
    }
}
