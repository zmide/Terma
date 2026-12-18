package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import android.system.Os
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.UUID
import java.security.MessageDigest
import org.json.JSONObject

class NativeSftpRecoveryScopeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val root = DocumentsContract.buildTreeDocumentUri(
        "com.android.externalstorage.documents", "primary:Terma")
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "fixture")
    private val identity = "a".repeat(64)
    private val parent = listOf("primary:Terma")
    private val firstChild = parent + "primary:Terma/a"
    private val secondChild = parent + "primary:Terma/b"

    private fun withRecovery(block: (NativeSftpRecovery, File) -> Unit) {
        val directory = File(context.noBackupFilesDir, "sftp-recovery-scope-" + UUID.randomUUID())
        assertTrue(directory.mkdirs())
        try {
            val file = File(directory, "recovery.json")
            block(NativeSftpRecovery(file), file)
        } finally {
            assertTrue(directory.deleteRecursively())
        }
    }

    private fun record(trail: List<String>?, remoteRoot: String = "/remote") =
        NativeSftpRecovery.Record(
            UUID.randomUUID().toString(), root, trail?.last() ?: "primary:Terma",
            connection, identity, remoteRoot, upload = false,
            selection = NativeSftpCopies.Selection.NEW_BRANCHES, paths = listOf("file.txt"), createdAt = 1,
            localTrail = trail)

    @Test fun disjointSiblingDirectoriesMayHaveIndependentRecoveryRecords() = withRecovery { recovery, _ ->
        recovery.begin(record(firstChild, "/remote/a"))
        recovery.begin(record(secondChild, "/remote/b"))
        assertEquals(2, recovery.list().size)
    }

    @Test fun parentAndChildDirectoriesCannotHaveConcurrentRecoveryRecords() = withRecovery { recovery, _ ->
        recovery.begin(record(parent, "/remote/a"))
        assertThrows(IllegalStateException::class.java) {
            recovery.begin(record(firstChild, "/remote/b"))
        }
        assertEquals(1, recovery.list().size)
    }

    @Test fun sameRemoteDirectoryStillBlocksDifferentLocalSiblings() = withRecovery { recovery, _ ->
        recovery.begin(record(firstChild, "/remote/shared"))
        assertThrows(IllegalStateException::class.java) {
            recovery.begin(record(secondChild, "/remote/shared"))
        }
    }

    @Test fun legacyRecordsWithoutTrailRemainConservativelyScoped() = withRecovery { recovery, _ ->
        val legacy = record(null, "/remote/legacy")
        recovery.begin(legacy)
        assertEquals(listOf(legacy), recovery.overlapping(root, connection, "/remote/legacy", secondChild))
        assertThrows(IllegalStateException::class.java) {
            recovery.begin(record(secondChild, "/remote/legacy"))
        }
        assertFalse(recovery.list().isEmpty())
    }

    @Test fun acknowledgementRejectsAnotherKnownLocalDirectoryAndAcceptsOriginalScope() =
        withRecovery { recovery, _ ->
            val original = record(firstChild)
            recovery.begin(original)
            val expected = recovery.overlapping(root, connection, original.remoteRoot, firstChild)
            val plan = NativeSftpSync.Plan(connection, 0, 0, emptyList(),
                remoteRoot = original.remoteRoot, identity = identity)

            assertThrows(IllegalStateException::class.java) {
                recovery.acknowledge(expected, setOf(original.id), root, original.directory,
                    plan, localTrail = secondChild)
            }
            assertEquals(listOf(original), recovery.list())

            recovery.acknowledge(expected, setOf(original.id), root, original.directory,
                plan, localTrail = firstChild)
            assertTrue(recovery.list().isEmpty())
        }

    @Test fun reopeningStorageKeepsWriteBarrierUntilExactCompletion() = withRecovery { recovery, file ->
        val pending = record(firstChild)
        recovery.begin(pending)
        val reopened = NativeSftpRecovery(file)
        assertEquals(listOf(pending), reopened.list())
        assertThrows(IllegalStateException::class.java) {
            reopened.requireClear(root, connection, "/remote", localTrail = firstChild)
        }
        reopened.requireClear(root, connection, "/remote", ownId = pending.id, localTrail = firstChild)
        assertThrows(IllegalStateException::class.java) {
            reopened.complete(pending.copy(paths = listOf("different.txt")))
        }
        assertEquals(listOf(pending), reopened.list())
        reopened.complete(pending)
        NativeSftpRecovery(file).requireClear(root, connection, "/remote", localTrail = firstChild)
    }

    @Test fun staleReviewCannotClearAReplacementOperation() = withRecovery { recovery, _ ->
        val original = record(firstChild)
        recovery.begin(original)
        val snapshot = recovery.list()
        recovery.complete(original)
        val replacement = record(firstChild)
        recovery.begin(replacement)
        val plan = NativeSftpSync.Plan(connection, 0, 0, emptyList(), remoteRoot = "/remote", identity = identity)
        assertThrows(IllegalStateException::class.java) {
            recovery.acknowledge(snapshot, setOf(original.id), root, original.directory, plan, firstChild)
        }
        assertEquals(listOf(replacement), recovery.list())
    }

    @Test fun damagedOrOrphanedStorageFailsClosedWithoutDroppingEvidence() = withRecovery { recovery, file ->
        recovery.begin(record(firstChild))
        val envelope = JSONObject(file.readText()).put("sha256", "0".repeat(64)).toString()
        file.writeText(envelope)
        assertThrows(IllegalStateException::class.java) {
            NativeSftpRecovery(file).requireClear(root, connection, "/remote", localTrail = firstChild)
        }
        assertEquals(envelope, file.readText())
        assertTrue(file.renameTo(File(file.path + ".new")))
        assertThrows(IllegalStateException::class.java) { NativeSftpRecovery(file).list() }
        assertEquals(envelope, File(file.path + ".new").readText())
    }

    @Test fun atomicBackupRestoresTheUnfinishedWriteBarrier() = withRecovery { recovery, file ->
        val pending = record(firstChild)
        recovery.begin(pending)
        assertTrue(file.renameTo(File(file.path + ".bak")))
        assertEquals(listOf(pending), NativeSftpRecovery(file).list())
        assertThrows(IllegalStateException::class.java) {
            NativeSftpRecovery(file).requireClear(root, connection, "/remote", localTrail = firstChild)
        }
    }

    @Test fun validChecksumDoesNotAuthorizeUnsafePaths() = withRecovery { recovery, file ->
        recovery.begin(record(firstChild))
        val payload = JSONObject(JSONObject(file.readText()).getString("payload"))
        payload.getJSONArray("records").getJSONObject(0).getJSONArray("paths").put(0, "../escape")
        val content = payload.toString()
        val digest = MessageDigest.getInstance("SHA-256").digest(content.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        file.writeText(JSONObject().put("payload", content).put("sha256", digest).toString())
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpRecovery(file).requireClear(root, connection, "/remote", localTrail = firstChild)
        }
    }

    @Test fun linkedStorageIsRejectedAndUnrelatedFileSurvives() = withRecovery { recovery, file ->
        val other = File(file.parentFile, "keep.txt").apply { writeText("keep") }
        Os.symlink(other.absolutePath, file.absolutePath)
        assertThrows(IllegalStateException::class.java) { recovery.list() }
        assertEquals("keep", other.readText())
    }
}
