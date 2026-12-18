package com.zmide.terma

import android.net.Uri
import org.junit.Assert.*
import org.junit.Test

class NativeSftpDeletionsTest {
    private val connection = NativeSftpSync.Connection(11, "Deletion fixture", "example.test", 22, "fixture")
    private val root = Uri.parse("content://fixture/tree/selected")
    private val hash = "a".repeat(64)
    private val local = NativeSftpSync.Node("local-file", null, false, 4, 10)
    private val remote = NativeSftpSync.Node(null, "/remote/kept.txt", false, 4, 10)
    private fun comparison(localEntries: Map<String, NativeSftpSync.Node>,
        remoteEntries: Map<String, NativeSftpSync.Node>): NativeSftpBaseline.Comparison {
        val content = NativeSftpContent.Report(emptyMap(), emptyMap())
        val plan = NativeSftpSync.Plan(connection, localEntries.size, remoteEntries.size,
            NativeSftpSync.plan(localEntries, remoteEntries, NativeSftpSync.Mode.BIDIRECTIONAL),
            "/remote", localEntries, remoteEntries, NativeSftpSync.Mode.BIDIRECTIONAL, content,
            NativeSftpBaseline.identity(connection, listOf(connection)))
        val record = NativeSftpBaseline.Record(
            NativeSftpBaseline.key(root, "selected", "/remote", NativeSftpSync.Mode.BIDIRECTIONAL,
                checkNotNull(plan.identity)),
            1, mapOf("kept.txt" to NativeSftpBaseline.Entry(false, hash)))
        return NativeSftpBaseline.Comparison(
            plan.copy(actions = NativeSftpBaseline.actions(plan, record)),
            record.key, NativeSftpBaseline.Loaded(NativeSftpBaseline.Status.LOADED, record))
    }

    @Test fun onlyTheMissingRegularCounterpartIsEligible() {
        val missingOnDevice = comparison(emptyMap(), mapOf("kept.txt" to remote))
        val restoreDevice = NativeSftpDeletions.selected(missingOnDevice.plan, missingOnDevice, false, null)
        val restoreRemote = NativeSftpDeletions.selected(missingOnDevice.plan, missingOnDevice, true, null)
        assertTrue(restoreDevice.isEmpty())
        assertEquals(listOf("kept.txt"), restoreRemote.map { it.relative })

        val missingOnRemote = comparison(mapOf("kept.txt" to local), emptyMap())
        assertEquals(listOf("kept.txt"),
            NativeSftpDeletions.selected(missingOnRemote.plan, missingOnRemote, false, null).map { it.relative })
        assertTrue(NativeSftpDeletions.selected(missingOnRemote.plan, missingOnRemote, true, null).isEmpty())
    }

