package com.zmide.terma

import android.net.Uri
import android.system.Os
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import java.io.File
import java.util.UUID
import java.security.MessageDigest
import org.json.JSONObject

class NativeSftpSchedulesTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val connection = NativeSftpSync.Connection(7, "Synthetic", "example.test", 22, "tester")
    private val root = Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ATerma")
    private val rootId = "primary:Terma"
    private fun task(enabled: Boolean = false, result: NativeSftpSchedules.Result = NativeSftpSchedules.Result.READY,
        trail: List<String> = listOf(rootId, "folder")) = NativeSftpSchedules.Task(
        UUID.randomUUID().toString(), "Synthetic folder", root, trail, connection, "a".repeat(64),
        "/remote/root", NativeSftpSync.Mode.DOWNLOAD, 15, true, enabled, 1000,
        result = result)

    private fun withStore(block: (NativeSftpSchedules, File) -> Unit) {
        val directory = File(context.noBackupFilesDir, "sftp-schedule-test-" + UUID.randomUUID())
        assertTrue(directory.mkdir())
        val file = File(directory, "schedules.json")
        try { block(NativeSftpSchedules(file), file) }
        finally {
            listOf("", ".bak", ".new").forEach { File(file.path + it).delete() }
            assertTrue(directory.delete())
        }
    }

    @Test fun cancelledRunDoesNotStartAnotherTransfer() = runBlocking<Unit> {
        val run = NativeSftpScheduleRunner.Run()
        run.cancel()
        var started = false
        val completion = CompletableDeferred(NativeSftpCopies.State(phase = NativeSftpCopies.Phase.COMPLETE))
        val result = runCatching { run.transfer {
            started = true
            NativeSftpCopies.Handle(completion) {}
        } }
        assertFalse(started)
        assertTrue(result.exceptionOrNull() is CancellationException)
    }

    @Test fun cancellationDuringHandleRegistrationStopsOwnedTransfer() = runBlocking<Unit> {
        val run = NativeSftpScheduleRunner.Run()
        var cancelled = false
        val completion = CompletableDeferred(NativeSftpCopies.State(phase = NativeSftpCopies.Phase.COMPLETE))
        val result = runCatching { run.transfer {
            run.cancel()
            NativeSftpCopies.Handle(completion) { cancelled = true }
        } }
        assertTrue(cancelled)
        assertTrue(result.exceptionOrNull() is CancellationException)
    }

    @Test fun persistedTaskDoesNotContainCredentialsAndRequiresExplicitEnable() = withStore { store, file ->
        val row = task()
        store.add(row)
        assertEquals(listOf(row), store.list())
        assertFalse(store.list().single().enabled)
        val text = file.readText()
        assertFalse(text.contains("password", ignoreCase = true))
        assertFalse(text.contains("privateKey", ignoreCase = true))
        assertFalse(text.contains("cookie", ignoreCase = true))
        assertFalse(text.contains("secret", ignoreCase = true))
        assertEquals(listOf(row), store.list())
    }

    @Test fun inspectionRequiresCurrentPausedTaskAndRejectsQueuedOrActiveRevisions() = withStore { store, _ ->
        val row = task().also(store::add)
        store.requireInspectable(row)
        val enabled = store.enable(row, true, 10_000)
        assertThrows(IllegalStateException::class.java) { store.requireInspectable(row) }
        assertThrows(IllegalStateException::class.java) { store.requireInspectable(enabled) }
        val claim = checkNotNull(store.claimDue(10_000))
        assertFalse(NativeSftpSchedules.canInspect(claim))
        assertThrows(IllegalStateException::class.java) { store.requireInspectable(claim) }
        store.finish(claim, false, 11_000)
        val failed = store.list().single()
        store.requireInspectable(failed)
        val once = store.runOnce(failed, 12_000)
        assertFalse(NativeSftpSchedules.canInspect(once))
        assertThrows(IllegalStateException::class.java) { store.requireInspectable(once) }
        val paused = store.enable(once, false, 13_000)
        store.requireInspectable(paused)
        store.remove(paused)
        assertThrows(IllegalStateException::class.java) { store.requireInspectable(paused) }
    }

    @Test fun onlyAllowlistedIntervalsAndDirectionsAreAccepted() = withStore { store, _ ->
        assertTrue(NativeSftpSchedules.INTERVALS.all { interval ->
            val row = task().copy(id = UUID.randomUUID().toString(), intervalMinutes = interval)
            runCatching { store.add(row); store.remove(row) }.isSuccess
        })
        assertThrows(IllegalArgumentException::class.java) {
            store.add(task().copy(id = UUID.randomUUID().toString(), intervalMinutes = 5))
        }
        NativeSftpSync.Mode.entries.forEach { mode ->
            val row = task().copy(mode = mode)
            store.add(row)
            assertEquals(row, store.list().single())
            store.remove(row)
        }
    }

    @Test fun bidirectionalGrantRequiresNewPolicyVersionAndRejectsDowngrade() = withStore { store, file ->
        val row = task().copy(mode = NativeSftpSync.Mode.BIDIRECTIONAL)
        store.add(row)
        val envelope = JSONObject(file.readText())
        val payload = JSONObject(envelope.getString("payload"))
        assertEquals(3, payload.getInt("version"))
        assertEquals(row, store.list().single())
        payload.put("version", 2)
        val text = payload.toString()
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 255) }
        file.writeText(JSONObject().put("payload", text).put("sha256", digest).toString())
        assertThrows(IllegalStateException::class.java) { store.list() }
    }

    @Test fun updatesRequireNewExplicitGrantAndVerifiedSystemDestination() = withStore { store, file ->
        val original = task().also(store::add)
        assertFalse(store.list().single().updateExisting)
        store.remove(original)
        val row = task().copy(updateExisting = true)
        store.add(row)
        assertEquals(row, store.list().single())
        val envelope = JSONObject(file.readText())
        val payload = JSONObject(envelope.getString("payload"))
        assertEquals(4, payload.getInt("version"))
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpSchedules.validate(row.copy(verifyContents = false))
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpSchedules.validate(row.copy(root = Uri.parse("content://other.documents/tree/primary%3ATerma")))
        }
        NativeSftpSchedules.validate(row.copy(mode = NativeSftpSync.Mode.UPLOAD,
            root = Uri.parse("content://other.documents/tree/primary%3ATerma")))
        payload.put("version", 3)
        val content = payload.toString()
        val checksum = with(NativeSftpContent) {
            MessageDigest.getInstance("SHA-256").digest(content.toByteArray()).toHex()
        }
        file.writeText(JSONObject().put("payload", content).put("sha256", checksum).toString())
        assertThrows(IllegalStateException::class.java) { store.list() }
    }

    @Test fun directoryGrantRequiresVersionSixAndNeverAppearsThroughLegacyMigration() = withStore { store, file ->
        fun document() = JSONObject(JSONObject(file.readText()).getString("payload"))
        fun rewrite(value: JSONObject) {
            val payload = value.toString()
            val hash = with(NativeSftpContent) { MessageDigest.getInstance("SHA-256").digest(payload.toByteArray()).toHex() }
            file.writeText(JSONObject().put("payload", payload).put("sha256", hash).toString())
        }
        val legacy = task().copy(mode = NativeSftpSync.Mode.BIDIRECTIONAL, deleteRemote = true, deleteDevice = true)
        store.add(legacy)
        assertEquals(5, document().getInt("version"))
        assertFalse(NativeSftpSchedules(file).list().single().deleteDirectories)
        store.remove(legacy)
        val task = legacy.copy(deleteDirectories = true)
        store.add(task)
        assertEquals(6, document().getInt("version"))
        assertEquals(task, NativeSftpSchedules(file).list().single())
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpSchedules.validate(task.copy(deleteRemote = false, deleteDevice = false))
        }
        assertThrows(IllegalArgumentException::class.java) { NativeSftpSchedules.validate(task.copy(verifyContents = false)) }
        val valid = document()
        for (version in 1..5) {
            rewrite(JSONObject(valid.toString()).put("version", version))
            assertThrows(IllegalStateException::class.java) { NativeSftpSchedules(file).list() }
        }
        rewrite(JSONObject(valid.toString()).apply { getJSONArray("tasks").getJSONObject(0).remove("deleteDirectories") })
        assertThrows(org.json.JSONException::class.java) { NativeSftpSchedules(file).list() }
        rewrite(valid)
        val edited = store.edit(task, "Preserved grant", 60, 10_000)
        assertTrue(edited.deleteDirectories)
        val claim = checkNotNull(store.runOnce(edited, 11_000).let { store.claimDue(11_000) })
        assertTrue(claim.deleteDirectories)
        NativeSftpSchedules(file).recoverInterrupted()
        val recovered = store.list().single()
        assertTrue(recovered.deleteDirectories)
        assertFalse(recovered.enabled || recovered.runOnce)
        assertEquals(NativeSftpSchedules.Result.INTERRUPTED, recovered.result)
    }

    @Test fun restorationGrantRequiresVersionSevenAndCannotAuthorizeDeletion() = withStore { store, file ->
        fun readPayload() = JSONObject(JSONObject(file.readText()).getString("payload"))
        fun rewrite(value: JSONObject) {
            val payload = value.toString()
            val hash = with(NativeSftpContent) { MessageDigest.getInstance("SHA-256").digest(payload.toByteArray()).toHex() }
            file.writeText(JSONObject().put("payload", payload).put("sha256", hash).toString())
        }
        val legacy = task().copy(updateExisting = true).also(store::add)
        assertFalse(NativeSftpSchedules(file).list().single().restoreMissing)
        store.remove(legacy)
        val row = task().copy(restoreMissing = true, mode = NativeSftpSync.Mode.BIDIRECTIONAL)
        store.add(row)
        assertEquals(7, readPayload().getInt("version"))
        assertEquals(row, NativeSftpSchedules(file).list().single())
        for (invalid in listOf(row.copy(verifyContents = false), row.copy(deleteRemote = true),
            row.copy(deleteDevice = true), row.copy(deleteDirectories = true)))
            assertThrows(IllegalArgumentException::class.java) { NativeSftpSchedules.validate(invalid) }
        val valid = readPayload()
        for (version in 1..6) {
            rewrite(JSONObject(valid.toString()).put("version", version))
            assertThrows(IllegalStateException::class.java) { NativeSftpSchedules(file).list() }
        }
        rewrite(JSONObject(valid.toString()).apply { getJSONArray("tasks").getJSONObject(0).remove("restoreMissing") })
        assertThrows(org.json.JSONException::class.java) { NativeSftpSchedules(file).list() }
        rewrite(valid)
        val edited = store.edit(row, "Restoration retained", 60, 10_000)
        val claim = checkNotNull(store.claimDue(store.runOnce(edited, 11_000).nextAt))
        assertTrue(claim.restoreMissing)
        NativeSftpSchedules(file).recoverInterrupted()
        val recovered = NativeSftpSchedules(file).list().single()
        assertTrue(recovered.restoreMissing)
        assertFalse(recovered.enabled || recovered.runOnce)
        assertEquals(NativeSftpSchedules.Result.INTERRUPTED, recovered.result)
    }

    @Test fun nestedScopesAndRemotePathsCannotBeScheduledTwice() = withStore { store, _ ->
        val parent = task()
        store.add(parent)
        assertThrows(IllegalArgumentException::class.java) {
            store.add(task().copy(id = UUID.randomUUID().toString(), trail = listOf(rootId)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            store.add(task().copy(id = UUID.randomUUID().toString(), connection = connection.copy(id = 8),
                trail = listOf(rootId, "different"), remoteRoot = "/remote/root/child"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            store.add(task().copy(id = UUID.randomUUID().toString(), remoteRoot = "/remote/../escape"))
        }
    }

    @Test fun dueClaimIsSingleAndSuccessSchedulesNextInterval() = withStore { store, _ ->
        val created = task()
        store.add(created)
        val enabled = store.enable(created, true, 10_000)
        assertNull(store.claimDue(9_999))
        val claim = store.claimDue(10_000)!!
        assertEquals(NativeSftpSchedules.Result.RUNNING, claim.result)
        assertFalse(claim.enabled)
        assertNull(store.claimDue(50_000))
        assertTrue(store.finish(claim, true, 20_000))
        val complete = store.list().single()
        assertTrue(complete.enabled)
        assertEquals(NativeSftpSchedules.Result.COMPLETE, complete.result)
        assertEquals(complete.nextAt, 20_000 + 15 * 60_000L)
        assertNull(store.claimDue(complete.nextAt - 1))
        assertNotNull(store.claimDue(complete.nextAt))
        assertNotEquals(enabled.revision, complete.revision)
    }

    @Test fun failurePausesAndNeverAutomaticallyRetries() = withStore { store, _ ->
        val row = task().also(store::add)
        val enabled = store.enable(row, true, 10_000)
        val claim = store.claimDue(10_000)!!
        assertTrue(store.finish(claim, false, 11_000))
        val failed = store.list().single()
        assertFalse(failed.enabled)
        assertEquals(NativeSftpSchedules.Result.ATTENTION, failed.result)
        assertNull(store.claimDue(Long.MAX_VALUE - 1))
        assertEquals(NativeSftpSchedules.Result.READY, store.enable(failed, true, 12_000).result)
        assertNotEquals(enabled.revision, failed.revision)
    }

    @Test fun pauseDeleteAndStaleCompletionCannotResurrectWork() = withStore { store, _ ->
        val row = task().also(store::add)
        val enabled = store.enable(row, true, 10_000)
        val claim = store.claimDue(10_000)!!
        val paused = store.enable(claim, false, 11_000)
        assertEquals(NativeSftpSchedules.Result.INTERRUPTED, paused.result)
        assertFalse(store.finish(claim, true, 12_000))
        val reenabled = store.enable(paused, true, 13_000)
        assertTrue(store.remove(reenabled).let { store.list().isEmpty() })
        assertNotEquals(enabled.revision, reenabled.revision)
    }

    @Test fun processRecoveryDoesNotReplayRunningClaim() = withStore { store, file ->
        val row = task().also(store::add)
        val enabled = store.enable(row, true, 10_000)
        store.claimDue(10_000)
        store.recoverInterrupted()
        val recovered = store.list().single()
        assertFalse(recovered.enabled)
        assertEquals(NativeSftpSchedules.Result.INTERRUPTED, recovered.result)
        assertNull(store.claimDue(Long.MAX_VALUE - 1))
        val bytes = file.readBytes()
        store.recoverInterrupted()
        assertArrayEquals(bytes, file.readBytes())
        assertNotEquals(enabled.revision, recovered.revision)
    }

    @Test fun oneOffSuccessAndFailureStayPausedWithoutReplay() = withStore { store, _ ->
        var row = task().also(store::add)
        for (success in listOf(true, false)) {
            val queued = store.runOnce(row, 10_000)
            assertFalse(queued.enabled)
            assertTrue(queued.runOnce)
            assertNull(store.claimDue(9_999))
            val claim = store.claimDue(10_000)!!
            assertTrue(claim.runOnce)
            assertNull(store.claimDue(11_000))
            assertTrue(store.finish(claim, success, 12_000))
            row = store.list().single()
            assertFalse(row.enabled || row.runOnce)
            assertEquals(if (success) NativeSftpSchedules.Result.COMPLETE else NativeSftpSchedules.Result.ATTENTION, row.result)
            assertNull(store.claimDue(Long.MAX_VALUE - 1))
            assertFalse(store.finish(claim, true, 13_000))
        }
    }

    @Test fun pauseAndDeleteCancelOneOffQueueAndLateCompletion() = withStore { store, _ ->
        val row = task().also(store::add)
        val queued = store.runOnce(row, 10_000)
        val paused = store.enable(queued, false, 11_000)
        assertFalse(paused.runOnce)
        assertNull(store.claimDue(Long.MAX_VALUE - 1))
        store.runOnce(paused, 12_000)
        val claim = store.claimDue(12_000)!!
        store.remove(claim)
        assertFalse(store.finish(claim, true, 13_000))
        assertTrue(store.list().isEmpty())
    }

    @Test fun oneOffCannotBeQueuedTwiceEditedWhileActiveOrReplayedAfterCrash() = withStore { store, file ->
        val row = task().also(store::add)
        val queued = store.runOnce(row, 10_000)
        assertThrows(IllegalStateException::class.java) { store.runOnce(queued, 11_000) }
        assertThrows(IllegalStateException::class.java) { store.runOnce(row, 11_000) }
        assertThrows(IllegalStateException::class.java) { store.edit(queued, "Changed", 60, 11_000) }
        val reopened = NativeSftpSchedules(file)
        assertTrue(reopened.list().single().runOnce)
        val claim = reopened.claimDue(10_000)!!
        assertThrows(IllegalStateException::class.java) { reopened.edit(claim, "Changed", 60, 11_000) }
        reopened.recoverInterrupted()
        val recovered = reopened.list().single()
        assertFalse(recovered.enabled || recovered.runOnce)
        assertEquals(NativeSftpSchedules.Result.INTERRUPTED, recovered.result)
        assertNull(reopened.claimDue(Long.MAX_VALUE - 1))
        assertFalse(reopened.finish(claim, true, 12_000))
    }

    @Test fun editPreservesGrantScopeAndPausedStateAndRejectsStaleOrInvalidChanges() = withStore { store, file ->
        val row = task().also(store::add)
        val edited = store.edit(row, "Renamed 中文", 360, 10_000)
        assertEquals(row.copy(name = "Renamed 中文", intervalMinutes = 360, nextAt = 10_000 + 360 * 60_000L,
            revision = row.revision + 1), edited)
        val bytes = file.readBytes()
        assertThrows(IllegalStateException::class.java) { store.edit(row, "Stale", 60, 11_000) }
        for (invalid in listOf("", "   ", "a\nb", "x".repeat(257))) {
            assertThrows(IllegalArgumentException::class.java) { store.edit(edited, invalid, 60, 11_000) }
        }
        assertThrows(IllegalArgumentException::class.java) { store.edit(edited, "Name", 5, 11_000) }
        assertArrayEquals(bytes, file.readBytes())
        val enabled = store.enable(edited, true, 12_000)
        assertThrows(IllegalStateException::class.java) { store.edit(enabled, "Name", 15, 13_000) }
    }

    @Test fun versionOneMigratesAndVersionTwoRequiresExplicitOneOffState() = withStore { store, file ->
        val row = task().also(store::add)
        fun payload() = JSONObject(JSONObject(file.readText()).getString("payload"))
        fun rewrite(value: JSONObject) {
            val content = value.toString()
            val digest = with(NativeSftpContent) {
                MessageDigest.getInstance("SHA-256").digest(content.toByteArray()).toHex()
            }
            file.writeText(JSONObject().put("payload", content).put("sha256", digest).toString())
        }
        val old = payload().put("version", 1)
        old.getJSONArray("tasks").getJSONObject(0).remove("runOnce")
        rewrite(old)
        assertEquals(listOf(row), store.list())
        store.edit(row, "Migrated", 60, 10_000)
        assertEquals(2, payload().getInt("version"))
        val missing = payload()
        missing.getJSONArray("tasks").getJSONObject(0).remove("runOnce")
        rewrite(missing)
        assertThrows(Exception::class.java) { store.list() }
    }

    @Test fun corruptedStorageSymlinksAndIncompleteWritesFailClosed() = withStore { store, file ->
        store.add(task())
        file.writeText("damaged")
        assertThrows(Exception::class.java) { store.list() }
        file.delete()
        File(file.path + ".new").writeText("incomplete")
        assertThrows(IllegalStateException::class.java) { store.list() }
        File(file.path + ".new").delete()
        try {
            Os.symlink(file.path + ".new", file.path)
            assertThrows(IllegalStateException::class.java) { store.add(task()) }
        } catch (error: android.system.ErrnoException) {
            if (error.errno !in listOf(OsConstants.EPERM, OsConstants.EACCES, OsConstants.EOPNOTSUPP))
                throw error
        }
    }
}
