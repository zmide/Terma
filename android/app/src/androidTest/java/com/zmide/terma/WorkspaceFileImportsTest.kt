package com.zmide.terma

import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.net.URLEncoder

class WorkspaceFileImportsTest {
    @Test fun cancellationDuringBlockedRead() = runBlocking {
        val session = RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        val reading = CompletableDeferred<Unit>()
        val released = java.util.concurrent.CountDownLatch(1)
        val input = object : java.io.InputStream() {
            override fun read(): Int {
                reading.complete(Unit)
                check(released.await(20, java.util.concurrent.TimeUnit.SECONDS))
                throw java.io.IOException("Selected document closed")
            }
            override fun close() { released.countDown() }
        }
        val name = "Terma-blocked-read-" + java.util.UUID.randomUUID() + ".txt"
        val source = object : WorkspaceFileImports.Source {
            override val count = 1
            override fun requireRead(index: Int) = Unit
            override fun open(index: Int, signal: android.os.CancellationSignal) =
                NativeFolders.Entry("blocked", name, false, null) to input
        }
        try {
            assertTrue(WorkspaceFileImports.start(session, source))
            withTimeout(10000) { reading.await() }
            WorkspaceFileImports.cancel()
            val stopped = withTimeout(2500) { WorkspaceFileImports.state.first { !it.active } }
            assertEquals(WorkspaceFileImports.Phase.STOPPED, stopped.phase)
            assertEquals(0, stopped.copied)
            assertEquals(0L, released.count)
        } finally {
            input.close()
            withTimeout(10000) { WorkspaceFileImports.cancelAndWait() }
            // An interrupted chunked body must not create a successful empty upload.
            val workspace = WorkspaceFileImports.state.value.workspace
            val request = session.request("/api/server-files?path=" + URLEncoder.encode(workspace, "UTF-8"))
            try {
                val entries = JSONObject(request.inputStream.bufferedReader().use { it.readText() }).getJSONArray("entries")
                assertFalse((0 until entries.length()).any { entries.getJSONObject(it).getString("name") == name })
            } finally { request.disconnect() }
        }
    }

    @Test fun cancellationDuringPreparation() = runBlocking {
        val session = RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        val preparing = CompletableDeferred<Unit>()
        val source = object : WorkspaceFileImports.Source {
            override val count = 1
            override suspend fun prepare() { preparing.complete(Unit); awaitCancellation() }
            override fun requireRead(index: Int) = Unit
            override fun open(index: Int, signal: android.os.CancellationSignal): Pair<NativeFolders.Entry, java.io.InputStream> =
                error("Cancelled preparation must not open a file")
        }
        try {
            assertTrue(WorkspaceFileImports.start(session, source))
            withTimeout(10000) { preparing.await() }
            assertEquals(WorkspaceFileImports.Phase.PREPARING, WorkspaceFileImports.state.value.phase)
            assertFalse(WorkspaceFileImports.start(session, source))
            WorkspaceFileImports.cancel()
            val stopped = withTimeout(10000) { WorkspaceFileImports.state.first { !it.active } }
            assertEquals(WorkspaceFileImports.Phase.STOPPED, stopped.phase)
            assertEquals("", stopped.workspace)
        } finally { WorkspaceFileImports.cancel(); delay(100) }
    }

