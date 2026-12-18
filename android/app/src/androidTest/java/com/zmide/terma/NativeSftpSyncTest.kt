package com.zmide.terma

import org.junit.Assert.*
import org.junit.Test

class NativeSftpSyncTest {
    private fun file(size: Long, modified: Long? = 100) =
        NativeSftpSync.Node("local-id", null, false, size, modified)

    private fun remote(size: Long, modified: Long? = 100) =
        NativeSftpSync.Node(null, "/srv/data/file.txt", false, size, modified)

    @Test fun unchangedFilesRequireReliableMatchingMetadata() {
        assertTrue(NativeSftpSync.plan(mapOf("file.txt" to file(10)),
            mapOf("file.txt" to remote(10, 102)), NativeSftpSync.Mode.BIDIRECTIONAL).isEmpty())
        val uncertain = NativeSftpSync.plan(mapOf("file.txt" to file(10, null)),
            mapOf("file.txt" to remote(10, null)), NativeSftpSync.Mode.BIDIRECTIONAL)
        assertEquals(NativeSftpSync.ActionType.CONFLICT, uncertain.single().type)
    }

    @Test fun bidirectionalModeChoosesUnambiguousNewerSide() {
        val upload = NativeSftpSync.plan(mapOf("file.txt" to file(20, 104)),
            mapOf("file.txt" to remote(10, 100)), NativeSftpSync.Mode.BIDIRECTIONAL)
        assertEquals(NativeSftpSync.ActionType.UPLOAD, upload.single().type)
        val download = NativeSftpSync.plan(mapOf("file.txt" to file(10, 100)),
            mapOf("file.txt" to remote(20, 104)), NativeSftpSync.Mode.BIDIRECTIONAL)
        assertEquals(NativeSftpSync.ActionType.DOWNLOAD, download.single().type)
    }

    @Test fun closeTimestampsAndEqualAgeDifferencesBecomeConflicts() {
        val conflict = NativeSftpSync.plan(mapOf("file.txt" to file(11, 100)),
            mapOf("file.txt" to remote(10, 101)), NativeSftpSync.Mode.BIDIRECTIONAL)
        assertEquals(NativeSftpSync.ActionType.CONFLICT, conflict.single().type)
    }

    @Test fun oneWayModesNeverScheduleTheOppositeTransfer() {
        assertTrue(NativeSftpSync.plan(emptyMap(), mapOf("remote.txt" to remote(1)),
            NativeSftpSync.Mode.UPLOAD).isEmpty())
        assertTrue(NativeSftpSync.plan(mapOf("local.txt" to file(1)), emptyMap(),
            NativeSftpSync.Mode.DOWNLOAD).isEmpty())
        assertEquals(NativeSftpSync.ActionType.UPLOAD, NativeSftpSync.plan(
            mapOf("local.txt" to file(1)), emptyMap(), NativeSftpSync.Mode.BIDIRECTIONAL).single().type)
    }

    @Test fun typeCollisionIsConflictAndNoDeleteActionExists() {
        val localDirectory = NativeSftpSync.Node("folder-id", null, true, null, null)
        val remoteFile = remote(1)
        val collision = NativeSftpSync.plan(mapOf("same" to localDirectory),
            mapOf("same" to remoteFile), NativeSftpSync.Mode.BIDIRECTIONAL)
        assertEquals(NativeSftpSync.ActionType.CONFLICT, collision.single().type)
        assertFalse(collision.any { it.type.name.contains("DELETE") })
        val descendants = NativeSftpSync.plan(mapOf("same" to localDirectory, "same/child" to file(1)),
            mapOf("same" to remoteFile), NativeSftpSync.Mode.UPLOAD)
        assertEquals(listOf("same"), descendants.map { it.relative })
        assertEquals(NativeSftpSync.Reason.TYPE_COLLISION, descendants.single().reason)
    }

    @Test fun comparisonRejectsOversizedPlans() {
        val values = (0..NativeSftpSync.MAX_ENTRIES).associate { "file-$it" to file(1) }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpSync.plan(values, emptyMap(), NativeSftpSync.Mode.BIDIRECTIONAL)
        }
    }
}
