package com.zmide.terma

/** Unattended deletion grants narrow the manual, recoverable operation; they never authorize permanent deletion. */
internal object NativeSftpScheduledDeletions {
    const val MAX_FILES = 10
    const val MAX_PERCENT = 20
    const val MAX_DIRECTORIES = 2
    const val MAX_DIRECTORY_ITEMS = 10

    fun candidates(task: NativeSftpSchedules.Task,
        snapshot: NativeSftpBaseline.Snapshot): Map<Boolean, List<NativeSftpSync.Action>> {
        NativeSftpSchedules.validate(task)
        if (!task.deleteRemote && !task.deleteDevice) return emptyMap()
        val comparison = snapshot.comparison
        check(comparison.loaded.status == NativeSftpBaseline.Status.LOADED) { "Verified baseline required" }
        val selections = listOf(true, false).filter { if (it) task.deleteRemote else task.deleteDevice }
            .associateWith { NativeSftpDeletions.selected(comparison.plan, comparison, it, null) }
        check(task.deleteDirectories || selections.all { (upload, selected) -> selected.none {
            (if (upload) it.remote else it.local)?.directory == true
        } }) { "Directory deletion requires explicit manual review" }
        val record = checkNotNull(comparison.loaded.record)
        val affected = selections.flatMap { (upload, actions) ->
            val entries = if (upload) comparison.plan.remoteEntries else comparison.plan.localEntries
            actions.flatMap { action -> entries.filterKeys {
                it == action.relative || it.startsWith(action.relative + "/")
            }.values }
        }
        val count = affected.count { !it.directory }
        val tracked = record.entries.values.count { !it.directory }
        check(count <= MAX_FILES && count * 100 <= tracked * MAX_PERCENT) {
            "Too many missing files; compare and confirm them manually"
        }
        if (task.deleteDirectories) {
            val directories = selections.entries.sumOf { (upload, selected) ->
                selected.count { (if (upload) it.remote else it.local)?.directory == true }
            }
            check(directories <= MAX_DIRECTORIES && affected.size <= MAX_DIRECTORY_ITEMS &&
                affected.size * 100 <= record.entries.size * MAX_PERCENT) {
                "Too many missing directory items; compare and confirm them manually"
            }
        }
        check(affected.filterNot { it.directory }.sumOf { checkNotNull(it.size) * 2 } <= NativeSftpContent.MAX_TOTAL_BYTES) {
            "Select fewer files"
        }
        selections.forEach { (upload, selected) ->
            if (selected.isNotEmpty()) NativeSftpDeletions.validate(comparison.plan, selected, upload, comparison)
        }
        return selections
    }
}
