package com.zmide.terma

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.UUID
import kotlin.coroutines.coroutineContext

/** The same comparison/copy engine as the manual page, with persisted directory and account guards. */
internal class NativeSftpScheduleRunner(private val context: Context, private val folders: NativeFolders = NativeFolders(context),
    private val baselines: NativeSftpBaseline = NativeSftpBaseline(context)) {
    internal class Run {
        val resources = NativeTransferResources()
        private var copy: NativeSftpCopies.Handle? = null
        private var cancelled = false
        @Synchronized
        fun cancel() { cancelled = true; resources.cancel(); copy?.cancel() }
        suspend fun transfer(start: () -> NativeSftpCopies.Handle?) {
            coroutineContext.ensureActive()
            val handle = synchronized(this) {
                if (cancelled) throw CancellationException("Scheduled copy stopped")
                checkNotNull(start()) { "Another copy is active" }.also { copy = it }
            }
            try {
                synchronized(this) { if (cancelled) throw CancellationException("Scheduled copy stopped") }
                coroutineContext.ensureActive()
                val result = handle.await()
                check(result.phase == NativeSftpCopies.Phase.COMPLETE && !result.incomplete && !result.stagingRetained) {
                    "Scheduled copy needs attention"
                }
            } finally {
                withContext(NonCancellable) {
                    handle.cancel()
                    withTimeoutOrNull(5000) { handle.await() }
                }
                synchronized(this) { if (copy === handle) copy = null }
            }
        }
    }

    suspend fun prepare(session: RuntimeSession, root: Uri, trail: List<String>, plan: NativeSftpSync.Plan,
        intervalMinutes: Int, verifyContents: Boolean, updateExisting: Boolean = false,
        deleteRemote: Boolean = false, deleteDevice: Boolean = false,
        deleteDirectories: Boolean = false, restoreMissing: Boolean = false): NativeSftpSchedules.Task {
        val resources = NativeTransferResources()
        try {
            val current = session.refresh()
            val identity = NativeSftpSchedules.identity(plan.connection, NativeSftpSync.connections(current, resources))
            val task = NativeSftpSchedules.Task(UUID.randomUUID().toString(),
                "${folders.entry(root, trail.last()).name} · ${plan.connection.name}".take(256),
                root, trail.toList(), plan.connection, identity, plan.remoteRoot, plan.mode,
                intervalMinutes, verifyContents, enabled = false, nextAt = System.currentTimeMillis(),
                updateExisting = updateExisting, deleteRemote = deleteRemote, deleteDevice = deleteDevice,
                deleteDirectories = deleteDirectories, restoreMissing = restoreMissing)
            NativeSftpSchedules.validate(task)
            NativeSftpSchedules.resolve(folders, task)
            NativeSftpRecovery(context).requireClear(root, plan.connection, plan.remoteRoot, localTrail = trail)
            // Re-resolve the saved absolute remote directory before recording a future grant.
            val compared = NativeSftpSync.compare(current, folders, root, trail.last(), plan.connection,
                plan.remoteRoot, plan.mode, resources, closeResources = false, verifyContents = verifyContents)
            val rawIdentity = NativeSftpSchedules.requireIdentity(current, task, resources)
            val snapshot = baselines.snapshot(compared, root, trail.last(), rawIdentity)
            baselines.requireUnchanged(snapshot)
            if (updateExisting || deleteRemote || deleteDevice || restoreMissing)
                check(snapshot.comparison.loaded.status == NativeSftpBaseline.Status.LOADED) {
                "Save a verified baseline before authorizing updates or deletions"
            }
            // An unchecked preview has no baseline annotation. Both forms must
            // still match the fresh folder contents; execution always applies the checkpoint.
            check((snapshot.comparison.plan == plan || compared == plan) && compared.remoteRoot == task.remoteRoot) {
                "Comparison changed; compare again"
            }
            coroutineContext.ensureActive()
            return task
        } finally { resources.close() }
    }

    suspend fun execute(session: RuntimeSession, task: NativeSftpSchedules.Task, run: Run) {
        NativeSftpSchedules.validate(task)
        val current = session.refresh()
        val directions = when (task.mode) {
            NativeSftpSync.Mode.UPLOAD -> listOf(true)
            NativeSftpSync.Mode.DOWNLOAD -> listOf(false)
            NativeSftpSync.Mode.BIDIRECTIONAL -> listOf(false, true)
        }
        var baselineGuard: NativeSftpBaseline.Snapshot? = null
        suspend fun compare(): Pair<String, NativeSftpBaseline.Snapshot> {
            coroutineContext.ensureActive()
            baselineGuard?.let(baselines::requireUnchanged)
            val directory = NativeSftpSchedules.resolve(folders, task)
            NativeSftpRecovery(context).requireClear(task.root, task.connection, task.remoteRoot,
                localTrail = task.trail)
            NativeSftpSchedules.requireIdentity(current, task, run.resources)
            // Recompare before each direction. Completed downloads are not replayed as uploads,
            // and concurrent edits remain conflicts instead of authorizing replacement.
            val compared = NativeSftpSync.compare(current, folders, task.root, directory, task.connection,
                task.remoteRoot, task.mode, run.resources, closeResources = false, verifyContents = task.verifyContents)
            check(compared.remoteRoot == task.remoteRoot) { "Remote directory changed" }
            val identity = NativeSftpSchedules.requireIdentity(current, task, run.resources)
            val snapshot = baselines.snapshot(compared, task.root, directory, identity)
            baselineGuard?.let {
                baselines.requireUnchanged(it)
                check(it.token == snapshot.token) { "Baseline changed between copy directions" }
            }
            baselines.requireUnchanged(snapshot)
            if (task.updateExisting || task.deleteRemote || task.deleteDevice || task.restoreMissing)
                check(snapshot.comparison.loaded.status == NativeSftpBaseline.Status.LOADED) {
                "A saved baseline is required for automatic updates or deletions"
            }
            baselineGuard = snapshot
            return directory to snapshot
        }
        // Bound both directions together before any write; a new missing item requires a new run.
        val deletions = if (task.deleteRemote || task.deleteDevice)
            NativeSftpScheduledDeletions.candidates(task, compare().second) else emptyMap()
        val restorations = if (task.restoreMissing)
            NativeSftpScheduledRestores.candidates(task, compare().second) else emptyMap()
        if (restorations.values.any { it.isNotEmpty() }) {
            val snapshot = compare().second
            check(NativeSftpScheduledRestores.candidates(task, snapshot) == restorations) {
                "Missing files changed before scheduled restoration"
            }
            for ((upload, selected) in restorations) NativeSftpScheduledRestores.verifySources(current,
                folders, task.root, snapshot, selected, upload, run.resources) {
                NativeSftpSchedules.resolve(folders, task)
                NativeSftpSchedules.requireIdentity(current, task, run.resources)
                baselines.requireUnchanged(snapshot)
            }
        }
        val passes = directions.flatMap { upload ->
            buildList {
                if (deletions[upload]?.isNotEmpty() == true)
                    add(upload to NativeSftpCopies.Selection.PROTECTED_DELETIONS)
                if (restorations[upload]?.isNotEmpty() == true)
                    add(upload to NativeSftpCopies.Selection.RESTORE_MISSING)
                add(upload to NativeSftpCopies.Selection.NEW_BRANCHES)
                if (task.updateExisting) add(upload to NativeSftpCopies.Selection.VERIFIED_UPDATES)
            }
        }
        for ((upload, selection) in passes) {
            val (directory, snapshot) = compare()
            val plan = snapshot.comparison.plan
            val deleting = selection == NativeSftpCopies.Selection.PROTECTED_DELETIONS
            val restoring = selection == NativeSftpCopies.Selection.RESTORE_MISSING
            val selected = when (selection) {
                NativeSftpCopies.Selection.RESTORE_MISSING ->
                    NativeSftpScheduledRestores.candidates(task, snapshot).getValue(upload).also {
                        check(it == restorations.getValue(upload)) { "Missing files changed during scheduled restoration" }
                    }
                NativeSftpCopies.Selection.PROTECTED_DELETIONS ->
                    NativeSftpDeletions.selected(plan, snapshot.comparison, upload, null).also {
                        check(it == deletions.getValue(upload)) { "Missing files changed during scheduled copy" }
                    }
                NativeSftpCopies.Selection.VERIFIED_UPDATES -> NativeSftpScheduledUpdates.candidates(snapshot, upload)
                else -> if (upload) NativeSftpCopies.uploadCandidates(plan) else NativeSftpCopies.candidates(plan)
            }
            coroutineContext.ensureActive()
            if (selected.isNotEmpty()) run.transfer {
                NativeSftpCopies.startScheduled(context, current, folders, task.root, directory, plan, upload, task.identity,
                    selection = selection, requestedPaths = if (selection == NativeSftpCopies.Selection.NEW_BRANCHES || restoring)
                        NativeSftpCopies.branchRoots(selected) else selected.map { it.relative }.toSet(),
                    baselineSnapshot = if (deleting || restoring) snapshot else null,
                    baselineStore = if (deleting || restoring) baselines else null,
                    beforeWrite = {
                        baselines.requireUnchanged(snapshot)
                    },
                    localTrail = task.trail)
            }
            baselines.requireUnchanged(snapshot)
        }
        // Revocation, account editing or a source change during the last copy must not schedule another run.
        NativeSftpSchedules.resolve(folders, task)
        NativeSftpRecovery(context).requireClear(task.root, task.connection, task.remoteRoot,
            localTrail = task.trail)
        NativeSftpSchedules.requireIdentity(current, task, run.resources)
        baselineGuard?.let(baselines::requireUnchanged)
        if (task.updateExisting || task.restoreMissing) {
            val directory = NativeSftpSchedules.resolve(folders, task)
            val compared = NativeSftpSync.compare(current, folders, task.root, directory, task.connection,
                task.remoteRoot, task.mode, run.resources, closeResources = false, verifyContents = true)
            check(compared.remoteRoot == task.remoteRoot) { "Remote directory changed" }
            val identity = NativeSftpSchedules.requireIdentity(current, task, run.resources)
            val final = baselines.snapshot(compared, task.root, directory, identity)
            baselineGuard?.let {
                baselines.requireUnchanged(it)
                check(it.token == final.token) { "Baseline changed before completion" }
            }
            NativeSftpSchedules.resolve(folders, task)
            coroutineContext.ensureActive()
            baselines.advance(final)
        }
        coroutineContext.ensureActive()
    }
}