    @Test fun recursiveCopyAndBoundaries() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val fixture = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        require(fixture.matches(Regex("Terma-folder-check-[a-f0-9]{8}")))
        val folders = NativeFolders(context)
        val root = folders.roots().single { it.name == fixture }
        val entries = folders.children(root.uri, DocumentsContract.getTreeDocumentId(root.uri)).entries
        fun entry(name: String) = entries.single { it.name == name }
        val session = RuntimeSession.connect(context)
        fun request(route: String, body: JSONObject? = null): JSONObject {
            val connection = session.request(route)
            try {
                if (body != null) {
                    connection.requestMethod = "POST"; connection.doOutput = true
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                }
                assertEquals(200, connection.responseCode)
                return JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            } finally { connection.disconnect() }
        }
        val workspace = request("/api/server-files").getJSONArray("entries").getJSONObject(0).getString("path")
        fun list(path: String): List<JSONObject> {
            val rows = request("/api/server-files?path=" + URLEncoder.encode(path, "UTF-8")).getJSONArray("entries")
            return (0 until rows.length()).map { rows.getJSONObject(it) }
        }
        val selected = listOf("$fixture-nested", "$fixture-empty")
        val paths = selected.map { "$workspace/$it" }
        var ownsTargets = false
        suspend fun finished() = withTimeout(30000) { WorkspaceFileImports.state.first { !it.active } }.also { delay(100) }
        try {
            assertTrue(list(workspace).none { it.getString("path") in paths })
            ownsTargets = true
            assertTrue(WorkspaceFileImports.start(session, folders, root.uri, selected.map { entry(it).id }))
            assertEquals(WorkspaceFileImports.Phase.COMPLETE, finished().phase)
            assertEquals(5, WorkspaceFileImports.state.value.copied)
            assertTrue(list(paths[1]).isEmpty())
            val textPath = paths[0] + "/deeper/中文.txt"
            assertEquals("Terma native copy 中文\n",
                request("/api/server-files/text?path=" + URLEncoder.encode(textPath, "UTF-8")).getString("content"))
            assertTrue(WorkspaceFileImports.start(session, folders, root.uri, listOf(entry(selected[0]).id)))
            assertEquals(WorkspaceFileImports.Phase.FAILED, finished().phase)
            assertEquals("Terma native copy 中文\n",
                request("/api/server-files/text?path=" + URLEncoder.encode(textPath, "UTF-8")).getString("content"))
            for (name in listOf("$fixture-wide", "$fixture-deep")) {
                assertTrue(WorkspaceFileImports.start(session, folders, root.uri, listOf(entry(name).id)))
                assertEquals(WorkspaceFileImports.Phase.FAILED, finished().phase)
                assertFalse("Rejected scan must not create a destination", list(workspace).any { it.getString("name") == name })
            }
            for (name in listOf("", ".", "..", "a/b", "a\\b", "a\u0001b"))
                assertThrows(IllegalArgumentException::class.java) { WorkspaceFileImports.requireName(name) }
        } finally {
            WorkspaceFileImports.cancel()
            if (ownsTargets) {
                val owned = list(workspace).filter { it.getString("path") in paths }.map { it.getString("path") }
                if (owned.isNotEmpty()) request("/api/server-files/delete", JSONObject().put("paths", org.json.JSONArray(owned)))
            }
        }
    }

    @Test fun nativeUploadContract() = runBlocking {
        val session = RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        fun read(path: String) = session.request(path).let {
            try { JSONObject(it.inputStream.bufferedReader().use { stream -> stream.readText() }) }
            finally { it.disconnect() }
        }
        val workspace = read("/api/server-files").getJSONArray("entries").getJSONObject(0).getString("path")
        val name = "Terma-native-upload-" + java.util.UUID.randomUUID() + ".txt"
        val path = "$workspace/$name"
        val racePath = "$path.race"
        fun upload(name: String) = session.request(android.net.Uri.Builder().path("/api/server-files/upload-content")
            .appendQueryParameter("path", workspace).appendQueryParameter("name", name).build().toString()).apply {
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/octet-stream")
                setChunkedStreamingMode(65536)
            }
        fun post(route: String, body: JSONObject): Int {
            val connection = session.request(route)
            try {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                return connection.responseCode
            } finally { connection.disconnect() }
        }
        fun text(path: String) = read("/api/server-files/text?path=" + URLEncoder.encode(path, "UTF-8"))
            .getString("content")
        val request = upload(name)
        try {
            request.outputStream.use { it.write("Native upload 中文\n".toByteArray(Charsets.UTF_8)) }
            val status = request.responseCode
            val response = (if (status < 400) request.inputStream else request.errorStream)
                .bufferedReader().use { JSONObject(it.readText()) }
            assertEquals(response.optString("error_code") + ": " + response.optString("error"), 200, status)
            assertTrue(response.optBoolean("ok"))
            assertEquals("Native upload 中文\n", text(path))
            val conflict = upload(name)
            try {
                conflict.outputStream.use { it.write("must not replace".toByteArray()) }
                assertEquals(409, conflict.responseCode)
                assertEquals("Native upload 中文\n", text(path))
            } finally { conflict.disconnect() }
            val race = upload("$name.race")
            try {
                race.outputStream.use { output ->
                    output.write(ByteArray(65536))
                    output.flush()
                    assertEquals(200, post("/api/server-files/create", JSONObject()
                        .put("directory", workspace).put("name", "$name.race").put("type", "file")))
                    assertEquals(200, post("/api/server-files/text",
                        JSONObject().put("path", racePath).put("content", "concurrent destination")))
                    output.write("complete".toByteArray())
                }
                assertEquals("A destination created during upload must remain untouched", 409, race.responseCode)
                assertEquals("concurrent destination", text(racePath))
            } finally { race.disconnect() }
        } finally {
            request.disconnect()
            val entries = read("/api/server-files?path=" + URLEncoder.encode(workspace, "UTF-8")).getJSONArray("entries")
            val owned = listOf(path, racePath).filter { path ->
                (0 until entries.length()).any { entries.getJSONObject(it).getString("path") == path }
            }
            if (owned.isNotEmpty()) assertEquals(200, post("/api/server-files/delete",
                JSONObject().put("paths", org.json.JSONArray(owned))))
        }
    }

    @Test fun copyToAuthenticatedWorkspace() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val fixture = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        require(fixture.matches(Regex("Terma-folder-check-[a-f0-9]{8}")))
        val folders = NativeFolders(context)
        val root = folders.roots().single { it.name == fixture }
        val entries = folders.children(root.uri, DocumentsContract.getTreeDocumentId(root.uri)).entries
        val files = listOf("$fixture.txt", "$fixture-中文.txt").map { name -> entries.single { it.name == name } }
        val large = entries.single { it.name == "$fixture-large.bin" }
        val session = RuntimeSession.connect(context)
        fun request(path: String, body: JSONObject? = null): Pair<Int, JSONObject> {
            val connection = session.request(path)
            try {
                if (body != null) {
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                }
                val status = connection.responseCode
                val stream = if (status < 400) connection.inputStream else connection.errorStream
                return status to JSONObject(stream.bufferedReader().use { it.readText() })
            } finally { connection.disconnect() }
        }
        val roots = request("/api/server-files").second.getJSONArray("entries")
        assertEquals(1, roots.length())
        val workspace = roots.getJSONObject(0).getString("path")
        val paths = (files + large).map { "$workspace/${it.name}" }
        val owned = mutableSetOf<String>()
        suspend fun finished(): WorkspaceFileImports.State = withTimeout(30000) {
            val state = WorkspaceFileImports.state.first { !it.active }
            delay(50) // Let the task release its final HTTP connection.
            state
        }
        fun text(path: String) = request("/api/server-files/text?path=" + URLEncoder.encode(path, "UTF-8"))
        fun present(): List<String> {
            val entries = request("/api/server-files?path=" + URLEncoder.encode(workspace, "UTF-8")).second
                .getJSONArray("entries")
            return (0 until entries.length()).map { entries.getJSONObject(it).getString("path") }
        }
        fun cleanup() {
            val targets = present().filter { it in owned }
            if (targets.isNotEmpty()) assertEquals(200, request("/api/server-files/delete",
                JSONObject().put("paths", org.json.JSONArray(targets))).first)
        }
        try {
            // Never delete a pre-existing entry, even on a dedicated emulator.
            assertTrue(paths.none { it in present() })
            owned.addAll(paths)
            assertTrue(WorkspaceFileImports.start(session, folders, root.uri, files.map { it.id }))
            assertEquals(WorkspaceFileImports.Phase.COMPLETE, finished().phase)
            assertEquals(2, WorkspaceFileImports.state.value.copied)
            for (file in files) {
                val content = text("$workspace/${file.name}")
                assertEquals(200, content.first)
                assertEquals("Terma native copy 中文\n", content.second.getString("content"))
                folders.openFile(root.uri, file.id).second.use {
                    assertEquals("Terma native copy 中文\n", it.reader().readText())
                }
            }
            val edited = "Edited inside Terma 中文\n"
            assertEquals(200, request("/api/server-files/text",
                JSONObject().put("path", paths[0]).put("content", edited)).first)
            assertTrue(WorkspaceFileImports.start(session, folders, root.uri, listOf(files[0].id)))
            assertEquals(WorkspaceFileImports.Phase.FAILED, finished().phase)
            assertEquals(edited, text(paths[0]).second.getString("content"))
            assertTrue(WorkspaceFileImports.start(session, folders, root.uri, listOf(large.id)))
            withTimeout(10000) { WorkspaceFileImports.state.first { it.bytes >= 65536 } }
            assertFalse("Concurrent copies must be refused",
                WorkspaceFileImports.start(session, folders, root.uri, listOf(files[0].id)))
            WorkspaceFileImports.cancel()
            assertEquals(WorkspaceFileImports.Phase.STOPPED, finished().phase)
            assertFalse("Cancellation must not commit a partial file", paths[2] in present())
            assertTrue(WorkspaceFileImports.start(session, folders, root.uri, listOf("primary:Download")))
            assertEquals(WorkspaceFileImports.Phase.FAILED, finished().phase)
            for (path in listOf("https://invalid.example/api/server-files", "//invalid.example/api", "/api/server-files#fragment")) {
                assertThrows(IllegalArgumentException::class.java) { session.request(path) }
            }
        } finally {
            WorkspaceFileImports.cancel()
            cleanup()
        }
    }
}
