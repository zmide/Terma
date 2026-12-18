package com.zmide.terma

import org.junit.Assert.*
import org.junit.Test

class NativeSftpRestoreTest {
    private val file = NativeSftpSync.Node("local-id", null, false, 5, 100)
    private val directory = file.copy(directory = true, size = null, modifiedAtSeconds = null)
    private val remote = file.copy(id = null, remotePath = "/remote/file")
    private val connection = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester")
    private fun record(entries: Map<String, NativeSftpSync.Node>) = NativeSftpBaseline.Record("a".repeat(64), 1,
        entries.mapValues { (_, node) -> NativeSftpBaseline.Entry(node.directory, if (node.directory) null else "b".repeat(64)) })
    private fun plan(local: Map<String, NativeSftpSync.Node>, other: Map<String, NativeSftpSync.Node>,
        mode: NativeSftpSync.Mode = NativeSftpSync.Mode.BIDIRECTIONAL): NativeSftpSync.Plan {
        val raw = NativeSftpSync.Plan(connection, local.size, other.size,
            NativeSftpSync.plan(local, other, mode), "/remote", local, other, mode)
        return raw.copy(actions = NativeSftpBaseline.actions(raw, record(local + other)))
    }

    @Test fun restorationSelectsCompleteTrackedFoldersIncludingEmptyDescendants() {
        for (upload in listOf(false, true)) {
            val sources = mapOf("folder" to directory, "folder/file" to file,
                "folder/empty" to directory.copy(id = "empty-id"), "other" to file.copy(id = "other-id"))
                .mapValues { (path, node) -> if (upload) node else node.copy(id = null, remotePath = "/remote/$path") }
            val selected = if (upload) plan(sources, emptyMap()) else plan(emptyMap(), sources)
            val baseline = record(sources)
            assertEquals(sources.keys, NativeSftpCopies.restoreCandidates(selected, upload, baseline).map { it.relative }.toSet())
            assertEquals(setOf("folder", "folder/file", "folder/empty"), NativeSftpCopies.selectedActions(selected, upload,
                NativeSftpCopies.Selection.RESTORE_MISSING, setOf("folder"), baseline).map { it.relative }.toSet())
            assertThrows(IllegalArgumentException::class.java) {
                NativeSftpCopies.selectedActions(selected, upload, NativeSftpCopies.Selection.RESTORE_MISSING,
                    setOf("folder/file"), baseline)
            }
            assertEquals(listOf("other"), NativeSftpCopies.restoreCandidates(selected, upload).map { it.relative })
        }
    }

    @Test fun restorationRejectsIncompleteUntrackedOrTypeChangedFolderHistory() {
        for (upload in listOf(false, true)) {
            val sources = mapOf("folder" to directory, "folder/file" to file, "folder/empty" to directory)
                .mapValues { (path, node) -> if (upload) node else node.copy(id = null, remotePath = "/remote/$path") }
            val selected = if (upload) plan(sources, emptyMap()) else plan(emptyMap(), sources)
            val baseline = record(sources)
            val invalid = listOf(baseline.copy(entries = baseline.entries - "folder/empty"),
                baseline.copy(entries = baseline.entries + ("folder/lost-on-both" to NativeSftpBaseline.Entry(false, "b".repeat(64)))),
                baseline.copy(entries = baseline.entries + ("folder/file" to NativeSftpBaseline.Entry(true, null))))
            for (changed in invalid) assertTrue(NativeSftpCopies.restoreCandidates(selected, upload, changed).isEmpty())
            val partial = selected.copy(actions = selected.actions.filter { it.relative != "folder/empty" })
            assertTrue(NativeSftpCopies.restoreCandidates(partial, upload, baseline).isEmpty())
            val occupied = mapOf("FOLDER" to directory)
            val collision = if (upload) selected.copy(remoteEntries = occupied) else selected.copy(localEntries = occupied)
            assertTrue(NativeSftpCopies.restoreCandidates(collision, upload, baseline).isEmpty())
        }
    }

