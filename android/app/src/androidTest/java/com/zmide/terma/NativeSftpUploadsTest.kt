package com.zmide.terma

import android.net.Uri
import android.provider.DocumentsContract
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.FixMethodOrder
import org.junit.Test
import org.junit.runners.MethodSorters
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Production SAF streams and sync executor against an adversarial authenticated loopback peer. */
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
internal class NativeSftpUploadsTest : NativeSftpTransferTestSupport() {
    @Test fun manualUploadRejectsChangedAccountAfterComparison() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "original.txt")
            Peer().use { peer ->
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.UPLOAD)
                peer.account = "changed-user"
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison, upload = true))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(0, peer.created.get()); assertEquals(0, peer.received.get())
                assertTrue(peer.remote.isEmpty())
                val entry = folders.children(root.uri, id).entries.single()
                assertArrayEquals(bytes, folders.openFile(root.uri, entry.id).second.use { it.readBytes() })
                peer.healthy()
            }
        }
    }

    @Test fun explicitRestoreUploadsMissingFileAndRejectsStaleSourceAccountOrDestination() = runBlocking<Unit> {
        for (fault in listOf("", "source", "account", "destination", "file-race")) withFolder { root, id, parent ->
            val file = create(parent, "new.txt")
            create(parent, "unselected.txt")
            Peer(fault = if (fault == "file-race") "conflict" else "").use { peer ->
                val original = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                val selected = original.copy(actions = original.actions.map {
                    it.copy(type = NativeSftpSync.ActionType.CONFLICT, reason = NativeSftpSync.Reason.BASELINE_MISSING)
                })
                if (fault == "source") context.contentResolver.openOutputStream(file, "wt")!!.use { it.write(bytes + 42.toByte()) }
                if (fault == "account") peer.account = "changed-user"
                if (fault == "destination") peer.remote["/remote/new.txt"] = "Concurrent".toByteArray()
                assertTrue(NativeSftpCopies.uploadCandidates(selected).isEmpty())
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, selected,
                    upload = true, selection = NativeSftpCopies.Selection.RESTORE_MISSING,
                    requestedPaths = setOf("new.txt")))
                val result = finished()
                assertEquals(if (fault.isEmpty()) NativeSftpCopies.Phase.COMPLETE else NativeSftpCopies.Phase.FAILED,
                    result.phase)
                if (fault.isEmpty()) assertArrayEquals(bytes, peer.remote["/remote/new.txt"])
                else if (fault in listOf("destination", "file-race"))
                    assertArrayEquals((if (fault == "file-race") "keep" else "Concurrent").toByteArray(),
                        peer.remote["/remote/new.txt"])
                else assertTrue(peer.remote.isEmpty())
                assertFalse(peer.remote.containsKey("/remote/unselected.txt"))
                assertEquals(1, result.total)
                if (fault in listOf("source", "account", "destination")) assertEquals(0, peer.created.get())
                assertArrayEquals(if (fault == "source") bytes + 42.toByte() else bytes,
                    context.contentResolver.openInputStream(file)!!.use { it.readBytes() })
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun restoreUploadsWholeTrackedTreeAndRejectsChangedMembershipOrBaseline() = runBlocking<Unit> {
        for (fault in listOf("", "added", "removed", "baseline", "scope", "directory-race")) withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true)
            val source = create(tree, "new.txt")
            create(tree, "empty", directory = true)
            create(parent, "unselected.txt")
            Peer(fault = if (fault == "directory-race") fault else "").use { peer ->
                val storeDirectory = File(context.noBackupFilesDir, "restore-tree-" + UUID.randomUUID())
                val store = NativeSftpBaseline(storeDirectory)
                try {
                    val original = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                    val identity = NativeSftpBaseline.identity(connection, NativeSftpSync.connections(peer.session()))
                    val key = NativeSftpBaseline.key(root.uri, id, "/remote", original.mode, identity)
                    store.save(NativeSftpBaseline.Record(key, 1, original.localEntries.mapValues { (_, node) ->
                        NativeSftpBaseline.Entry(node.directory, if (node.directory) null else "b".repeat(64))
                    }))
                    val snapshot = store.snapshot(original, root.uri, id, identity)
                    if (fault == "added") create(tree, "late.txt")
                    if (fault == "removed") assertTrue(DocumentsContract.deleteDocument(context.contentResolver, source))
                    if (fault == "baseline") store.clear(key)
                    assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri,
                        if (fault == "scope") DocumentsContract.getTreeDocumentId(root.uri) else id,
                        snapshot.comparison.plan, upload = true, selection = NativeSftpCopies.Selection.RESTORE_MISSING,
                        requestedPaths = setOf("tree"), baselineSnapshot = snapshot, baselineStore = store))
                    val result = finished()
                    assertEquals(if (fault.isEmpty()) NativeSftpCopies.Phase.COMPLETE else NativeSftpCopies.Phase.FAILED,
                        result.phase)
                    assertEquals(3, result.total)
                    if (fault.isEmpty()) {
                        assertEquals(setOf("/remote/tree", "/remote/tree/empty", "/remote/tree/new.txt"), peer.remote.keys)
                        assertNull(peer.remote["/remote/tree/empty"])
                        assertArrayEquals(bytes, peer.remote["/remote/tree/new.txt"])
                        assertEquals(3, result.copied)
                    } else assertEquals(if (fault == "directory-race") setOf("/remote/tree") else emptySet<String>(), peer.remote.keys)
                    assertEquals(if (fault.isEmpty()) 1 else 0, peer.created.get())
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                } finally { if (storeDirectory.exists()) assertTrue(storeDirectory.deleteRecursively()) }
            }
        }
    }

    @Test fun protectedDeletionKeepsARecoverableBackupInEitherDirection() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val file = create(parent, "shared.txt")
            val storeDirectory = File(context.noBackupFilesDir, "deletion-test-" + UUID.randomUUID())
            val store = NativeSftpBaseline(storeDirectory)
            Peer().use { peer ->
                peer.remote["/remote/shared.txt"] = bytes
                try {
                    val initial = store.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    val saved = store.establish(peer.session(), folders, root.uri, id, initial,
                        NativeTransferResources())
                    assertTrue(NativeSftpBaseline.canEstablish(saved.plan))

                    assertTrue(DocumentsContract.deleteDocument(context.contentResolver, file))
                    val missingRemote = store.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    assertEquals(NativeSftpSync.Reason.BASELINE_MISSING,
                        missingRemote.plan.actions.single().reason)
                    val localDeleteSnapshot = store.snapshot(missingRemote)
                    assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                        missingRemote.plan, upload = true,
                        selection = NativeSftpCopies.Selection.PROTECTED_DELETIONS,
                        expectedIdentity = missingRemote.plan.identity,
                        baselineSnapshot = localDeleteSnapshot, baselineStore = store))
                    val localDelete = finished()
                    assertEquals(NativeSftpCopies.Phase.COMPLETE, localDelete.phase)
                    assertTrue(localDelete.backupPath.isNotEmpty())
                    assertFalse(peer.remote.containsKey("/remote/shared.txt"))
                    assertArrayEquals(bytes, peer.remote["/remote/${localDelete.backupPath}"])

                    val restored = checkNotNull(DocumentsContract.createDocument(context.contentResolver,
                        parent, "application/octet-stream", "shared.txt"))
                    context.contentResolver.openOutputStream(restored)!!.use { it.write(bytes) }
                    val missingDevice = store.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    assertEquals(NativeSftpSync.Reason.BASELINE_MISSING,
                        missingDevice.plan.actions.single().reason)
                    val localMissingSnapshot = store.snapshot(missingDevice)
                    assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                        missingDevice.plan,
                        selection = NativeSftpCopies.Selection.PROTECTED_DELETIONS,
                        expectedIdentity = missingDevice.plan.identity,
                        baselineSnapshot = localMissingSnapshot, baselineStore = store))
                    val remoteDeleteResult = finished()
                    assertEquals(NativeSftpCopies.Phase.COMPLETE, remoteDeleteResult.phase)
                    assertTrue(NativeFolderReplacement.isBackup(remoteDeleteResult.backupPath))
                    val listing = folders.children(root.uri, id).entries
                    assertFalse(listing.any { it.name == "shared.txt" })
                    val backup = listing.single { it.name == remoteDeleteResult.backupPath }
                    val (_, input) = folders.openFile(root.uri, backup.id)
                    assertArrayEquals(bytes, input.use { it.readBytes() })
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                } finally {
                    if (storeDirectory.exists()) assertTrue(storeDirectory.deleteRecursively())
                }
            }
        }
    }

    private suspend fun deletionFixture(upload: Boolean, fault: String = "",
        block: suspend (NativeFolders.Root, String, Uri, Peer, NativeSftpBaseline,
            NativeSftpBaseline.Comparison) -> Unit) {
        withFolder { root, id, parent ->
            val file = create(parent, "shared.txt")
            val storeDirectory = File(context.noBackupFilesDir, "deletion-test-" + UUID.randomUUID())
            val store = NativeSftpBaseline(storeDirectory)
            Peer(fault).use { peer ->
                peer.remote["/remote/shared.txt"] = bytes
                try {
                    val initial = store.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    store.establish(peer.session(), folders, root.uri, id, initial, NativeTransferResources())
                    if (upload) assertTrue(DocumentsContract.deleteDocument(context.contentResolver, file))
                    else peer.remote.remove("/remote/shared.txt")
                    val preview = store.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    block(root, id, parent, peer, store, preview)
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                } finally {
                    if (storeDirectory.exists()) assertTrue(storeDirectory.deleteRecursively())
                }
            }
        }
    }

    @Test fun protectedDeletionRejectsChangedScopeBaselineSourceAndMissingSide() = runBlocking<Unit> {
        for (upload in listOf(false, true)) for (fault in listOf(
            "source", "reappeared", "case", "baseline", "account", "scope", "mode"
        )) deletionFixture(upload) { root, id, parent, peer, store, preview ->
            var snapshot = store.snapshot(preview)
            var selectedPlan = preview.plan
            val changed = bytes.copyOf().also { it[0] = 'X'.code.toByte() }
            when (fault) {
                "source" -> if (upload) peer.remote["/remote/shared.txt"] = changed else {
                    val entry = folders.children(root.uri, id).entries.single()
                    context.contentResolver.openOutputStream(
                        DocumentsContract.buildDocumentUriUsingTree(root.uri, entry.id), "wt")!!.use { it.write(changed) }
                }
                "reappeared", "case" -> {
                    val name = if (fault == "case") "SHARED.txt" else "shared.txt"
                    if (upload) create(parent, name) else peer.remote["/remote/$name"] = bytes
                }
                "baseline" -> {
                    store.clear(preview.key)
                    assertThrows(IllegalStateException::class.java) { store.snapshot(preview) }
                }
                "account" -> peer.account = "changed-user"
                "mode" -> {
                    selectedPlan = preview.plan.copy(mode = if (upload) NativeSftpSync.Mode.UPLOAD
                        else NativeSftpSync.Mode.DOWNLOAD)
                    snapshot = snapshot.copy(comparison = preview.copy(plan = selectedPlan))
                }
            }
            assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri,
                if (fault == "scope") "$id/another-directory" else id, selectedPlan, upload = upload,
                selection = NativeSftpCopies.Selection.PROTECTED_DELETIONS,
                requestedPaths = setOf("shared.txt"), baselineSnapshot = snapshot, baselineStore = store))
            val result = finished()
            assertEquals("$upload:$fault", NativeSftpCopies.Phase.FAILED, result.phase)
            assertFalse(result.incomplete)
            assertEquals(0, peer.renamed.get())
            assertTrue(result.backupPath.isEmpty())
            if (upload) assertArrayEquals(if (fault == "source") changed else bytes,
                peer.remote["/remote/shared.txt"])
            else {
                val entry = folders.children(root.uri, id).entries.single()
                assertEquals("shared.txt", entry.name)
                val (_, input) = folders.openFile(root.uri, entry.id)
                assertArrayEquals(if (fault == "source") changed else bytes, input.use { it.readBytes() })
            }
        }
    }

    @Test fun protectedDeletionLostAcknowledgmentOrCancellationKeepsBackup() = runBlocking<Unit> {
        for (fault in listOf("rename-ack", "cancel-after-backup")) deletionFixture(true, fault) {
                root, id, _, peer, store, preview ->
            assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, preview.plan,
                upload = true, selection = NativeSftpCopies.Selection.PROTECTED_DELETIONS,
                requestedPaths = setOf("shared.txt"), baselineSnapshot = store.snapshot(preview),
                baselineStore = store))
            val result = finished()
            assertEquals(if (fault == "rename-ack") NativeSftpCopies.Phase.FAILED
                else NativeSftpCopies.Phase.STOPPED, result.phase)
            assertTrue(result.incomplete)
            assertEquals(1, peer.renamed.get())
            assertFalse(peer.remote.containsKey("/remote/shared.txt"))
            assertArrayEquals(bytes, peer.remote["/remote/${result.backupPath}"])
        }
    }

    @Test fun protectedDeletionOnlyRenamesSelectedNestedOrEmptyFiles() = runBlocking<Unit> {
        for (upload in listOf(false, true)) withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true)
            val nested = create(tree, "中文.txt")
            val zero = create(parent, "zero.txt", byteArrayOf())
            val unselected = create(parent, "keep.txt")
            val storeDirectory = File(context.noBackupFilesDir, "deletion-test-" + UUID.randomUUID())
            val store = NativeSftpBaseline(storeDirectory)
            Peer().use { peer ->
                peer.remote["/remote/tree"] = null
                peer.remote["/remote/tree/中文.txt"] = bytes
                peer.remote["/remote/zero.txt"] = byteArrayOf()
                peer.remote["/remote/keep.txt"] = bytes
                try {
                    val initial = store.compare(peer.session(), folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    store.establish(peer.session(), folders, root.uri, id, initial, NativeTransferResources())
                    if (upload) listOf(nested, zero, unselected).forEach {
                        assertTrue(DocumentsContract.deleteDocument(context.contentResolver, it))
                    } else listOf("/remote/tree/中文.txt", "/remote/zero.txt", "/remote/keep.txt")
                        .forEach { peer.remote.remove(it) }
                    for (path in listOf("tree/中文.txt", "zero.txt")) {
                        val preview = store.compare(peer.session(), folders, root.uri, id, connection,
                            "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                        assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                            preview.plan, upload = upload, selection = NativeSftpCopies.Selection.PROTECTED_DELETIONS,
                            requestedPaths = setOf(path), baselineSnapshot = store.snapshot(preview), baselineStore = store))
                        val result = finished()
                        assertEquals("$upload:$path", NativeSftpCopies.Phase.COMPLETE, result.phase)
                        assertEquals(1, result.total)
                        assertEquals(1, result.copied)
                        if (upload) {
                            assertFalse(peer.remote.containsKey("/remote/$path"))
                            assertArrayEquals(if (path == "zero.txt") byteArrayOf() else bytes,
                                peer.remote["/remote/${result.backupPath}"])
                        } else {
                            val parentId = if (path.startsWith("tree/")) DocumentsContract.getDocumentId(tree) else id
                            val entry = folders.children(root.uri, parentId).entries.single {
                                it.name == result.backupPath.substringAfterLast('/')
                            }
                            val (_, input) = folders.openFile(root.uri, entry.id)
                            assertArrayEquals(if (path == "zero.txt") byteArrayOf() else bytes, input.use { it.readBytes() })
                        }
                    }
                    if (upload) assertArrayEquals(bytes, peer.remote["/remote/keep.txt"])
                    else assertTrue(folders.children(root.uri, id).entries.any { it.name == "keep.txt" })
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                } finally {
                    if (storeDirectory.exists()) assertTrue(storeDirectory.deleteRecursively())
                }
            }
        }
    }

    @Test fun recursiveUtf8AndEmptyItemsUpload() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true)
            create(tree, "empty", directory = true)
            create(tree, "中文.txt"); create(tree, "zero.txt", byteArrayOf())
            Peer().use { peer ->
                val selected = plan(root.uri, id)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, selected, upload = true))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(4, state.copied); assertEquals(bytes.size.toLong(), state.bytes)
                assertFalse(state.incomplete || state.stagingRetained)
                assertTrue(peer.remote.containsKey("/remote/tree/empty"))
                assertArrayEquals(bytes, peer.remote["/remote/tree/中文.txt"])
                assertEquals(0, peer.remote.getValue("/remote/tree/zero.txt")!!.size)
                assertEquals(2, peer.created.get()); assertEquals(2, peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun selectedNewUploadCopiesOnlyCheckedBranchAndRejectsStaleMembership() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true)
            val chosen = create(tree, "chosen", directory = true)
            create(chosen, "empty", directory = true)
            create(chosen, "中文.txt")
            create(tree, "chosen-other.txt")
            Peer().use { peer ->
                peer.remote["/remote/tree"] = null
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.UPLOAD)
                val late = create(chosen, "late.txt")
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    upload = true, requestedPaths = setOf("tree/chosen")))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(setOf("/remote/tree"), peer.remote.keys)
                assertEquals(0, peer.created.get())
                assertTrue(DocumentsContract.deleteDocument(context.contentResolver, late))
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    upload = true, requestedPaths = setOf("tree/chosen")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(3, state.copied)
                assertEquals(setOf("/remote/tree", "/remote/tree/chosen", "/remote/tree/chosen/empty",
                    "/remote/tree/chosen/中文.txt"), peer.remote.keys)
                assertArrayEquals(bytes, peer.remote["/remote/tree/chosen/中文.txt"])
                assertEquals(1, peer.created.get()); assertEquals(1, peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun scheduledUploadCopiesOnlyNewBranchesAcrossRuns() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val first = create(parent, "first", directory = true)
            create(first, "one.txt")
            Peer().use { peer ->
                val session = peer.session()
                val comparison = NativeSftpSync.compare(session, folders, root.uri, id,
                    connection.copy(user = "tester"), "/remote", NativeSftpSync.Mode.UPLOAD)
                val runner = NativeSftpScheduleRunner(context, folders)
                val task = runner.prepare(session, root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison, 15, false)
                withTemporaryScheduleStore { store ->
                    store.add(task)
                    val enabled = store.enable(task, true, System.currentTimeMillis())
                    var claim = checkNotNull(store.claimDue(enabled.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertArrayEquals(bytes, peer.remote["/remote/first/one.txt"])
                    assertTrue(peer.remote.containsKey("/remote/first"))

                    val second = create(parent, "second", directory = true)
                    create(second, "two.txt")
                    create(first, "later.txt")
                    create(create(first, "deep", directory = true), "added.txt")
                    val next = store.list().single()
                    claim = checkNotNull(store.claimDue(next.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertArrayEquals(bytes, peer.remote["/remote/first/one.txt"])
                    assertArrayEquals(bytes, peer.remote["/remote/second/two.txt"])
                    assertArrayEquals(bytes, peer.remote["/remote/first/later.txt"])
                    assertArrayEquals(bytes, peer.remote["/remote/first/deep/added.txt"])
                    val paused = store.enable(store.list().single(), false, System.currentTimeMillis())
                    val edited = store.edit(paused, "One-off upload", 60, System.currentTimeMillis())
                    val third = create(parent, "third", directory = true)
                    create(third, "once.txt")
                    val once = store.runOnce(edited, System.currentTimeMillis())
                    claim = checkNotNull(store.claimDue(once.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertFalse(store.list().single().enabled || store.list().single().runOnce)
                    assertNull(store.claimDue(Long.MAX_VALUE - 1))
                    assertArrayEquals(bytes, peer.remote["/remote/third/once.txt"])
                    assertEquals(5, peer.created.get())
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                }
            }
        }
    }

    @Test fun bidirectionalScheduleAddsBothSidesAcrossRunsWithoutReplacingConflicts() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "local.txt")
            create(parent, "conflict.txt", "local original".toByteArray())
            val shared = create(parent, "shared", directory = true)
            create(shared, "original.txt")
            Peer().use { peer ->
                peer.remote["/remote/remote.txt"] = "remote original".toByteArray()
                peer.remote["/remote/conflict.txt"] = "remote conflict".toByteArray()
                peer.remote["/remote/shared"] = null
                peer.remote["/remote/shared/original.txt"] = bytes
                val session = peer.session()
                val runner = NativeSftpScheduleRunner(context, folders)
                val comparison = NativeSftpSync.compare(session, folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                val task = runner.prepare(session, root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison, 15, false)
                withTemporaryScheduleStore { store ->
                    store.add(task)
                    val enabled = store.enable(task, true, System.currentTimeMillis())
                    var claim = checkNotNull(store.claimDue(enabled.nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertArrayEquals(bytes, peer.remote["/remote/local.txt"])
                    val local = folders.children(root.uri, id).entries.associateBy { it.name }
                    assertArrayEquals("remote original".toByteArray(),
                        folders.openFile(root.uri, local.getValue("remote.txt").id).second.use { it.readBytes() })
                    assertArrayEquals("local original".toByteArray(),
                        folders.openFile(root.uri, local.getValue("conflict.txt").id).second.use { it.readBytes() })
                    assertArrayEquals("remote conflict".toByteArray(), peer.remote["/remote/conflict.txt"])
                    assertEquals(2, peer.created.get())

                    create(shared, "local-later.txt")
                    peer.remote["/remote/shared/remote-later.txt"] = "later remote".toByteArray()
                    claim = checkNotNull(store.claimDue(store.list().single().nextAt))
                    runner.execute(session, claim, NativeSftpScheduleRunner.Run())
                    assertTrue(store.finish(claim, true, System.currentTimeMillis()))
                    assertArrayEquals(bytes, peer.remote["/remote/shared/local-later.txt"])
                    val children = folders.children(root.uri, DocumentsContract.getDocumentId(shared)).entries.associateBy { it.name }
                    assertArrayEquals("later remote".toByteArray(),
                        folders.openFile(root.uri, children.getValue("remote-later.txt").id).second.use { it.readBytes() })
                    assertArrayEquals(bytes, peer.remote["/remote/shared/original.txt"])
                    assertArrayEquals(bytes, folders.openFile(root.uri, children.getValue("original.txt").id).second.use { it.readBytes() })
                    assertEquals(4, peer.created.get())
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            }
        }
    }

    @Test fun bidirectionalScheduleKeepsTrackedMissingItemsOnBothSides() = runBlocking<Unit> {
        for (verify in listOf(false, true)) withFolder { root, id, parent ->
            val localRemoved = create(parent, "local-removed.txt")
            create(parent, "remote-removed.txt")
            val location = File(context.noBackupFilesDir, "schedule-baseline-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                Peer().use { peer ->
                    peer.remote["/remote/local-removed.txt"] = bytes
                    peer.remote["/remote/remote-removed.txt"] = bytes
                    val session = peer.session()
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    assertTrue(DocumentsContract.deleteDocument(context.contentResolver, localRemoved))
                    peer.remote.remove("/remote/remote-removed.txt")
                    create(parent, "local-new.txt")
                    peer.remote["/remote/remote-new.txt"] = bytes
                    val preview = if (verify) baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources()).plan
                    else NativeSftpSync.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview, 15, verify)
                    val run = NativeSftpScheduleRunner.Run()
                    try { runner.execute(session, task, run) } finally { run.cancel(); run.resources.close() }
                    assertFalse(peer.remote.containsKey("/remote/remote-removed.txt"))
                    assertArrayEquals(bytes, peer.remote["/remote/local-new.txt"])
                    assertArrayEquals(bytes, peer.remote["/remote/local-removed.txt"])
                    val local = folders.children(root.uri, id).entries.associateBy { it.name }
                    assertFalse(local.containsKey("local-removed.txt"))
                    assertArrayEquals(bytes, folders.openFile(root.uri, local.getValue("remote-new.txt").id).second.use { it.readBytes() })
                    assertArrayEquals(bytes, folders.openFile(root.uri, local.getValue("remote-removed.txt").id).second.use { it.readBytes() })
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledDeletionsPreserveBothBackupsAtCombinedLimitAcrossRuns() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val originals = (0 until 10).associate { "tracked-$it.txt" to create(parent, "tracked-$it.txt") }
            val location = File(context.noBackupFilesDir, "schedule-delete-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                Peer().use { peer ->
                    originals.keys.forEach { peer.remote["/remote/$it"] = bytes }
                    val session = peer.session()
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    assertTrue(DocumentsContract.deleteDocument(context.contentResolver, originals.getValue("tracked-0.txt")))
                    peer.remote.remove("/remote/tracked-1.txt")
                    create(parent, "local-new.txt")
                    peer.remote["/remote/remote-new.txt"] = bytes
                    val preview = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview.plan, 15, true, deleteRemote = true, deleteDevice = true)
                    suspend fun execute() {
                        val run = NativeSftpScheduleRunner.Run()
                        try { runner.execute(session, task, run) } finally { run.cancel(); run.resources.close() }
                    }
                    execute()
                    val local = folders.children(root.uri, id).entries.associateBy { it.name }
                    assertFalse(local.containsKey("tracked-0.txt"))
                    assertFalse(local.containsKey("tracked-1.txt"))
                    assertFalse(peer.remote.containsKey("/remote/tracked-0.txt"))
                    assertFalse(peer.remote.containsKey("/remote/tracked-1.txt"))
                    for (name in listOf("local-new.txt", "remote-new.txt") + originals.keys.drop(2)) {
                        assertArrayEquals(bytes, peer.remote["/remote/$name"])
                        assertArrayEquals(bytes, folders.openFile(root.uri, local.getValue(name).id).second.use { it.readBytes() })
                    }
                    val backup = local.values.single { NativeFolderReplacement.isBackup(it.name) }
                    assertArrayEquals(bytes, folders.openFile(root.uri, backup.id).second.use { it.readBytes() })
                    assertArrayEquals(bytes, peer.remote.entries.single {
                        NativeFolderReplacement.isBackup(it.key.substringAfterLast('/')) }.value)
                    val renamed = peer.renamed.get()
                    execute()
                    assertEquals(renamed, peer.renamed.get())
                    assertEquals(local.keys, folders.children(root.uri, id).entries.map { it.name }.toSet())
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledDeletionsRejectCombinedExcessBeforeAnyWritesAndPause() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val originals = (0 until 5).associate { "tracked-$it.txt" to create(parent, "tracked-$it.txt") }
            val location = File(context.noBackupFilesDir, "schedule-delete-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                Peer().use { peer ->
                    originals.keys.forEach { peer.remote["/remote/$it"] = bytes }
                    val session = peer.session()
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    assertTrue(DocumentsContract.deleteDocument(context.contentResolver, originals.getValue("tracked-0.txt")))
                    peer.remote.remove("/remote/tracked-1.txt")
                    create(parent, "local-new.txt")
                    peer.remote["/remote/remote-new.txt"] = bytes
                    val preview = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview.plan, 15, true, deleteRemote = true, deleteDevice = true)
                    withTemporaryScheduleStore { store ->
                        store.add(task)
                        store.enable(task, true, 10_000)
                        val claim = checkNotNull(store.claimDue(10_000))
                        val run = NativeSftpScheduleRunner.Run()
                        val failure = try { runCatching { runner.execute(session, claim, run) }.exceptionOrNull() }
                            finally { run.cancel(); run.resources.close() }
                        assertEquals("Too many missing files; compare and confirm them manually", failure?.message)
                        assertTrue(store.finish(claim, false, 11_000))
                        assertFalse(store.list().single().enabled)
                        assertEquals(NativeSftpSchedules.Result.ATTENTION, store.list().single().result)
                        assertNull(store.claimDue(Long.MAX_VALUE - 1))
                    }
                    val local = folders.children(root.uri, id).entries.associateBy { it.name }
                    assertEquals(originals.keys.minus("tracked-0.txt") + "local-new.txt", local.keys)
                    assertEquals(originals.keys.minus("tracked-1.txt").map { "/remote/$it" }.toSet() +
                        "/remote/remote-new.txt", peer.remote.keys)
                    local.values.forEach { assertArrayEquals(bytes, folders.openFile(root.uri, it.id).second.use { stream -> stream.readBytes() }) }
                    peer.remote.values.forEach { assertArrayEquals(bytes, it) }
                    assertEquals(0, peer.renamed.get())
                    assertEquals(0, peer.received.get())
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledUploadRejectsCheckpointChangesBeforeWriting() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "new.txt")
            val location = File(context.noBackupFilesDir, "schedule-baseline-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            var armed = false
            var lists = 0
            var key = ""
            try {
                Peer(onList = {
                    if (armed && ++lists == 2) baseline.save(NativeSftpBaseline.Record(key, 1, emptyMap()))
                }).use { peer ->
                    val session = peer.session()
                    val preview = NativeSftpSync.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD)
                    key = NativeSftpBaseline.key(root.uri, id, "/remote", NativeSftpSync.Mode.UPLOAD,
                        NativeSftpBaseline.identity(connection, listOf(connection)))
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview, 15, false)
                    armed = true
                    val run = NativeSftpScheduleRunner.Run()
                    try { assertTrue(runCatching { runner.execute(session, task, run) }.isFailure) }
                    finally { run.cancel(); run.resources.close() }
                    assertEquals(2, lists)
                    assertTrue(peer.remote.isEmpty())
                    assertEquals(0, peer.created.get())
                    assertArrayEquals(bytes, folders.openFile(root.uri,
                        folders.children(root.uri, id).entries.single().id).second.use { it.readBytes() })
                    peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledUpdatesReplaceOnlyOneSidedChangesAndKeepHistoryAcrossRuns() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val names = listOf("upload.txt", "download.txt", "conflict.txt", "missing.txt")
            val local = names.associateWith { create(parent, it) }
            val location = File(context.noBackupFilesDir, "schedule-update-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                Peer().use { peer ->
                    names.forEach { peer.remote["/remote/$it"] = bytes }
                    val session = peer.session()
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, NativeTransferResources())
                    baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        initial.plan, 15, true, updateExisting = true)
                    val upload = "new local".toByteArray()
                    val download = "new remote".toByteArray()
                    context.contentResolver.openOutputStream(local.getValue("upload.txt"), "wt")!!.use { it.write(upload) }
                    context.contentResolver.openOutputStream(local.getValue("conflict.txt"), "wt")!!.use { it.write(upload) }
                    peer.remote["/remote/download.txt"] = download
                    peer.remote["/remote/conflict.txt"] = download
                    assertTrue(DocumentsContract.deleteDocument(context.contentResolver, local.getValue("missing.txt")))
                    suspend fun execute() {
                        val run = NativeSftpScheduleRunner.Run()
                        try { runner.execute(session, task, run) } finally { run.cancel(); run.resources.close() }
                    }
                    execute()
                    var entries = folders.children(root.uri, id).entries
                    suspend fun read(name: String) = folders.openFile(root.uri, entries.single { it.name == name }.id)
                        .second.use { it.readBytes() }
                    assertArrayEquals(upload, peer.remote["/remote/upload.txt"])
                    assertArrayEquals(download, read("download.txt"))
                    assertArrayEquals(upload, read("conflict.txt"))
                    assertArrayEquals(download, peer.remote["/remote/conflict.txt"])
                    assertFalse(entries.any { it.name == "missing.txt" })
                    assertArrayEquals(bytes, peer.remote["/remote/missing.txt"])
                    assertArrayEquals(bytes, read(entries.single { NativeFolderReplacement.isBackup(it.name) }.name))
                    assertArrayEquals(bytes, peer.remote.entries.single { NativeFolderReplacement.isBackup(it.key.substringAfterLast('/')) }.value)
                    val renamed = peer.renamed.get()
                    execute()
                    assertEquals(renamed, peer.renamed.get())
                    assertEquals(1, folders.children(root.uri, id).entries.count { NativeFolderReplacement.isBackup(it.name) })
                    // A second genuine change must work from the advanced checkpoint, not remain a false conflict.
                    peer.remote["/remote/download.txt"] = byteArrayOf()
                    execute()
                    entries = folders.children(root.uri, id).entries
                    assertArrayEquals(byteArrayOf(), read("download.txt"))
                    assertEquals(2, entries.count { NativeFolderReplacement.isBackup(it.name) })
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledUpdatesRequireSavedBaselineAndKeepOldAddOnlyPolicy() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "shared.txt")
            val location = File(context.noBackupFilesDir, "schedule-update-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                Peer().use { peer ->
                    peer.remote["/remote/shared.txt"] = bytes
                    val session = peer.session()
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD, NativeTransferResources())
                    assertTrue(runCatching { runner.prepare(session, root.uri,
                        listOf(DocumentsContract.getTreeDocumentId(root.uri), id), initial.plan, 15, true, true) }.isFailure)
                    baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    peer.remote["/remote/shared.txt"] = "keep remote".toByteArray()
                    val preview = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD, NativeTransferResources())
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview.plan, 15, true)
                    assertFalse(task.updateExisting)
                    val run = NativeSftpScheduleRunner.Run()
                    try { runner.execute(session, task, run) } finally { run.cancel(); run.resources.close() }
                    assertEquals(0, peer.renamed.get())
                    assertArrayEquals("keep remote".toByteArray(), peer.remote["/remote/shared.txt"])
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun scheduledUpdateRenameFailurePausesWithoutAdvancingBaseline() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val file = create(parent, "shared.txt")
            val location = File(context.noBackupFilesDir, "schedule-update-test-" + UUID.randomUUID())
            val baseline = NativeSftpBaseline(location)
            try {
                Peer("final-rename-ack").use { peer ->
                    peer.remote["/remote/shared.txt"] = bytes
                    val session = peer.session()
                    val initial = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD, NativeTransferResources())
                    val established = baseline.establish(session, folders, root.uri, id, initial, NativeTransferResources())
                    context.contentResolver.openOutputStream(file, "wt")!!.use { it.write("replacement".toByteArray()) }
                    val preview = baseline.compare(session, folders, root.uri, id, connection,
                        "/remote", NativeSftpSync.Mode.UPLOAD, NativeTransferResources())
                    val runner = NativeSftpScheduleRunner(context, folders, baseline)
                    val task = runner.prepare(session, root.uri, listOf(DocumentsContract.getTreeDocumentId(root.uri), id),
                        preview.plan, 15, true, true)
                    withTemporaryScheduleStore { store ->
                        store.add(task)
                        store.enable(task, true, 10_000)
                        val claim = checkNotNull(store.claimDue(10_000))
                        val run = NativeSftpScheduleRunner.Run()
                        try { assertTrue(runCatching { runner.execute(session, claim, run) }.isFailure) }
                        finally { run.cancel(); run.resources.close() }
                        assertTrue(store.finish(claim, false, 11_000))
                        assertEquals(NativeSftpSchedules.Result.ATTENTION, store.list().single().result)
                        assertNull(store.claimDue(Long.MAX_VALUE - 1))
                    }
                    assertEquals(established.loaded.record, baseline.load(established.key).record)
                    assertArrayEquals(bytes, peer.remote.entries.single { NativeFolderReplacement.isBackup(it.key.substringAfterLast('/')) }.value)
                    assertArrayEquals("replacement".toByteArray(), peer.remote["/remote/shared.txt"])
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            } finally { if (location.exists()) assertTrue(location.deleteRecursively()) }
        }
    }

    @Test fun failedBidirectionalDownloadNeverStartsUploadOrKeepsScheduleEnabled() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "local.txt")
            Peer("fail-download").use { peer ->
                peer.remote["/remote/remote.txt"] = bytes
                val session = peer.session()
                val runner = NativeSftpScheduleRunner(context, folders)
                val comparison = NativeSftpSync.compare(session, folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                val task = runner.prepare(session, root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison, 15, false)
                withTemporaryScheduleStore { store ->
                    store.add(task)
                    val enabled = store.enable(task, true, System.currentTimeMillis())
                    val claim = checkNotNull(store.claimDue(enabled.nextAt))
                    assertTrue(runCatching { runner.execute(session, claim, NativeSftpScheduleRunner.Run()) }.isFailure)
                    assertTrue(store.finish(claim, false, System.currentTimeMillis()))
                    assertFalse(store.list().single().enabled)
                    assertNull(store.claimDue(Long.MAX_VALUE - 1))
                    assertEquals(0, peer.received.get())
                    assertFalse(peer.remote.containsKey("/remote/local.txt"))
                    assertEquals(listOf("local.txt"), folders.children(root.uri, id).entries.map { it.name })
                    assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
                }
            }
        }
    }

    @Test fun bidirectionalCancellationOrAccountChangeAfterDownloadStopsFurtherCopies() = runBlocking<Unit> {
        for (cancel in listOf(true, false)) withFolder { root, id, parent ->
            create(parent, "local.txt")
            var afterDownload: (() -> Unit)? = null
            Peer(onRemoved = { afterDownload?.invoke() }).use { peer ->
                val remoteBytes = "completed remote copy".toByteArray()
                peer.remote["/remote/remote.txt"] = remoteBytes
                val session = peer.session()
                val runner = NativeSftpScheduleRunner(context, folders)
                val comparison = NativeSftpSync.compare(session, folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                val task = runner.prepare(session, root.uri,
                    listOf(DocumentsContract.getTreeDocumentId(root.uri), id), comparison, 15, false)
                val run = NativeSftpScheduleRunner.Run()
                afterDownload = {
                    afterDownload = null
                    if (cancel) run.cancel() else peer.account = "changed-account"
                }
                withTemporaryScheduleStore { store ->
                    store.add(task)
                    val enabled = store.enable(task, true, System.currentTimeMillis())
                    val claim = checkNotNull(store.claimDue(enabled.nextAt))
                    val result = runCatching { runner.execute(session, claim, run) }
                    assertTrue(result.isFailure)
                    assertTrue(store.finish(claim, false, System.currentTimeMillis()))
                    assertFalse(store.list().single().enabled)
                    assertNull(store.claimDue(Long.MAX_VALUE - 1))
                    val local = folders.children(root.uri, id).entries.associateBy { it.name }
                    assertEquals(setOf("local.txt", "remote.txt"), local.keys)
                    assertArrayEquals(bytes, folders.openFile(root.uri, local.getValue("local.txt").id).second.use { it.readBytes() })
                    assertArrayEquals(remoteBytes, folders.openFile(root.uri, local.getValue("remote.txt").id).second.use { it.readBytes() })
                    assertArrayEquals(remoteBytes, peer.remote["/remote/remote.txt"])
                    assertFalse(peer.remote.containsKey("/remote/local.txt"))
                    assertEquals(0, peer.received.get())
                    assertEquals(1, peer.created.get())
                    assertEquals(peer.created.get(), peer.removed.get())
                    peer.healthy()
                }
            }
        }
    }

    @Test fun taskScopeConflictRedirectAndFailureNeverReportSuccess() = runBlocking<Unit> {
        for (fault in listOf("scope", "conflict", "redirect", "failed")) withFolder { root, id, parent ->
            create(parent, "new.txt")
            Peer(fault).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(root.uri, id), upload = true))
                assertEquals(fault, NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(peer.created.get(), peer.removed.get())
                if (fault == "conflict") assertEquals("keep", String(peer.remote.getValue("/remote/new.txt")!!))
                else assertTrue(peer.remote.isEmpty())
                if (fault != "failed") assertEquals(0, peer.received.get())
                peer.healthy()
            }
        }
    }

    @Test fun staleComparisonAndExclusiveDirectoryRacePreserveRemote() = runBlocking<Unit> {
        for (fault in listOf("stale", "directory-race")) withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true); create(tree, "new.txt")
            val selected = plan(root.uri, id)
            Peer(fault).use { peer ->
                if (fault == "stale") peer.remote["/remote/tree"] = null
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, selected, upload = true))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(setOf("/remote/tree"), peer.remote.keys)
                assertEquals(0, peer.created.get()); peer.healthy()
            }
        }
    }

    @Test fun changedLocalFileAbortsBeforeNormalEof() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val source = create(parent, "new.txt")
            val selected = plan(root.uri, id)
            Peer(onCreate = { context.contentResolver.openOutputStream(source, "wt")!!.use { it.write("changed".toByteArray()) } }).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, selected, upload = true))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertTrue(peer.remote.isEmpty()); assertEquals(1, peer.removed.get())
                // The peer may see an intentionally truncated chunked request when cancellation disconnects it.
            }
        }
    }

    @Test fun cancellationClosesComparisonAndOwnedUploadTask() = runBlocking<Unit> {
        for (fault in listOf("block-compare", "block-stage")) withFolder { root, id, parent ->
            create(parent, "new.txt")
            Peer(fault).use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(root.uri, id), upload = true))
                assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                assertFalse(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(root.uri, id), upload = true))
                NativeSftpCopies.cancel(); peer.release.countDown()
                assertEquals(NativeSftpCopies.Phase.STOPPED, finished().phase)
                assertTrue(peer.remote.isEmpty()); assertEquals(peer.created.get(), peer.removed.get())
            }
        }
    }

    @Test fun cleanupFailureKeepsCompletedFileAndReportsTask() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "new.txt")
            Peer("cleanup").use { peer ->
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan(root.uri, id), upload = true))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase); assertTrue(state.stagingRetained)
                assertArrayEquals(bytes, peer.remote["/remote/new.txt"]); peer.healthy()
            }
        }
    }

    @Test fun newDescendantsUploadThroughSharedDirectoriesWithoutReplacingFiles() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true)
            create(tree, "existing.txt"); create(tree, "new.txt")
            val nested = create(tree, "newdir", directory = true); create(nested, "中文.txt")
            Peer().use { peer ->
                peer.remote["/remote/tree"] = null
                peer.remote["/remote/tree/existing.txt"] = "keep".toByteArray()
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.UPLOAD)
                assertEquals(setOf("tree/new.txt", "tree/newdir", "tree/newdir/中文.txt"),
                    NativeSftpCopies.uploadCandidates(comparison).map { it.relative }.toSet())
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison, upload = true))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(3, state.copied); assertFalse(state.incomplete || state.stagingRetained)
                assertArrayEquals("keep".toByteArray(), peer.remote["/remote/tree/existing.txt"])
                assertArrayEquals(bytes, peer.remote["/remote/tree/new.txt"])
                assertArrayEquals(bytes, peer.remote["/remote/tree/newdir/中文.txt"])
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun changedSharedRemoteParentFailsBeforeCreatingUpload() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true); create(tree, "new.txt")
            Peer().use { peer ->
                peer.remote["/remote/tree"] = null
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.UPLOAD)
                peer.remote["/remote/tree"] = "replacement".toByteArray()
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison, upload = true))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(setOf("/remote/tree"), peer.remote.keys)
                assertArrayEquals("replacement".toByteArray(), peer.remote["/remote/tree"])
                assertEquals(0, peer.created.get()); peer.healthy()
            }
        }
    }

    @Test fun selectionRejectsExistingTargetsUnknownMetadataAndOrphanFiles() {
        val node = NativeSftpSync.Node("device", null, false, 0, 1)
        val action = NativeSftpSync.Action("new.txt", NativeSftpSync.ActionType.UPLOAD, NativeSftpSync.Reason.LOCAL_ONLY, node, null)
        val selected = NativeSftpSync.Plan(connection, 1, 0, listOf(action, action.copy(relative = "tree/orphan.txt"),
            action.copy(relative = "existing.txt", remote = node.copy(remotePath = "/remote/existing.txt")),
            action.copy(relative = "unknown.txt", local = node.copy(modifiedAtSeconds = null))), "/remote")
        assertEquals(listOf("new.txt"), NativeSftpCopies.uploadCandidates(selected).map { it.relative })
        assertThrows(IllegalArgumentException::class.java) {
            NativeSftpCopies.start(context, RuntimeSession("http://127.0.0.1:1", "fixture-cookie"), folders, Uri.EMPTY, "x",
                selected.copy(actions = listOf(action.copy(relative = "../escape"))), upload = true)
        }
    }

    @Test fun conflictUploadKeepsOriginalAndCopiesWholeLocalBranch() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            val tree = create(parent, "tree", directory = true)
            create(tree, "empty", directory = true)
            create(tree, "中文.txt"); create(tree, "zero.txt", byteArrayOf())
            create(parent, "unselected.txt", bytes)
            Peer().use { peer ->
                peer.remote["/remote/tree"] = "keep".toByteArray()
                peer.remote["/remote/unselected.txt"] = "remote".toByteArray()
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    upload = true, selection = NativeSftpCopies.Selection.CONFLICT_COPIES, requestedPaths = setOf("tree")))
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, state.phase)
                assertEquals(4, state.copied); assertFalse(state.incomplete || state.stagingRetained)
                val target = "/remote/${state.conflictDirectory}/tree"
                assertArrayEquals("keep".toByteArray(), peer.remote["/remote/tree"])
                assertArrayEquals("remote".toByteArray(), peer.remote["/remote/unselected.txt"])
                assertFalse(peer.remote.containsKey("/remote/${state.conflictDirectory}/unselected.txt"))
                assertArrayEquals(bytes, peer.remote["$target/中文.txt"])
                assertEquals(0, peer.remote.getValue("$target/zero.txt")!!.size)
                assertTrue(peer.remote.containsKey("$target/empty"))
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun conflictUploadRejectsChangedSourceAndExclusiveDirectoryRace() = runBlocking<Unit> {
        for (fault in listOf("stale", "directory-race")) withFolder { root, id, parent ->
            val source = create(parent, "new.txt")
            Peer(fault).use { peer ->
                peer.remote["/remote/new.txt"] = "keep".toByteArray()
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                if (fault == "stale") context.contentResolver.openOutputStream(source, "wt")!!.use { it.write("changed".toByteArray()) }
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    upload = true, selection = NativeSftpCopies.Selection.CONFLICT_COPIES))
                val state = finished()
                assertEquals(fault, NativeSftpCopies.Phase.FAILED, state.phase)
                assertArrayEquals("keep".toByteArray(), peer.remote["/remote/new.txt"])
                assertEquals(0, peer.created.get())
                assertEquals(if (fault == "stale") 1 else 2, peer.remote.size); peer.healthy()
            }
        }
    }

    @Test fun conflictUploadCancellationKeepsOriginalAndCleansTask() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "new.txt")
            Peer("block-stage").use { peer ->
                peer.remote["/remote/new.txt"] = "keep".toByteArray()
                val comparison = NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection,
                    "/remote", NativeSftpSync.Mode.BIDIRECTIONAL)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, comparison,
                    upload = true, selection = NativeSftpCopies.Selection.CONFLICT_COPIES))
                assertTrue(peer.waiting.await(5, TimeUnit.SECONDS))
                NativeSftpCopies.cancel(); peer.release.countDown()
                val state = finished()
                assertEquals(NativeSftpCopies.Phase.STOPPED, state.phase)
                assertTrue(state.incomplete)
                assertArrayEquals("keep".toByteArray(), peer.remote["/remote/new.txt"])
                assertEquals(2, peer.remote.size)
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    private suspend fun updatePlan(peer: Peer, root: NativeFolders.Root, id: String) =
        NativeSftpSync.compare(peer.session(), folders, root.uri, id, connection, "/remote",
            NativeSftpSync.Mode.UPLOAD, verifyContents = true)

    @Test fun verifiedUpdateUploadsUtf8OrEmptyFileAndPreservesRemoteBackup() = runBlocking<Unit> {
        for (content in listOf(bytes, byteArrayOf())) withFolder { root, id, parent ->
            val source = create(parent, "shared.txt", content)
            create(parent, "unselected.txt", bytes)
            val original = "Original remote".toByteArray()
            Peer().use { peer ->
                peer.remote["/remote/shared.txt"] = original
                peer.remote["/remote/unselected.txt"] = original
                val plan = updatePlan(peer, root, id)
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan,
                    upload = true, selection = NativeSftpCopies.Selection.VERIFIED_UPDATES,
                    requestedPaths = setOf("shared.txt")))
                val result = finished()
                assertEquals(NativeSftpCopies.Phase.COMPLETE, result.phase)
                assertFalse(result.incomplete || result.stagingRetained)
                assertArrayEquals(content, peer.remote["/remote/shared.txt"])
                assertTrue(NativeFolderReplacement.isBackup(result.backupPath))
                assertArrayEquals(original, peer.remote["/remote/${result.backupPath}"])
                assertEquals(3, peer.remote.size)
                assertArrayEquals(original, peer.remote["/remote/unselected.txt"])
                assertEquals(1, result.total)
                assertArrayEquals(content, context.contentResolver.openInputStream(source)!!.use { it.readBytes() })
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun verifiedUploadRejectsRemoteOrLocalChangesSincePreview() = runBlocking<Unit> {
        for (localChange in listOf(false, true)) withFolder { root, id, parent ->
            val source = create(parent, "shared.txt")
            Peer().use { peer ->
                val original = "Original remote".toByteArray()
                peer.remote["/remote/shared.txt"] = original
                val plan = updatePlan(peer, root, id)
                if (localChange) context.contentResolver.openOutputStream(source, "wt")!!.use {
                    it.write(bytes.copyOf().also { changed -> changed[0] = 'X'.code.toByte() })
                } else peer.remote["/remote/shared.txt"] = original.copyOf().also { it[0] = 'X'.code.toByte() }
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, plan,
                    upload = true, selection = NativeSftpCopies.Selection.VERIFIED_UPDATES))
                assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
                assertEquals(0, peer.received.get()); assertEquals(0, peer.renamed.get())
                assertEquals(1, peer.remote.size)
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun verifiedUploadRefusesAlteredStageAndPreservesOriginal() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "shared.txt")
            val original = "Original remote".toByteArray()
            Peer("altered-stage").use { peer ->
                peer.remote["/remote/shared.txt"] = original
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                    updatePlan(peer, root, id), upload = true, selection = NativeSftpCopies.Selection.VERIFIED_UPDATES))
                val result = finished()
                assertEquals(NativeSftpCopies.Phase.FAILED, result.phase)
                assertTrue(result.incomplete); assertEquals(0, peer.renamed.get())
                assertArrayEquals(original, peer.remote["/remote/shared.txt"])
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun verifiedUploadRenameRaceOrLostAcknowledgmentKeepsRecoverableFiles() = runBlocking<Unit> {
        for (fault in listOf("rename-race", "rename-ack", "final-rename-ack")) withFolder { root, id, parent ->
            create(parent, "shared.txt")
            val original = "Original remote".toByteArray()
            Peer(fault).use { peer ->
                peer.remote["/remote/shared.txt"] = original
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                    updatePlan(peer, root, id), upload = true, selection = NativeSftpCopies.Selection.VERIFIED_UPDATES))
                val result = finished()
                assertEquals(NativeSftpCopies.Phase.FAILED, result.phase)
                assertTrue(result.incomplete)
                assertArrayEquals(original, peer.remote["/remote/${result.backupPath}"])
                val staged = peer.remote.entries.filter { it.key.substringAfterLast('/').startsWith(".terma-update-") }
                if (fault == "final-rename-ack") {
                    assertTrue(staged.isEmpty())
                    assertArrayEquals(bytes, peer.remote["/remote/shared.txt"])
                } else {
                    assertArrayEquals(bytes, staged.single().value)
                    if (fault == "rename-race") assertArrayEquals("Concurrent remote".toByteArray(), peer.remote["/remote/shared.txt"])
                    else assertFalse(peer.remote.containsKey("/remote/shared.txt"))
                }
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun verifiedUploadCancellationAfterBackupKeepsBothVersionsAndDoesNotInstall() = runBlocking<Unit> {
        withFolder { root, id, parent ->
            create(parent, "shared.txt")
            val original = "Original remote".toByteArray()
            Peer("cancel-after-backup").use { peer ->
                peer.remote["/remote/shared.txt"] = original
                assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id,
                    updatePlan(peer, root, id), upload = true, selection = NativeSftpCopies.Selection.VERIFIED_UPDATES))
                val result = finished()
                assertEquals(NativeSftpCopies.Phase.STOPPED, result.phase)
                assertTrue(result.incomplete)
                assertEquals(1, peer.renamed.get())
                assertFalse(peer.remote.containsKey("/remote/shared.txt"))
                assertArrayEquals(original, peer.remote["/remote/${result.backupPath}"])
                assertArrayEquals(bytes, peer.remote.entries.single {
                    it.key.substringAfterLast('/').startsWith(".terma-update-")
                }.value)
                assertEquals(peer.created.get(), peer.removed.get()); peer.healthy()
            }
        }
    }

    @Test fun zReadRevocationStopsBeforeUploadContent() = runBlocking<Unit> {
        val root = folders.roots().single { it.name == fixture }
        val id = DocumentsContract.getTreeDocumentId(root.uri)
        create(folders.destination(root.uri, id), "revoked.txt")
        context.contentResolver.releasePersistableUriPermission(root.uri, android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        assertFalse(folders.roots().single { it.uri == root.uri }.writable)
        val selected = plan(root.uri, id)
        Peer().use { peer ->
            assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, selected, upload = true))
            assertEquals(NativeSftpCopies.Phase.COMPLETE, finished().phase)
            assertArrayEquals(bytes, peer.remote["/remote/revoked.txt"]); peer.healthy()
        }
        Peer(onCreate = { folders.forget(root.uri) }).use { peer ->
            assertTrue(NativeSftpCopies.start(context, peer.session(), folders, root.uri, id, selected, upload = true))
            assertEquals(NativeSftpCopies.Phase.FAILED, finished().phase)
            assertTrue(peer.remote.isEmpty()); assertEquals(0, peer.received.get()); assertEquals(1, peer.removed.get())
            peer.healthy()
        }
    }
}
