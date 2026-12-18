package com.zmide.terma

/** Unattended replacement only follows a verified one-sided change from the saved checkpoint. */
internal object NativeSftpScheduledUpdates {
    fun candidates(snapshot: NativeSftpBaseline.Snapshot, upload: Boolean): List<NativeSftpSync.Action> {
        val comparison = snapshot.comparison
        if (comparison.loaded.status != NativeSftpBaseline.Status.LOADED) return emptyList()
        val record = comparison.loaded.record ?: return emptyList()
        return NativeSftpUpdates.candidates(comparison.plan, upload).filter { action ->
            val baseline = record.entries[action.relative] ?: return@filter false
            val hashes = comparison.plan.content?.hashes?.get(action.relative) ?: return@filter false
            val reason = if (upload) NativeSftpSync.Reason.BASELINE_LOCAL else NativeSftpSync.Reason.BASELINE_REMOTE
            !baseline.directory && baseline.sha256 != null && action.reason == reason &&
                (if (upload) hashes.remote else hashes.local) == baseline.sha256 &&
                (if (upload) hashes.local else hashes.remote) != baseline.sha256
        }
    }
}
