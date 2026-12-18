package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.UUID

/** The production scheduler and real SAF streams against the shared independent HTTP peer. */
internal class NativeSftpScheduledRestoresTest : NativeSftpTransferTestSupport() {
    private suspend fun checkpoint(mode: NativeSftpSync.Mode = NativeSftpSync.Mode.BIDIRECTIONAL,
        peerFactory: () -> Peer = { Peer() },
        block: suspend (NativeFolders.Root, String, Map<String, Uri>, Peer, NativeSftpBaseline,
            NativeSftpBaseline.Comparison) -> Unit) {
        withFolder { root, id, parent ->
            val local = listOf("upload.txt", "download.txt", "shared.txt").associateWith { create(parent, it) }.toMutableMap()
            local["tree"] = create(parent, "tree", directory = true)
            local["tree/zero.txt"] = create(local.getValue("tree"), "zero.txt", byteArrayOf())
            local["tree/empty"] = create(local.getValue("tree"), "empty", directory = true)
            val location = File(context.noBackupFilesDir, "schedule-restore-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                peerFactory().use { peer ->
                    listOf("upload.txt", "download.txt", "shared.txt").forEach { peer.remote["/remote/$it"] = bytes }
                    peer.remote["/remote/tree"] = null
                    peer.remote["/remote/tree/zero.txt"] = byteArrayOf()
                    peer.remote["/remote/tree/empty"] = null
                    val comparison = baseline.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", mode, NativeTransferResources())
                    val saved = baseline.establish(peer.session(), folders, root.uri, id, comparison, NativeTransferResources())
                    block(root, id, local, peer, baseline, saved)
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    private suspend fun prepare(root: NativeFolders.Root, id: String, peer: Peer,
        baseline: NativeSftpBaseline, comparison: NativeSftpBaseline.Comparison) =
        NativeSftpScheduleRunner(context, folders, baseline).prepare(peer.session(), root.uri,
            listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison.plan, 15,
            true, restoreMissing = true)

    private suspend fun execute(peer: Peer, baseline: NativeSftpBaseline, task: NativeSftpSchedules.Task,
        run: NativeSftpScheduleRunner.Run = NativeSftpScheduleRunner.Run()) {
        try { NativeSftpScheduleRunner(context, folders, baseline).execute(peer.session(), task, run) }
        finally { run.cancel(); run.resources.close() }
    }

    @Test fun restoresFilesAndWholeEmptyBranchesInEveryDirectionWithoutReplay() = runBlocking<Unit> {
        for (mode in NativeSftpSync.Mode.entries) checkpoint(mode) { root, id, local, peer, baseline, saved ->
            val task = prepare(root, id, peer, baseline, saved)
            if (mode != NativeSftpSync.Mode.DOWNLOAD) peer.remote.remove("/remote/upload.txt")
            if (mode != NativeSftpSync.Mode.UPLOAD)
                assertTrue(DocumentsContract.deleteDocument(context.contentResolver, local.getValue("download.txt")))
            if (mode == NativeSftpSync.Mode.UPLOAD)
                peer.remote.keys.filter { it == "/remote/tree" || it.startsWith("/remote/tree/") }.toList().forEach(peer.remote::remove)
            else assertTrue(DocumentsContract.deleteDocument(context.contentResolver, local.getValue("tree")))
            execute(peer, baseline, task)
            assertArrayEquals(bytes, peer.remote.getValue("/remote/upload.txt"))
            val entries = NativeSftpSync.scanLocal(folders, root.uri, id)
            assertTrue(entries.keys.containsAll(local.keys))
            assertTrue(entries.getValue("tree/empty").directory)
            assertEquals(0L, entries.getValue("tree/zero.txt").size)
            assertArrayEquals(bytes, folders.openFile(root.uri, checkNotNull(entries["download.txt"]?.id)).second.use { it.readBytes() })
            assertTrue(peer.remote.containsKey("/remote/tree/empty"))
            assertEquals(0, peer.renamed.get())
            val uploads = peer.received.get()
            execute(peer, baseline, task)
            assertEquals("Completed restoration was replayed", uploads, peer.received.get())
            assertEquals(saved.loaded.record?.entries, baseline.load(saved.key).record?.entries)
        }
    }

    @Test fun changedSurvivorsPauseBeforeWritingInEitherDirection() = runBlocking<Unit> {
        for (upload in listOf(false, true)) checkpoint { root, id, local, peer, baseline, saved ->
            val task = prepare(root, id, peer, baseline, saved)
            if (upload) {
                peer.remote.remove("/remote/upload.txt")
                context.contentResolver.openOutputStream(local.getValue("upload.txt"), "wt")!!.use {
                    it.write(ByteArray(bytes.size) { 42 })
                }
            } else {
                assertTrue(DocumentsContract.deleteDocument(context.contentResolver, local.getValue("download.txt")))
                peer.remote["/remote/download.txt"] = ByteArray(bytes.size) { 42 }
            }
            withTemporaryScheduleStore { store ->
                store.add(task)
                val claim = checkNotNull(store.enable(task, true, 10_000).let { store.claimDue(10_000) })
                assertTrue(runCatching { execute(peer, baseline, claim) }.isFailure)
                assertTrue(store.finish(claim, false, 11_000))
                assertEquals(NativeSftpSchedules.Result.ATTENTION, store.list().single().result)
                assertNull(store.claimDue(Long.MAX_VALUE - 1))
            }
            assertEquals(0, peer.received.get())
            if (upload) assertFalse(peer.remote.containsKey("/remote/upload.txt"))
            else assertFalse(folders.children(root.uri, id).entries.any { it.name == "download.txt" })
            assertEquals(saved.loaded.record, baseline.load(saved.key).record)
        }
    }

    @Test fun incompleteOrExpandedBranchesRequireReviewBeforeAnyWrites() = runBlocking<Unit> {
        for (expanded in listOf(false, true)) checkpoint { root, id, local, peer, baseline, saved ->
            val task = prepare(root, id, peer, baseline, saved)
            peer.remote.keys.filter { it == "/remote/tree" || it.startsWith("/remote/tree/") }.toList().forEach(peer.remote::remove)
            if (expanded) create(local.getValue("tree"), "untracked.txt")
            else assertTrue(DocumentsContract.deleteDocument(context.contentResolver, local.getValue("tree/zero.txt")))
            assertTrue(runCatching { execute(peer, baseline, task) }.isFailure)
            assertFalse(peer.remote.containsKey("/remote/tree"))
            assertEquals(0, peer.received.get())
            assertEquals(saved.loaded.record, baseline.load(saved.key).record)
        }
    }

    @Test fun newlyAppearedDestinationsAreNeverReplaced() = runBlocking<Unit> {
        checkpoint(peerFactory = { Peer("conflict") }) { root, id, _, peer, baseline, saved ->
            val task = prepare(root, id, peer, baseline, saved)
            peer.remote.remove("/remote/upload.txt")
            assertTrue(runCatching { execute(peer, baseline, task) }.isFailure)
            assertArrayEquals("keep".toByteArray(), peer.remote["/remote/upload.txt"])
            assertEquals(0, peer.received.get())
            assertEquals(saved.loaded.record, baseline.load(saved.key).record)
        }
    }

    @Test fun cancellationOrAccountChangesDuringVerificationNeverStartCopy() = runBlocking<Unit> {
        for (cancel in listOf(false, true)) {
            var change: (() -> Unit)? = null
            checkpoint(peerFactory = { Peer(onRemoved = { change?.invoke() }) }) { root, id, _, peer, baseline, saved ->
                val task = prepare(root, id, peer, baseline, saved)
                peer.remote.remove("/remote/upload.txt")
                val run = NativeSftpScheduleRunner.Run()
                change = { change = null; if (cancel) run.cancel() else peer.account = "changed-user" }
                assertTrue(runCatching { execute(peer, baseline, task, run) }.isFailure)
                assertEquals(0, peer.received.get())
                assertFalse(peer.remote.containsKey("/remote/upload.txt"))
                assertEquals(saved.loaded.record, baseline.load(saved.key).record)
            }
        }
    }

    @Test fun sourceChangesAfterVerificationCannotFinishRestoration() = runBlocking<Unit> {
        checkpoint { root, id, local, peer, baseline, saved ->
            val task = prepare(root, id, peer, baseline, saved)
            assertTrue(DocumentsContract.deleteDocument(context.contentResolver, local.getValue("download.txt")))
            var reads = 0
            peer.fetchContent = { path, content ->
                if (path == "/remote/download.txt" && ++reads > 1) ByteArray(content.size) { 42 } else content
            }
            assertTrue(runCatching { execute(peer, baseline, task) }.isFailure)
            assertTrue("The actual copy did not re-read the source", reads > 1)
            assertFalse("Unverified bytes were kept as a restored file",
                folders.children(root.uri, id).entries.any { it.name == "download.txt" })
            assertEquals(saved.loaded.record, baseline.load(saved.key).record)
            assertEquals(0, peer.received.get())
        }
    }
}
