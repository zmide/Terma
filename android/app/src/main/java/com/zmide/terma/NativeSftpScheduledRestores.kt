package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext

/** Explicit unattended restoration of unchanged checkpoint contents into an absent destination. */
internal object NativeSftpScheduledRestores {
    fun candidates(task: NativeSftpSchedules.Task,
        snapshot: NativeSftpBaseline.Snapshot): Map<Boolean, List<NativeSftpSync.Action>> {
        NativeSftpSchedules.validate(task)
        if (!task.restoreMissing) return emptyMap()
        val comparison = snapshot.comparison
        check(comparison.loaded.status == NativeSftpBaseline.Status.LOADED) { "Verified baseline required" }
        val record = checkNotNull(comparison.loaded.record)
        val plan = comparison.plan
        check(plan.mode == task.mode && plan.connection == task.connection && plan.remoteRoot == task.remoteRoot) {
            "Restoration comparison belongs to another task"
        }
        val selections = listOf(true, false).filter {
            task.mode != if (it) NativeSftpSync.Mode.DOWNLOAD else NativeSftpSync.Mode.UPLOAD
        }.associateWith { upload ->
            val selected = NativeSftpCopies.restoreCandidates(plan, upload, record)
            val missing = plan.actions.filter { it.reason == NativeSftpSync.Reason.BASELINE_MISSING &&
                (if (upload) it.remote == null && it.local != null else it.local == null && it.remote != null) }
            check(selected.map { it.relative }.toSet() == missing.map { it.relative }.toSet()) {
                "Missing branches changed; compare and confirm them manually"
            }
            selected.forEach { action ->
                val source = checkNotNull(if (upload) action.local else action.remote)
                val baseline = checkNotNull(record.entries[action.relative])
                check(source.directory == baseline.directory &&
                    (baseline.directory || source.size?.let { it in 0..NativeSftpContent.MAX_FILE_BYTES } == true &&
                        baseline.sha256?.matches(Regex("[a-f0-9]{64}")) == true)) { "Missing source needs review" }
                check((plan.localEntries.keys + plan.remoteEntries.keys).none {
                    it != action.relative && it.equals(action.relative, ignoreCase = true)
                }) { "Ambiguous missing path" }
            }
            selected
        }
        check(selections.values.flatten().sumOf { action ->
            val node = action.local ?: checkNotNull(action.remote)
            if (node.directory) 0L else checkNotNull(node.size)
        } <= NativeSftpContent.MAX_TOTAL_BYTES) { "Select fewer missing files" }
        return selections
    }

    suspend fun verifySources(session: RuntimeSession, folders: NativeFolders, root: Uri,
        snapshot: NativeSftpBaseline.Snapshot, selected: List<NativeSftpSync.Action>, upload: Boolean,
        resources: NativeTransferResources, beforeRead: suspend () -> Unit) {
        val record = checkNotNull(snapshot.comparison.loaded.record)
        for (action in selected) {
            coroutineContext.ensureActive()
            beforeRead()
            val source = checkNotNull(if (upload) action.local else action.remote)
            if (source.directory) continue
            val digest = if (upload) NativeSftpContent.localDigest(folders, root,
                action.relative.substringAfterLast('/'), source, resources)
            else NativeSftpContent.remoteDigest(session, folders, root,
                snapshot.comparison.plan.connection.id, source, resources)
            check(with(NativeSftpContent) { digest.toHex() } == record.entries[action.relative]?.sha256) {
                "Missing source contents changed; compare and confirm manually"
            }
            beforeRead()
        }
    }
}
