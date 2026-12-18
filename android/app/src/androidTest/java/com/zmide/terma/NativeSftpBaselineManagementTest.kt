package com.zmide.terma

import android.system.Os
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.UUID

class NativeSftpBaselineManagementTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val first = "a".repeat(64)
    private val second = "b".repeat(64)
    private fun record(key: String, savedAt: Long = 1) = NativeSftpBaseline.Record(key, savedAt, emptyMap())
    private fun withStore(block: (NativeSftpBaseline, File) -> Unit) {
        val directory = File(context.noBackupFilesDir, "baseline-management-test-" + UUID.randomUUID())
        try { block(NativeSftpBaseline(directory), directory) }
        finally { if (directory.exists()) assertTrue(directory.deleteRecursively()) }
    }

    @Test fun oldScopesRemainDiscoverableAndSelectedRemovalPreservesOtherFiles() = withStore { store, directory ->
        assertTrue(store.summaries().isEmpty())
        store.save(record(first))
        store.save(record(second, 2))
        File(directory, "unrelated.txt").writeText("keep")
        val entries = store.summaries()
        assertEquals(listOf(second, first), entries.map { it.key })
        assertTrue(entries.all { it.status == NativeSftpBaseline.Status.LOADED && it.entries == 0 })
        store.clearSelected(listOf(entries.first()))
        assertEquals(listOf(first), store.summaries().map { it.key })
        assertEquals("keep", File(directory, "unrelated.txt").readText())
        assertEquals(NativeSftpBaseline.Status.LOADED, store.load(first).status)
    }

    @Test fun staleSelectionIsRejectedBeforeDeletingAnyOfTheBatch() = withStore { store, directory ->
        store.save(record(first))
        store.save(record(second))
        val selected = store.summaries()
        store.save(record(second, 2))
        assertThrows(IllegalStateException::class.java) { store.clearSelected(selected) }
        assertEquals(2, store.summaries().size)
        assertEquals(2L, store.load(second).record?.savedAt)
        File(directory, "$first.json").writeText("damaged after selection")
        assertThrows(IllegalStateException::class.java) { store.clearSelected(selected.filter { it.key == first }) }
        assertEquals(2, store.summaries().size)
        store.clearSelected(store.summaries())
        assertTrue(store.summaries().isEmpty())
    }

    @Test fun damagedOversizedAndIncompleteCheckpointsCanBeSelectedAndCleared() = withStore { store, directory ->
        directory.mkdirs()
        File(directory, "$first.json").writeText("x".repeat(NativeSftpBaseline.MAX_BYTES + 1))
        File(directory, "$second.json.new").writeText("interrupted")
        val entries = store.summaries()
        assertEquals(2, entries.size)
        assertTrue(entries.all { it.status == NativeSftpBaseline.Status.CORRUPTED && it.savedAt == null && it.entries == null })
        store.clearSelected(entries)
        assertTrue(checkNotNull(directory.listFiles()).isEmpty())
    }

    @Test fun atomicBackupCountsAsOneCheckpointAndCanBeRecoveredBeforeSelection() = withStore { store, directory ->
        for (index in 0 until NativeSftpBaseline.MAX_RECORDS) store.save(record(index.toString(16).padStart(64, '0')))
        val key = "0".repeat(64)
        assertTrue(File(directory, "$key.json").renameTo(File(directory, "$key.json.bak")))
        File(directory, "$key.json").writeText("interrupted")
        store.save(record(key, 2))
        assertEquals(NativeSftpBaseline.MAX_RECORDS, store.summaries().size)
        store.clearSelected(store.summaries().take(1))
        store.save(record(first))
        assertEquals(NativeSftpBaseline.MAX_RECORDS, store.summaries().size)
    }

    @Test fun invalidOrDuplicateSelectionAndSymbolicLinksNeverExpandRemovalScope() = withStore { store, directory ->
        store.save(record(first))
        val entry = store.summaries().single()
        assertThrows(IllegalArgumentException::class.java) { store.clearSelected(emptyList()) }
        assertThrows(IllegalArgumentException::class.java) { store.clearSelected(listOf(entry, entry)) }
        assertThrows(IllegalArgumentException::class.java) {
            store.clearSelected(listOf(entry.copy(key = "../outside")))
        }
        val outside = File(context.noBackupFilesDir, "baseline-outside-" + UUID.randomUUID()).apply { writeText("keep") }
        val linked = File(directory, "$second.json")
        try {
            Os.symlink(outside.absolutePath, linked.absolutePath)
            assertThrows(IllegalStateException::class.java) { store.summaries() }
            assertThrows(IllegalStateException::class.java) { store.clear(second) }
            assertEquals("keep", outside.readText())
        } finally {
            val linkRemoved = !linked.exists() || linked.delete()
            val outsideRemoved = outside.delete()
            assertTrue(linkRemoved)
            assertTrue(outsideRemoved)
        }
        assertEquals(NativeSftpBaseline.Status.LOADED, store.load(first).status)
    }

    @Test fun hardLinksAreRejectedWhenThePlatformAllowsTheirCreation() = withStore { store, directory ->
        store.save(record(first))
        val outside = File(context.noBackupFilesDir, "baseline-outside-" + UUID.randomUUID()).apply { writeText("keep") }
        val linked = File(directory, "$second.json")
        try {
            try { Os.link(outside.absolutePath, linked.absolutePath) }
            catch (error: android.system.ErrnoException) {
                if (error.errno !in listOf(OsConstants.EACCES, OsConstants.EPERM)) throw error
                println("LIMIT: This Android platform denied hard-link fixture creation; hard-link rejection is not verified.")
                org.junit.Assume.assumeNoException(error)
            }
            assertThrows(IllegalStateException::class.java) { store.summaries() }
            assertThrows(IllegalStateException::class.java) { store.clear(second) }
            assertEquals("keep", outside.readText())
        } finally {
            val linkRemoved = !linked.exists() || linked.delete()
            val outsideRemoved = outside.delete()
            assertTrue(linkRemoved)
            assertTrue(outsideRemoved)
        }
    }
}