    @Test fun selectionIsExplicitAndBaselineMustBeLoaded() {
        val comparison = comparison(emptyMap(), mapOf("kept.txt" to remote))
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpDeletions.selected(comparison.plan, comparison, false, setOf("other.txt"))
        }
        val missing = comparison.copy(loaded = NativeSftpBaseline.Loaded(NativeSftpBaseline.Status.MISSING))
        assertTrue(NativeSftpDeletions.selected(missing.plan, missing, false, null).isEmpty())
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpDeletions.selected(comparison.plan, comparison, false, emptySet())
        }
    }

    @Test fun unsafeCounterpartsAndDirectoryDeletionAreExcluded() {
        val original = comparison(emptyMap(), mapOf("kept.txt" to remote))
        for (node in listOf(remote.copy(directory = true), remote.copy(size = null),
            remote.copy(size = NativeSftpContent.MAX_FILE_BYTES + 1), remote.copy(modifiedAtSeconds = null))) {
            val changed = original.plan.copy(remoteEntries = mapOf("kept.txt" to node),
                actions = listOf(original.plan.actions.single().copy(remote = node)))
            assertTrue(NativeSftpDeletions.selected(changed, original, true, null).isEmpty())
        }
        val corrupted = original.copy(loaded = original.loaded.copy(status = NativeSftpBaseline.Status.CORRUPTED))
        assertTrue(NativeSftpDeletions.selected(original.plan, corrupted, true, null).isEmpty())
        val untracked = original.copy(loaded = original.loaded.copy(
            record = original.loaded.record!!.copy(entries = emptyMap())))
        assertTrue(NativeSftpDeletions.selected(original.plan, untracked, true, null).isEmpty())
    }

    @Test fun verificationBudgetIncludesBothTheCounterpartAndBackup() {
        val original = comparison(emptyMap(), mapOf("kept.txt" to remote))
        val nodes = (1..5).associate { index ->
            "file-$index" to remote.copy(remotePath = "/remote/file-$index",
                size = NativeSftpContent.MAX_FILE_BYTES)
        }
        val record = original.loaded.record!!.copy(entries =
            nodes.mapValues { NativeSftpBaseline.Entry(false, hash) })
        val plan = original.plan.copy(remoteEntries = nodes,
            actions = NativeSftpSync.plan(emptyMap(), nodes, NativeSftpSync.Mode.BIDIRECTIONAL))
        val baseline = original.copy(plan = plan, loaded = original.loaded.copy(record = record))
        val selected = NativeSftpDeletions.selected(plan, baseline, true, null)
        NativeSftpDeletions.validate(plan, selected.take(4), true, baseline)
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpDeletions.validate(plan, selected, true, baseline)
        }
    }

    private fun tree(upload: Boolean = true): NativeSftpBaseline.Comparison {
        val nodes = mapOf("tree" to remote.copy(remotePath = "/remote/tree", directory = true, size = null,
            modifiedAtSeconds = null), "tree/empty" to remote.copy(remotePath = "/remote/tree/empty",
            directory = true, size = null, modifiedAtSeconds = null),
            "tree/文件.txt" to remote.copy(remotePath = "/remote/tree/文件.txt"),
            "tree/zero.txt" to remote.copy(remotePath = "/remote/tree/zero.txt", size = 0))
        val localNodes = nodes.mapValues { (path, node) -> node.copy(id = "local-$path", remotePath = null) }
        val current = comparison(if (upload) emptyMap() else localNodes, if (upload) nodes else emptyMap())
        val record = current.loaded.record!!.copy(entries = nodes.mapValues { (_, node) ->
            NativeSftpBaseline.Entry(node.directory, if (node.directory) null else hash)
        })
        return current.copy(loaded = current.loaded.copy(record = record))
    }

    @Test fun wholeMissingSubtreeIsOneExplicitChoiceInEitherDirection() {
        for (upload in listOf(false, true)) {
            val comparison = tree(upload)
            val chosen = NativeSftpDeletions.selected(comparison.plan, comparison, upload, null)
            assertEquals(listOf("tree"), chosen.map { it.relative })
            NativeSftpDeletions.validate(comparison.plan, chosen, upload, comparison)
            assertThrows(IllegalArgumentException::class.java) {
                NativeSftpDeletions.selected(comparison.plan, comparison, upload, setOf("tree/文件.txt"))
            }
            assertTrue(NativeSftpDeletions.selected(comparison.plan, comparison, !upload, null).isEmpty())
        }
    }

    @Test fun incompleteChangedOrAmbiguousSubtreesAreNeverEligible() {
        val comparison = tree()
        val nodes = comparison.plan.remoteEntries
        for (changed in listOf(nodes - "tree/empty",
            nodes + ("tree/untracked" to remote.copy(remotePath = "/remote/tree/untracked")),
            nodes + ("tree/文件.txt" to nodes.getValue("tree/文件.txt").copy(directory = true)),
            nodes + ("tree/zero.txt" to nodes.getValue("tree/zero.txt").copy(size = null)),
            nodes + ("tree/zero.txt" to nodes.getValue("tree/zero.txt").copy(modifiedAtSeconds = null)),
            nodes + ("TREE" to nodes.getValue("tree")))) {
            assertTrue(NativeSftpDeletions.selected(comparison.plan.copy(remoteEntries = changed),
                comparison, true, null).isEmpty())
        }
        val appeared = comparison.plan.copy(localEntries =
            mapOf("tree" to local.copy(directory = true, size = null, modifiedAtSeconds = null)))
        assertFalse(NativeSftpDeletions.selected(appeared, comparison, true, null).any { it.relative == "tree" })
    }

    @Test fun directoryBudgetIncludesEveryDescendantAndRejectsForgedSelection() {
        val comparison = tree()
        val nodes = comparison.plan.remoteEntries + (1..5).associate {
            "tree/big-$it" to remote.copy(remotePath = "/remote/tree/big-$it",
                size = NativeSftpContent.MAX_FILE_BYTES)
        }
        val record = comparison.loaded.record!!.copy(entries = nodes.mapValues { (_, node) ->
            NativeSftpBaseline.Entry(node.directory, if (node.directory) null else hash)
        })
        val plan = comparison.plan.copy(remoteEntries = nodes)
        val updated = comparison.copy(plan = plan, loaded = comparison.loaded.copy(record = record))
        val selected = NativeSftpDeletions.selected(plan, updated, true, null)
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpDeletions.validate(plan, selected, true, updated)
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpDeletions.validate(plan, listOf(selected.single().copy(relative = "../tree")), true, updated)
        }
    }

    @Test fun existingScheduledFileGrantsCannotAuthorizeAWholeDirectory() {
        val comparison = tree()
        val task = NativeSftpSchedules.Task(java.util.UUID.randomUUID().toString(), "Fixture", root,
            listOf("selected"), connection, "a".repeat(64), "/remote", NativeSftpSync.Mode.BIDIRECTIONAL,
            15, true, false, 1, deleteRemote = true)
        assertThrows(IllegalStateException::class.java) {
            NativeSftpScheduledDeletions.candidates(task, NativeSftpBaseline.Snapshot(comparison, "a".repeat(64)))
        }
    }

    private fun directoryTask() = NativeSftpSchedules.Task(java.util.UUID.randomUUID().toString(),
        "Fixture", Uri.parse("content://com.android.externalstorage.documents/tree/selected"),
        listOf("selected"), connection, "a".repeat(64), "/remote",
        NativeSftpSync.Mode.BIDIRECTIONAL, 15, true, false, 1,
        deleteRemote = true, deleteDevice = true, deleteDirectories = true)

    private fun withTracked(comparison: NativeSftpBaseline.Comparison, count: Int): NativeSftpBaseline.Comparison {
        val record = comparison.loaded.record!!
        return comparison.copy(loaded = comparison.loaded.copy(record = record.copy(entries =
            record.entries + (1..count).associate { "tracked-$it" to NativeSftpBaseline.Entry(false, hash) })))
    }

    @Test fun directoryPolicyCountsEveryDescendantAndAcceptsOnlyASeparateGrant() {
        val comparison = withTracked(tree(), 16)
        val task = directoryTask()
        val snapshot = NativeSftpBaseline.Snapshot(comparison, "a".repeat(64))
        assertEquals(listOf("tree"), NativeSftpScheduledDeletions.candidates(task, snapshot)
            .getValue(true).map { it.relative })
        assertThrows(IllegalStateException::class.java) {
            NativeSftpScheduledDeletions.candidates(task.copy(deleteDirectories = false), snapshot)
        }
        assertThrows(IllegalStateException::class.java) {
            NativeSftpScheduledDeletions.candidates(task,
                snapshot.copy(comparison = withTracked(tree(), 15))) // 4 of 19 total entries exceeds 20%.
        }
        val larger = comparison.plan.remoteEntries + (1..7).associate {
            "tree/empty-$it" to remote.copy(remotePath = "/remote/tree/empty-$it",
                directory = true, size = null, modifiedAtSeconds = null)
        }
        val baseline = comparison.loaded.record!!.copy(entries = comparison.loaded.record!!.entries +
            (1..7).associate { "tree/empty-$it" to NativeSftpBaseline.Entry(true, null) } +
            (1..100).associate { "tracked-$it" to NativeSftpBaseline.Entry(false, hash) })
        assertThrows(IllegalStateException::class.java) {
            NativeSftpScheduledDeletions.candidates(task, snapshot.copy(comparison = comparison.copy(
                plan = comparison.plan.copy(remoteEntries = larger), loaded = comparison.loaded.copy(record = baseline))))
        }
    }

    @Test fun emptyDirectoryLimitIsCombinedAcrossBothDirections() {
        val original = tree()
        val local = mapOf("device" to this.local.copy(directory = true, size = null, modifiedAtSeconds = null))
        val remote = (1..2).associate { "remote-$it" to this.remote.copy(remotePath = "/remote/remote-$it",
            directory = true, size = null, modifiedAtSeconds = null) }
        val entries = (local.keys + remote.keys).associateWith { NativeSftpBaseline.Entry(true, null) } +
            (1..20).associate { "kept-$it" to NativeSftpBaseline.Entry(true, null) }
        val plan = original.plan.copy(localEntries = local, remoteEntries = remote,
            actions = NativeSftpSync.plan(local, remote, original.plan.mode))
        val comparison = original.copy(plan = plan, loaded = original.loaded.copy(
            record = original.loaded.record!!.copy(entries = entries)))
        val snapshot = NativeSftpBaseline.Snapshot(comparison, "a".repeat(64))
        assertThrows(IllegalStateException::class.java) {
            NativeSftpScheduledDeletions.candidates(directoryTask(), snapshot)
        }
        assertEquals(2, NativeSftpScheduledDeletions.candidates(directoryTask().copy(deleteDevice = false), snapshot)
            .getValue(true).size)
    }
}
