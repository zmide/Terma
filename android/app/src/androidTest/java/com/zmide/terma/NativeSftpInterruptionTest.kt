package com.zmide.terma

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.provider.DocumentsContract
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.ui.Modifier
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme

/** Real process termination; the host's SSH/SFTP peer survives the Android process. */
class NativeSftpInterruptionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val arguments = InstrumentationRegistry.getArguments()
    private val fixture = arguments.getString("fixtureName").orEmpty().also {
        require(it.matches(Regex("Terma-folder-check-[a-f0-9]{8}")))
    }
    private val upload = arguments.getString("interruptionDirection").also {
        require(it in listOf("remote", "device"))
    } == "remote"
    private val kind = arguments.getString("interruptionKind").also { require(it in listOf("directory", "update", "restore")) }!!
    private val updating = kind == "update"
    private val restoring = kind == "restore"
    private val checkpoint = arguments.getString("renameCheckpoint", "backup").also {
        require(if (restoring) it == "copied" else it in listOf("backup", "installed") && (updating || it == "backup"))
    }
    private val folders = NativeFolders(context)
    private val marker = File(context.noBackupFilesDir, "$fixture-kill.ready")
    private val release = File(context.noBackupFilesDir, "$fixture-kill.release")
    private val scheduleFile = File(context.noBackupFilesDir, "$fixture-kill.json")
    private val baselineDirectory = File(context.noBackupFilesDir, "$fixture-kill-baseline")
    private val body = "Directory interruption 中文\n".toByteArray()
    private val originalBytes = "Original update 中文\n".toByteArray()
    private val replacement = if (checkpoint == "installed") byteArrayOf() else "Replacement update 中文\n".toByteArray()
    private val paths get() = if (updating) listOf("body.txt", "queued.txt") else listOf("tree")
    private suspend fun selectedRoot() = folders.roots().single { it.name == fixture }

    private fun create(parent: Uri, name: String, contents: ByteArray? = null): Uri {
        val document = checkNotNull(DocumentsContract.createDocument(context.contentResolver, parent,
            if (contents == null) DocumentsContract.Document.MIME_TYPE_DIR else "application/octet-stream", name))
        contents?.let { context.contentResolver.openOutputStream(document)!!.use { stream -> stream.write(it) } }
        return document
    }

    private suspend fun connection(session: RuntimeSession) = NativeSftpSync.connections(session).single {
        it.id == arguments.getString("fixtureConnectionId")!!.toInt()
    }.also {
        require(it.name == "SFTP interruption $fixture" && it.host == "10.0.2.2" && it.user == "tester")
    }

    private fun signal(phase: String, directory: String, operation: String = "", backup: String = "") {
        val bytes = JSONObject().put("phase", phase).put("upload", upload)
            .put("kind", kind).put("checkpoint", checkpoint)
            .put("pid", android.os.Process.myPid()).put("directory", directory)
            .put("operation", operation).put("backup", backup).toString().toByteArray()
        val storage = android.util.AtomicFile(marker)
        val output = storage.startWrite()
        try { output.write(bytes); storage.finishWrite(output) }
        catch (error: Exception) { storage.failWrite(output); throw error }
    }

    @Test fun renameInterruptionKeepsBackupAndRequiresOriginalScopeReview() = runBlocking<Unit> {
        when (arguments.getString("processKillPhase")) {
            "prepare" -> prepare()
            "verify" -> verify()
            else -> error("Choose an externally controlled process interruption phase")
        }
    }

    private suspend fun prepare(): Unit = coroutineScope {
        val selected = selectedRoot()
        val rootId = DocumentsContract.getTreeDocumentId(selected.uri)
        val parent = create(folders.destination(selected.uri, rootId), "$kind-interruption")
        val id = DocumentsContract.getDocumentId(parent)
        val trail = listOf(rootId, id)
        val source = if (updating) {
            paths.forEach { create(parent, it, originalBytes) }
            null
        } else {
            create(parent, "tree").also { tree ->
                create(tree, "empty")
                create(tree, "zero.txt", byteArrayOf())
                create(tree, "body.txt", body)
            }
        }
        repeat(9) { create(parent, "kept-$it.txt", byteArrayOf()) }
        repeat(8) { create(parent, "kept-directory-$it") }
        folders.children(selected.uri, rootId) // Register the selected child through the production boundary.
        val session = RuntimeSession.connect(context)
        val account = connection(session)
        val baselines = NativeSftpBaseline(baselineDirectory)
        suspend fun compare() = NativeSftpSync.compare(session, folders, selected.uri, id, account,
            "/", NativeSftpSync.Mode.BIDIRECTIONAL, verifyContents = true)
        val original = compare()
        assertTrue(NativeSftpBaseline.canEstablish(original))
        val identity = NativeSftpBaseline.identity(account, listOf(account))
        val key = NativeSftpBaseline.key(selected.uri, id, "/", original.mode, identity)
        baselines.save(NativeSftpBaseline.record(original, key))
        signal("baseline", id)
        withTimeout(120000) { while (!release.isFile) delay(50) }
        assertEquals("go", release.readText())
        if (upload != restoring) {
            if (updating) {
                val listing = folders.children(selected.uri, id)
                paths.forEach { name ->
                    val entry = listing.entries.single { it.name == name }
                    context.contentResolver.openOutputStream(folders.renamableFile(selected.uri, entry.id), "wt")!!
                        .use { it.write(replacement) }
                }
            } else assertTrue(DocumentsContract.deleteDocument(context.contentResolver, checkNotNull(source)))
        }
        val preview = baselines.snapshot(compare(), selected.uri, id, identity)
        val candidates = if (restoring) NativeSftpCopies.restoreCandidates(preview.comparison.plan,
            upload, preview.comparison.loaded.record)
            else if (updating) NativeSftpScheduledUpdates.candidates(preview, upload)
            else NativeSftpDeletions.selected(preview.comparison.plan, preview.comparison, upload, null)
        assertEquals(paths.toSet(), NativeSftpCopies.branchRoots(candidates))
        val runner = NativeSftpScheduleRunner(context, folders, baselines)
        val task = runner.prepare(session, selected.uri, trail, preview.comparison.plan,
            15, true, updateExisting = updating, deleteRemote = !updating && !restoring && upload,
            deleteDevice = !updating && !restoring && !upload, deleteDirectories = !updating && !restoring,
            restoreMissing = restoring)
        val store = NativeSftpSchedules(scheduleFile)
        store.add(task)
        val run = NativeSftpScheduleRunner.Run()
        val scheduled = upload || restoring
        val copying = if (scheduled) {
            store.enable(task, true, System.currentTimeMillis())
            val claimed = checkNotNull(store.claimDue(System.currentTimeMillis()))
            async(Dispatchers.IO) { runner.execute(session, claimed, run) }
        } else {
            assertTrue(NativeSftpCopies.start(context, session, folders, selected.uri, id,
                preview.comparison.plan, upload = false, selection = if (updating)
                    NativeSftpCopies.Selection.VERIFIED_UPDATES else NativeSftpCopies.Selection.PROTECTED_DELETIONS,
                requestedPaths = paths.toSet(), baselineSnapshot = preview, baselineStore = baselines,
                localTrail = trail, beforeWrite = {
                    val entries = folders.children(selected.uri, id).entries
                    val state = NativeSftpCopies.state.value
                    // After preservation, or after the first replacement is installed
                    // and verified, before the second file of the same batch starts.
                    val reached = !updating || if (checkpoint == "installed") state.copied == 1
                        else entries.none { it.name == "body.txt" }
                    if (reached && entries.any { NativeFolderReplacement.isBackup(it.name) }) {
                        signal("ready", id, state.operationId, state.backupPath)
                        awaitCancellation()
                    }
                }))
            null
        }
        try {
            if (scheduled) withTimeout(120000) {
                while (if (restoring) NativeSftpCopies.state.value.let {
                        it.bytes != body.size.toLong() || if (upload)
                            it.name != "tree/body.txt" || !it.incomplete else it.copied < 2
                    } else NativeSftpCopies.state.value.backupPath.isEmpty()) {
                    if (copying!!.isCompleted) { copying.await(); error("Copy ended before rename") }
                    delay(20)
                }
                val state = NativeSftpCopies.state.value
                signal("ready", id, state.operationId, state.backupPath)
            }
            withTimeout(120000) { awaitCancellation() } // The host must force-stop this process.
        } finally {
            run.cancel()
            copying?.cancelAndJoin()
            NativeSftpCopies.cancelAndWait()
            run.resources.close()
        }
    }

    private suspend fun verify() {
        val saved = JSONObject(marker.readText())
        assertNotEquals(saved.getInt("pid"), android.os.Process.myPid())
        assertEquals(upload, saved.getBoolean("upload"))
        assertEquals(kind, saved.getString("kind"))
        assertEquals(checkpoint, saved.getString("checkpoint"))
        assertFalse(NativeSftpCopies.state.value.active)
        val selected = selectedRoot()
        val id = saved.getString("directory")
        val backup = saved.getString("backup")
        if (restoring) assertEquals("", backup) else assertTrue(NativeFolderReplacement.isBackup(backup))
        val session = RuntimeSession.connect(context)
        val account = connection(session)
        val store = NativeSftpSchedules(scheduleFile)
        assertEquals(if (upload || restoring) NativeSftpSchedules.Result.RUNNING else NativeSftpSchedules.Result.READY,
            store.list().single().result)
        store.recoverInterrupted()
        val task = store.list().single()
        assertEquals(if (upload || restoring) NativeSftpSchedules.Result.INTERRUPTED else NativeSftpSchedules.Result.READY, task.result)
        assertFalse(task.enabled || task.runOnce)
        assertEquals(!updating && !restoring, task.deleteDirectories)
        assertEquals(updating, task.updateExisting)
        assertEquals(restoring, task.restoreMissing)
        assertNull(store.claimDue(System.currentTimeMillis() + 3600000))
        assertEquals(id, NativeSftpSchedules.resolve(folders, task))
        val recovery = NativeSftpRecovery(context)
        val pending = recovery.overlapping(selected.uri, account, "/", task.trail).single()
        assertEquals(saved.getString("operation"), pending.id)
        assertEquals(if (restoring) NativeSftpCopies.Selection.RESTORE_MISSING
            else if (updating) NativeSftpCopies.Selection.VERIFIED_UPDATES
            else NativeSftpCopies.Selection.PROTECTED_DELETIONS, pending.selection)
        assertEquals(if (restoring) listOf("tree", "tree/body.txt", "tree/empty", "tree/zero.txt") else paths, pending.paths)
        assertEquals(id, pending.directory)
        assertEquals(upload, pending.upload)
        assertEquals(task.identity, pending.identity)
        suspend fun verifyPreserved() {
            if (restoring) {
                verifyRestoration(session, selected.uri, id, account, task)
                return
            }
            if (updating) {
                verifyUpdate(session, selected.uri, id, account, backup)
                val key = NativeSftpBaseline.key(selected.uri, id, "/", task.mode,
                    NativeSftpBaseline.identity(account, listOf(account)))
                val baseline = NativeSftpBaseline(baselineDirectory).load(key)
                assertEquals(NativeSftpBaseline.Status.LOADED, baseline.status)
                paths.forEach { assertEquals(sha256(originalBytes), baseline.record!!.entries.getValue(it).sha256) }
                return
            }
            val entries = if (upload) {
                val resources = NativeTransferResources()
                try { NativeSftpSync.scanRemote(session, account.id, "/$backup", resources, includeExcluded = true) }
                finally { resources.close() }
            } else {
                val listing = folders.children(selected.uri, id).entries
                assertFalse(listing.any { it.name == "tree" })
                val kept = listing.single { it.name == backup && it.directory }
                NativeSftpSync.scanLocal(folders, selected.uri, kept.id, includeExcluded = true)
            }
            assertEquals(setOf("body.txt", "empty", "zero.txt"), entries.keys)
            assertTrue(entries.getValue("empty").directory)
            assertEquals(0L, entries.getValue("zero.txt").size)
            val resources = NativeTransferResources()
            val actual = try {
                if (upload) NativeSftpContent.remoteDigest(session, folders, selected.uri,
                    account.id, entries.getValue("body.txt"), resources)
                else NativeSftpContent.localDigest(folders, selected.uri, "body.txt", entries.getValue("body.txt"), resources)
            } finally { resources.close() }
            assertArrayEquals(java.security.MessageDigest.getInstance("SHA-256").digest(body), actual)
            assertEquals(9, folders.children(selected.uri, id).entries.count { it.name.startsWith("kept-") && !it.directory })
            assertFalse(folders.children(selected.uri, id).entries.any { it.name == "later.txt" })
        }
        verifyPreserved()
        val runner = NativeSftpScheduleRunner(context, folders, NativeSftpBaseline(baselineDirectory))
        val run = NativeSftpScheduleRunner.Run()
        try {
            val failed = runCatching { runner.execute(session, task, run) }.exceptionOrNull()
            assertTrue(failed is IllegalStateException)
            assertEquals("An interrupted copy requires review before writing", failed?.message)
        } finally { run.cancel(); run.resources.close() }
        val fresh = NativeSftpSync.compare(session, folders, selected.uri, id, account, "/",
            NativeSftpSync.Mode.BIDIRECTIONAL)
        assertTrue(NativeSftpCopies.candidates(fresh).any { it.relative == "later.txt" })
        assertTrue(NativeSftpCopies.start(context, session, folders, selected.uri, id, fresh,
            requestedPaths = setOf("later.txt"), localTrail = task.trail))
        val rejected = withTimeout(20000) { NativeSftpCopies.state.first { !it.active } }
        NativeSftpCopies.cancelAndWait()
        assertEquals(NativeSftpCopies.Phase.FAILED, rejected.phase)
        assertEquals(listOf(pending), recovery.overlapping(selected.uri, account, "/", task.trail))
        reviewRecovery(session, selected, task, acknowledge = false)
        assertEquals(listOf(pending), recovery.overlapping(selected.uri, account, "/", task.trail))
        assertThrows(IllegalStateException::class.java) {
            recovery.acknowledge(listOf(pending), setOf(pending.id), selected.uri, id,
                fresh.copy(identity = "a".repeat(64)), task.trail)
        }
        assertThrows(IllegalStateException::class.java) {
            recovery.acknowledge(emptyList(), setOf(pending.id), selected.uri, id, fresh, task.trail)
        }
        reviewRecovery(session, selected, task, acknowledge = true)
        recovery.requireClear(selected.uri, account, "/", localTrail = task.trail)
        verifyPreserved()
        assertFalse(store.list().single().enabled)
        store.remove(task)
        assertTrue(DocumentsContract.deleteDocument(context.contentResolver, folders.destination(selected.uri, id)))
        assertTrue(baselineDirectory.deleteRecursively())
    }

    private fun sha256(bytes: ByteArray) = with(NativeSftpContent) {
        java.security.MessageDigest.getInstance("SHA-256").digest(bytes).toHex()
    }

    private suspend fun verifyRestoration(session: RuntimeSession, root: Uri, id: String,
        account: NativeSftpSync.Connection, task: NativeSftpSchedules.Task) {
        val resources = NativeTransferResources()
        try {
            val local = NativeSftpSync.scanLocal(folders, root, id, includeExcluded = true)
            val remote = NativeSftpSync.scanRemote(session, account.id, "/", resources, includeExcluded = true)
            val source = if (upload) local else remote
            val destination = if (upload) remote else local
            assertEquals(setOf("tree", "tree/body.txt", "tree/empty", "tree/zero.txt"),
                source.keys.filter { it == "tree" || it.startsWith("tree/") }.toSet())
            val copied = destination.keys.filter { it == "tree" || it.startsWith("tree/") }.toSet()
            assertTrue(copied.containsAll(setOf("tree", "tree/body.txt")))
            assertTrue(copied.all { it in setOf("tree", "tree/body.txt", "tree/empty") })
            assertFalse(destination.containsKey("tree/zero.txt"))
            assertTrue(source.getValue("tree/empty").directory)
            assertEquals(0L, source.getValue("tree/zero.txt").size)
            assertFalse((local.keys + remote.keys).any(NativeFolderReplacement::isBackup))
            for ((entries, onDevice) in listOf(local to true, remote to false)) {
                val node = entries.getValue("tree/body.txt")
                val digest = if (onDevice) NativeSftpContent.localDigest(folders, root, "body.txt", node, resources)
                    else NativeSftpContent.remoteDigest(session, folders, root, account.id, node, resources)
                assertEquals(sha256(body), with(NativeSftpContent) { digest.toHex() })
                assertEquals(9, entries.count { (name, value) -> name.startsWith("kept-") && !value.directory })
            }
            assertFalse(local.containsKey("later.txt"))
            val key = NativeSftpBaseline.key(root, id, "/", task.mode,
                NativeSftpBaseline.identity(account, listOf(account)))
            val saved = NativeSftpBaseline(baselineDirectory).load(key)
            assertEquals(NativeSftpBaseline.Status.LOADED, saved.status)
            assertEquals(sha256(body), saved.record!!.entries.getValue("tree/body.txt").sha256)
            assertTrue(saved.record!!.entries.getValue("tree/empty").directory)
        } finally { resources.close() }
    }

    private suspend fun verifyUpdate(session: RuntimeSession, root: Uri, id: String,
        account: NativeSftpSync.Connection, backup: String) {
        val resources = NativeTransferResources()
        try {
            val entries = if (upload) NativeSftpSync.scanRemote(session, account.id, "/", resources,
                includeExcluded = true) else NativeSftpSync.scanLocal(folders, root, id, includeExcluded = true)
            suspend fun content(name: String, bytes: ByteArray) {
                val node = entries.getValue(name)
                assertFalse(node.directory)
                assertEquals(bytes.size.toLong(), node.size)
                val digest = if (upload) NativeSftpContent.remoteDigest(session, folders, root, account.id, node, resources)
                    else NativeSftpContent.localDigest(folders, root, name, node, resources)
                assertEquals(sha256(bytes), with(NativeSftpContent) { digest.toHex() })
            }
            content(backup, originalBytes)
            content("queued.txt", originalBytes)
            val staged = entries.keys.filter { it.startsWith(".terma-update-") && it.endsWith(".tmp") }
            if (checkpoint == "installed") {
                assertTrue(staged.isEmpty())
                content("body.txt", replacement)
            } else {
                assertFalse(entries.containsKey("body.txt"))
                assertEquals(1, staged.size)
                content(staged.single(), replacement)
            }
            assertEquals(1, entries.keys.count(NativeFolderReplacement::isBackup))
            assertEquals(9, entries.count { (name, node) -> name.startsWith("kept-") && !node.directory })
            assertFalse(folders.children(root, id).entries.any { it.name == "later.txt" })
        } finally { resources.close() }
    }

    private fun reviewRecovery(session: RuntimeSession, selected: NativeFolders.Root,
        task: NativeSftpSchedules.Task, acknowledge: Boolean) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val ui = NativeUiDriver(instrumentation)
        SftpScheduleTestActivity.content = {
            MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).safeDrawingPadding()) {
                    SftpSyncScreen(session, folders, selected.uri, task.trail.last(), selected.name,
                        onClose = {}, localTrail = task.trail)
                }
            }
        }
        val activity = instrumentation.startActivitySync(Intent(context, SftpScheduleTestActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)) as SftpScheduleTestActivity
        fun capture(stage: String) {
            instrumentation.waitForIdleSync()
            val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
            try { File(context.cacheDir, "$fixture-$kind-${if (upload) "remote" else "device"}-$checkpoint-$stage.png")
                .outputStream().use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) } }
            finally { bitmap.recycle() }
        }
        try {
            ui.waitText(activity.getString(R.string.sftp_sync_connection))
            val scroll = ui.waitForScrollableOrRoot()
            val account = task.connection
            ui.tap(ui.revealTextAction(activity.getString(R.string.sftp_sync_connection_row,
                account.name, account.host, account.port), scroll))
            ui.tap(ui.revealTextAction(activity.getString(R.string.sftp_sync_compare), scroll))
            ui.revealText(activity.getString(R.string.sftp_recovery_blocked, 1), scroll)
            if (!acknowledge) capture("blocked")
            ui.tap(ui.revealTextAction(activity.getString(R.string.sftp_recovery_review), scroll))
            ui.waitText(activity.getString(R.string.sftp_recovery_title))
            val pending = NativeSftpRecovery(context).overlapping(selected.uri, task.connection,
                task.remoteRoot, task.trail).single()
            val affected = if (pending.paths.size == 1) pending.paths.first() else activity.getString(
                R.string.sftp_recovery_more_paths, pending.paths.first(), pending.paths.size - 1)
            val time = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT,
                java.text.DateFormat.SHORT).format(java.util.Date(pending.createdAt))
            val reviewScroll = ui.waitForScrollableOrRoot()
            ui.assertVisible(ui.revealText(activity.getString(R.string.sftp_recovery_entry, time,
                activity.getString(if (upload) R.string.sftp_sync_upload else R.string.sftp_sync_download),
                affected, pending.id.take(8)), reviewScroll))
            ui.assertVisible(ui.waitText(activity.getString(R.string.sftp_recovery_selected, 1, 1)))
            val confirm = ui.waitTextAction(activity.getString(R.string.sftp_recovery_confirm))
            ui.assertVisible(confirm)
            val close = ui.waitTextAction(activity.getString(R.string.share_receive_close))
            ui.assertVisible(close)
            if (acknowledge) {
                ui.tap(confirm)
                runBlocking {
                    withTimeout(30000) {
                        while (NativeSftpRecovery(context).overlapping(selected.uri, task.connection,
                            task.remoteRoot, task.trail).isNotEmpty()) delay(50)
                    }
                }
            } else {
                capture("review")
                ui.tap(close) // Dismissal must leave the persisted barrier intact.
            }
        } finally {
            instrumentation.runOnMainSync { activity.finishAndRemoveTask() }
            SftpScheduleTestActivity.content = null
        }
    }
}
