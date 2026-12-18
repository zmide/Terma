package com.zmide.terma

import android.net.Uri
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.security.MessageDigest
import java.util.UUID

class NativeSftpBaselineTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "fixture")
    private val root = Uri.parse("content://fixture/tree/selected")
    private val hash = "a".repeat(64)
    private val other = "b".repeat(64)
    private val third = "c".repeat(64)
    private val key get() = NativeSftpBaseline.key(root, "selected", "/remote", NativeSftpSync.Mode.BIDIRECTIONAL,
        NativeSftpBaseline.identity(connection, listOf(connection)))
    private fun node(directory: Boolean = false) = NativeSftpSync.Node("file", null, directory, if (directory) null else 5, 100)
    private fun plan(local: Map<String, NativeSftpSync.Node>, remote: Map<String, NativeSftpSync.Node>,
        hashes: Map<String, NativeSftpContent.Hashes>, mode: NativeSftpSync.Mode = NativeSftpSync.Mode.BIDIRECTIONAL): NativeSftpSync.Plan {
        val content = NativeSftpContent.Report(hashes.mapValues { (_, pair) ->
            if (pair.local == pair.remote) NativeSftpContent.Match.SAME else NativeSftpContent.Match.DIFFERENT
        }, hashes)
        return NativeSftpSync.Plan(connection, local.size, remote.size, NativeSftpSync.plan(local, remote, mode, content.files),
            "/remote", local, remote, mode, content)
    }
    private fun withStore(block: (NativeSftpBaseline, File) -> Unit) {
        val directory = File(context.noBackupFilesDir, "baseline-test-" + UUID.randomUUID())
        try { block(NativeSftpBaseline(directory), directory) }
        finally { if (directory.exists()) assertTrue(directory.deleteRecursively()) }
    }

    @Test fun automaticUpdatesRequireUnchangedDestinationAndAdvanceOnlyEqualPairs() = withStore { store, _ ->
        val original = NativeSftpBaseline.Record(key, 1,
            listOf("upload", "download", "conflict", "missing", "equal").associateWith { NativeSftpBaseline.Entry(false, hash) })
        store.save(original)
        val local = listOf("upload", "download", "conflict", "equal", "new").associateWith { node() }
        val remote = local.mapValues { (path, value) -> value.copy(id = null, remotePath = "/remote/$path") } +
            ("missing" to node().copy(id = null, remotePath = "/remote/missing"))
        val hashes = mapOf("upload" to NativeSftpContent.Hashes(other, hash),
            "download" to NativeSftpContent.Hashes(hash, other),
            "conflict" to NativeSftpContent.Hashes(other, third),
            "equal" to NativeSftpContent.Hashes(other, other), "new" to NativeSftpContent.Hashes(third, third))
        val snapshot = store.snapshot(plan(local, remote, hashes), root, "selected", NativeSftpBaseline.identity(connection, listOf(connection)))
        assertEquals(listOf("upload"), NativeSftpScheduledUpdates.candidates(snapshot, true).map { it.relative })
        assertEquals(listOf("download"), NativeSftpScheduledUpdates.candidates(snapshot, false).map { it.relative })
        val advanced = store.advance(snapshot)
        assertEquals(hash, advanced.comparison.loaded.record!!.entries.getValue("conflict").sha256)
        assertEquals(hash, advanced.comparison.loaded.record!!.entries.getValue("missing").sha256)
        assertEquals(hash, advanced.comparison.loaded.record!!.entries.getValue("upload").sha256)
        assertEquals(other, advanced.comparison.loaded.record!!.entries.getValue("equal").sha256)
        assertEquals(third, advanced.comparison.loaded.record!!.entries.getValue("new").sha256)
        assertThrows(IllegalStateException::class.java) { store.advance(snapshot) }
        val corrupt = advanced.copy(comparison = advanced.comparison.copy(loaded =
            NativeSftpBaseline.Loaded(NativeSftpBaseline.Status.CORRUPTED)))
        assertTrue(NativeSftpScheduledUpdates.candidates(corrupt, true).isEmpty())
    }

    @Test fun privateAtomicRoundTripClearAndInterruptedBackup() = withStore { store, directory ->
        val record = NativeSftpBaseline.Record(key, 1, mapOf("folder" to NativeSftpBaseline.Entry(true, null),
            "folder/中文.txt" to NativeSftpBaseline.Entry(false, hash)))
        assertEquals(NativeSftpBaseline.Status.MISSING, store.load(key).status)
        store.save(record)
        assertEquals(record, NativeSftpBaseline(directory).load(key).record)
        val file = File(directory, "$key.json")
        assertTrue(file.renameTo(File(directory, "$key.json.bak")))
        file.writeText("interrupted write")
        assertEquals(record, store.load(key).record)
        store.clear(key)
        assertEquals(NativeSftpBaseline.Status.MISSING, store.load(key).status)
    }

    @Test fun corruptedAndOversizedStateNeverLoadsAsHistory() = withStore { store, directory ->
        directory.mkdirs()
        val file = File(directory, "$key.json")
        val badPayloads = listOf("not json",
            JSONObject().put("payload", "{}").put("sha256", hash).toString(),
            "x".repeat(NativeSftpBaseline.MAX_BYTES + 1))
        for (payload in badPayloads) {
            file.writeText(payload)
            assertEquals(NativeSftpBaseline.Status.CORRUPTED, store.load(key).status)
        }
        fun envelope(rows: JSONArray): String {
            val payload = JSONObject().put("version", 1).put("key", key).put("savedAt", 1).put("entries", rows).toString()
            val checksum = with(NativeSftpContent) { MessageDigest.getInstance("SHA-256").digest(payload.toByteArray()).toHex() }
            return JSONObject().put("payload", payload).put("sha256", checksum).toString()
        }
        for (name in listOf("../outside", "/absolute", "folder/child", "bad\\name")) {
            file.writeText(envelope(JSONArray().put(JSONObject().put("path", name).put("directory", false).put("sha256", hash))))
            assertEquals(name, NativeSftpBaseline.Status.CORRUPTED, store.load(key).status)
        }
        store.clear(key)
        assertEquals(NativeSftpBaseline.Status.MISSING, store.load(key).status)
    }

    @Test fun limitsAndForeignKeysDoNotExpandStorageScope() = withStore { store, directory ->
        assertThrows(IllegalArgumentException::class.java) { store.load("../outside") }
        assertThrows(IllegalArgumentException::class.java) { store.clear("not-a-key") }
        for (index in 0 until NativeSftpBaseline.MAX_RECORDS) {
            store.save(NativeSftpBaseline.Record(index.toString(16).padStart(64, '0'), 1, emptyMap()))
        }
        assertThrows(IllegalStateException::class.java) { store.save(NativeSftpBaseline.Record(key, 1, emptyMap())) }
        assertEquals(NativeSftpBaseline.MAX_RECORDS, checkNotNull(directory.listFiles()).size)
        assertThrows(IllegalArgumentException::class.java) {
            store.save(NativeSftpBaseline.Record(key, 1,
                (0..NativeSftpSync.MAX_ENTRIES).associate { "file-$it" to NativeSftpBaseline.Entry(false, hash) }))
        }
    }

    @Test fun scopeBindsDirectoryAccountJumpRootModeAndPolicy() {
        val identity = NativeSftpBaseline.identity(connection, listOf(connection))
        val otherConnection = connection.copy(user = "other")
        val jump = connection.copy(id = 8, user = "jump")
        val jumped = connection.copy(jumpId = 8)
        val keys = listOf(key,
            NativeSftpBaseline.key(Uri.parse("content://fixture/tree/other"), "selected", "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, identity),
            NativeSftpBaseline.key(root, "child", "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, identity),
            NativeSftpBaseline.key(root, "selected", "/other", NativeSftpSync.Mode.BIDIRECTIONAL, identity),
            NativeSftpBaseline.key(root, "selected", "/remote", NativeSftpSync.Mode.UPLOAD, identity),
            NativeSftpBaseline.key(root, "selected", "/remote", NativeSftpSync.Mode.BIDIRECTIONAL,
                NativeSftpBaseline.identity(otherConnection, listOf(otherConnection))),
            NativeSftpBaseline.key(root, "selected", "/remote", NativeSftpSync.Mode.BIDIRECTIONAL,
                NativeSftpBaseline.identity(jumped, listOf(jumped, jump))))
        assertEquals(keys.size, keys.distinct().size)
        assertThrows(IllegalStateException::class.java) { NativeSftpBaseline.identity(connection, listOf(otherConnection)) }
        assertThrows(NoSuchElementException::class.java) { NativeSftpBaseline.identity(jumped, listOf(jumped)) }
    }

    @Test fun onlyFullyMatchingVerifiedTreesCanBecomeBaseline() {
        val local = mapOf("folder" to node(true), "folder/file" to node())
        val remote = local.mapValues { (_, value) -> value.copy(id = null, remotePath = "/remote/file") }
        val equal = plan(local, remote, mapOf("folder/file" to NativeSftpContent.Hashes(hash, hash)))
        assertTrue(NativeSftpBaseline.canEstablish(equal))
        assertFalse(NativeSftpBaseline.canEstablish(equal.copy(content = null)))
        assertFalse(NativeSftpBaseline.canEstablish(equal.copy(content = NativeSftpContent.Report(emptyMap()))))
        assertFalse(NativeSftpBaseline.canEstablish(plan(local, remote, mapOf("folder/file" to NativeSftpContent.Hashes(hash, other)))))
        assertFalse(NativeSftpBaseline.canEstablish(plan(local, emptyMap(), emptyMap(), NativeSftpSync.Mode.DOWNLOAD)))
        assertTrue(NativeSftpBaseline.canEstablish(plan(emptyMap(), emptyMap(), emptyMap())))
    }

    @Test fun threeWayContentChangesIgnoreMisleadingTimestampsAndKeepBothChangesConflicted() {
        val local = mapOf("file" to node())
        val remote = mapOf("file" to node().copy(id = null, remotePath = "/remote/file", modifiedAtSeconds = 200))
        val baseline = NativeSftpBaseline.Record(key, 1, mapOf("file" to NativeSftpBaseline.Entry(false, hash)))
        val cases = listOf(Triple(other, hash, NativeSftpSync.Reason.BASELINE_LOCAL),
            Triple(hash, other, NativeSftpSync.Reason.BASELINE_REMOTE), Triple(other, third, NativeSftpSync.Reason.BASELINE_BOTH))
        for ((left, right, reason) in cases) {
            val actions = NativeSftpBaseline.actions(plan(local, remote, mapOf("file" to NativeSftpContent.Hashes(left, right))), baseline)
            assertEquals(reason, actions.single().reason)
            val expected = when (reason) {
                NativeSftpSync.Reason.BASELINE_LOCAL -> NativeSftpSync.ActionType.UPLOAD
                NativeSftpSync.Reason.BASELINE_REMOTE -> NativeSftpSync.ActionType.DOWNLOAD
                else -> NativeSftpSync.ActionType.CONFLICT
            }
            assertEquals(expected, actions.single().type)
        }
        assertTrue(NativeSftpBaseline.actions(plan(local, remote, mapOf("file" to NativeSftpContent.Hashes(other, other))), baseline).isEmpty())
    }

    @Test fun missingTrackedItemsAndUncheckedFilesNeverAuthorizeRestorationOrOverwrite() {
        val local = mapOf("file" to node())
        val remote = mapOf("file" to node().copy(id = null, remotePath = "/remote/file"))
        val baseline = NativeSftpBaseline.Record(key, 1, mapOf("file" to NativeSftpBaseline.Entry(false, hash)))
        for (mode in NativeSftpSync.Mode.values()) {
            for ((left, right) in listOf(local to emptyMap(), emptyMap<String, NativeSftpSync.Node>() to remote)) {
                val action = NativeSftpBaseline.actions(plan(left, right, emptyMap(), mode), baseline).single()
                assertEquals(NativeSftpSync.ActionType.CONFLICT, action.type)
                assertEquals(NativeSftpSync.Reason.BASELINE_MISSING, action.reason)
            }
        }
        val unchecked = plan(local, remote, emptyMap()).copy(actions = listOf(NativeSftpSync.Action("file",
            NativeSftpSync.ActionType.CONFLICT, NativeSftpSync.Reason.CONTENT_UNCHECKED, local["file"], remote["file"])))
        assertEquals(NativeSftpSync.Reason.CONTENT_UNCHECKED, NativeSftpBaseline.actions(unchecked, baseline).single().reason)
    }

    @Test fun snapshotsRejectReplacementClearingCorruptionAndNewCheckpoints() = withStore { store, directory ->
        val identity = NativeSftpBaseline.identity(connection, listOf(connection))
        val preview = plan(emptyMap(), mapOf("file" to node()), emptyMap())
        val missing = store.snapshot(preview, root, "selected", identity)
        store.requireUnchanged(missing)
        val record = NativeSftpBaseline.Record(key, 1, mapOf("file" to NativeSftpBaseline.Entry(false, hash)))
        store.save(record)
        assertThrows(IllegalStateException::class.java) { store.requireUnchanged(missing) }
        val loaded = store.snapshot(preview, root, "selected", identity)
        assertEquals(NativeSftpSync.Reason.BASELINE_MISSING, loaded.comparison.plan.actions.single().reason)
        store.requireUnchanged(loaded)
        store.save(record.copy(savedAt = 2))
        assertThrows(IllegalStateException::class.java) { store.requireUnchanged(loaded) }
        val replaced = store.snapshot(preview, root, "selected", identity)
        store.clear(key)
        assertThrows(IllegalStateException::class.java) { store.requireUnchanged(replaced) }
        store.save(record)
        File(directory, "$key.json").writeText("damaged checkpoint")
        val damaged = store.snapshot(preview, root, "selected", identity)
        assertEquals(NativeSftpBaseline.Status.CORRUPTED, damaged.comparison.loaded.status)
        assertThrows(IllegalStateException::class.java) { store.requireUnchanged(damaged) }
    }
}