    @Test fun restorationIsExplicitDirectionalAndExcludedFromNormalCopies() {
        for (upload in listOf(false, true)) for (mode in NativeSftpSync.Mode.values()) {
            val selected = if (upload) plan(mapOf("file" to file), emptyMap(), mode)
                else plan(emptyMap(), mapOf("file" to remote), mode)
            assertTrue(NativeSftpCopies.candidates(selected).isEmpty())
            assertTrue(NativeSftpCopies.uploadCandidates(selected).isEmpty())
            assertTrue(selected.actions.all { it.type == NativeSftpSync.ActionType.CONFLICT })
            val allowed = mode != if (upload) NativeSftpSync.Mode.DOWNLOAD else NativeSftpSync.Mode.UPLOAD
            assertEquals(if (allowed) listOf("file") else emptyList<String>(),
                NativeSftpCopies.restoreCandidates(selected, upload).map { it.relative })
            assertTrue(NativeSftpCopies.restoreCandidates(selected, !upload).isEmpty())
        }
    }

    @Test fun restorationRequiresMissingRegularFileKnownMetadataAndSharedParents() {
        val remoteDirectory = directory.copy(id = null, remotePath = "/remote/folder")
        val nested = plan(mapOf("folder" to directory),
            mapOf("folder" to remoteDirectory, "folder/file" to remote.copy(remotePath = "/remote/folder/file")))
        assertEquals(listOf("folder/file"), NativeSftpCopies.restoreCandidates(nested, false).map { it.relative })
        assertTrue(NativeSftpCopies.restoreCandidates(nested.copy(localEntries = emptyMap()), false).isEmpty())
        assertTrue(NativeSftpCopies.restoreCandidates(plan(emptyMap(),
            mapOf("folder" to remoteDirectory, "folder/file" to remote)), false).isEmpty())
        for (node in listOf(remote.copy(size = null), remote.copy(modifiedAtSeconds = null), remoteDirectory))
            assertTrue(NativeSftpCopies.restoreCandidates(plan(emptyMap(), mapOf("file" to node)), false).isEmpty())
        val action = nested.actions.single()
        for (changed in listOf(action.copy(reason = NativeSftpSync.Reason.UNCERTAIN),
            action.copy(local = file), action.copy(type = NativeSftpSync.ActionType.DOWNLOAD)))
            assertTrue(NativeSftpCopies.restoreCandidates(nested.copy(actions = listOf(changed)), false).isEmpty())
    }

    @Test fun manualSelectionOnlyNarrowsEligibleFilesAndRejectsInvalidOrStalePaths() {
        for (upload in listOf(false, true)) for (update in listOf(false, true)) {
            val local = mapOf("file" to file, "second" to file.copy(id = "second-id"))
            val other = mapOf("file" to remote, "second" to remote.copy(remotePath = "/remote/second"))
            val selected = if (update) {
                val raw = NativeSftpSync.Plan(connection, 2, 2, emptyList(), "/remote", local, other,
                    if (upload) NativeSftpSync.Mode.UPLOAD else NativeSftpSync.Mode.DOWNLOAD)
                raw.copy(actions = local.keys.map { name -> NativeSftpSync.Action(name,
                    if (upload) NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD,
                    NativeSftpSync.Reason.CONTENT_DIFFERENT, local[name], other[name]) },
                    content = NativeSftpContent.Report(local.mapValues { NativeSftpContent.Match.DIFFERENT },
                        local.mapValues { NativeSftpContent.Hashes("a".repeat(64), "b".repeat(64)) }))
            } else if (upload) plan(local, emptyMap()) else plan(emptyMap(), other)
            val mode = if (update) NativeSftpCopies.Selection.VERIFIED_UPDATES else NativeSftpCopies.Selection.RESTORE_MISSING
            assertEquals(listOf("second"), NativeSftpCopies.selectedActions(selected, upload, mode, setOf("second")).map { it.relative })
            assertEquals(2, NativeSftpCopies.selectedActions(selected, upload, mode, null).size)
            for (paths in listOf(emptySet(), setOf("../escape"), setOf("second", "absent"), setOf("File"))) {
                assertThrows(IllegalArgumentException::class.java) {
                    NativeSftpCopies.selectedActions(selected, upload, mode, paths)
                }
            }
            assertThrows(IllegalArgumentException::class.java) {
                NativeSftpCopies.selectedActions(selected.copy(actions = emptyList()), upload, mode, setOf("second"))
            }
        }
    }
}
