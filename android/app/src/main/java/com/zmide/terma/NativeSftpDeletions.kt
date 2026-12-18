package com.zmide.terma

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.coroutines.coroutineContext

/**
 * Explicit deletion propagation with a reversible backup.
 *
 * A missing side is never recreated and the remaining counterpart is never
 * permanently deleted. The counterpart is renamed to a visible
 * Terma-original-* entry only after its baseline hash and metadata are
 * revalidated.
 */
internal object NativeSftpDeletions {
    fun selected(plan: NativeSftpSync.Plan, baseline: NativeSftpBaseline.Comparison,
        upload: Boolean, requestedPaths: Set<String>?): List<NativeSftpSync.Action> {
        if ((!upload && plan.mode == NativeSftpSync.Mode.UPLOAD) ||
            (upload && plan.mode == NativeSftpSync.Mode.DOWNLOAD)) return emptyList()
        if (baseline.loaded.status != NativeSftpBaseline.Status.LOADED) return emptyList()
        val record = baseline.loaded.record ?: return emptyList()
        val annotated = NativeSftpBaseline.actions(plan, record)
        val result = annotated.filter { action ->
            action.type == NativeSftpSync.ActionType.CONFLICT &&
                action.reason == NativeSftpSync.Reason.BASELINE_MISSING &&
                (plan.localEntries.keys + plan.remoteEntries.keys).none {
                    it != action.relative && it.equals(action.relative, ignoreCase = true)
                } &&
                action.relative.split('/').dropLast(1).indices.all { index ->
                    val parent = action.relative.split('/').take(index + 1).joinToString("/")
                    plan.localEntries[parent]?.directory == true &&
                        plan.remoteEntries[parent]?.directory == true &&
                        record.entries[parent]?.directory == true &&
                        (plan.localEntries.keys + plan.remoteEntries.keys).none {
                            it != parent && it.equals(parent, ignoreCase = true)
                        }
                } &&
                (if (upload) action.local == null && action.remote != null
                else action.remote == null && action.local != null) &&
                eligibleBranch(plan, record, action.relative, upload)
        }
        val filtered = requestedPaths?.let { requested ->
            require(requested.isNotEmpty() && requested.size <= NativeSftpSync.MAX_ENTRIES)
            require(result.map { it.relative }.toSet().containsAll(requested))
            result.filter { it.relative in requested }
        } ?: result
        require(filtered.size <= NativeSftpSync.MAX_ENTRIES)
        return filtered.sortedBy { it.relative }
    }

    /** A whole missing subtree is one choice; every remaining entry must belong to its verified baseline. */
    private fun eligibleBranch(plan: NativeSftpSync.Plan, record: NativeSftpBaseline.Record,
        path: String, upload: Boolean): Boolean {
        val remaining = if (upload) plan.remoteEntries else plan.localEntries
        val missing = if (upload) plan.localEntries else plan.remoteEntries
        val expected = record.entries.filterKeys { it == path || it.startsWith("$path/") }
        val actual = remaining.filterKeys { it == path || it.startsWith("$path/") }
        if (expected.isEmpty() || expected.keys != actual.keys ||
            missing.keys.any { it == path || it.startsWith("$path/") }) return false
        return actual.all { (name, node) ->
            val saved = checkNotNull(expected[name])
            node.directory == saved.directory &&
                (if (node.directory) saved.sha256 == null else
                    node.size?.let { it in 0..NativeSftpContent.MAX_FILE_BYTES } == true &&
                        node.modifiedAtSeconds != null && saved.sha256?.matches(Regex("[a-f0-9]{64}")) == true) &&
                (remaining.keys + missing.keys).none { it != name && it.equals(name, ignoreCase = true) }
        }
    }

    fun validate(plan: NativeSftpSync.Plan, selected: List<NativeSftpSync.Action>,
        upload: Boolean, baseline: NativeSftpBaseline.Comparison) {
        require(selected.isNotEmpty() && selected.size <= NativeSftpSync.MAX_ENTRIES)
        require(baseline.loaded.status == NativeSftpBaseline.Status.LOADED)
        val record = checkNotNull(baseline.loaded.record)
        require(selected == NativeSftpDeletions.selected(plan, baseline, upload, selected.map { it.relative }.toSet()))
        require(selected.map { it.relative.lowercase(java.util.Locale.ROOT) }.distinct().size == selected.size)
        NativeSftpSync.requireSafeRemotePath(plan.remoteRoot)
        var verificationBytes = 0L
        for (action in selected) {
            val parts = action.relative.split('/')
            require(parts.size <= NativeSftpSync.MAX_DEPTH)
            parts.forEach(WorkspaceFileImports::requireName)
            val counterpart = checkNotNull(if (upload) action.remote else action.local)
            val branch = (if (upload) plan.remoteEntries else plan.localEntries)
                .filterKeys { it == action.relative || it.startsWith(action.relative + "/") }
            // Hash every file before the rename and its backup afterwards.
            verificationBytes += branch.values.filterNot { it.directory }.sumOf { checkNotNull(it.size) * 2 }
            require(verificationBytes <= NativeSftpContent.MAX_TOTAL_BYTES) { "Select fewer files" }
            val baselineEntry = record.entries[action.relative]
            require(baselineEntry != null && baselineEntry.directory == counterpart.directory)
            val remote = parts.fold(plan.remoteRoot, NativeSftpSync::joinRemote)
            NativeSftpSync.requireSafeRemotePath(remote)
            if (upload) require(counterpart.remotePath == remote)
            else require(counterpart.id != null && counterpart.remotePath == null)
        }
    }

    suspend fun run(context: Context, session: RuntimeSession, folders: NativeFolders, root: Uri,
        directory: String, plan: NativeSftpSync.Plan, selected: List<NativeSftpSync.Action>,
        upload: Boolean, baseline: NativeSftpBaseline.Comparison, resources: NativeTransferResources,
        state: MutableStateFlow<NativeSftpCopies.State>, beforeWrite: suspend () -> Unit) {
        val record = checkNotNull(baseline.loaded.record)
        if (!upload) check(NativeFolderReplacement.supported(root)) { "Provider updates not supported" }
        suspend fun requireCurrent(action: NativeSftpSync.Action) {
            beforeWrite()
            val fresh = NativeSftpSync.compare(session, folders, root, directory, plan.connection,
                plan.remoteRoot, plan.mode, resources, closeResources = false)
            beforeWrite()
            val current = selected(fresh, baseline, upload, setOf(action.relative)).single()
            check(current.local == action.local && current.remote == action.remote) { "Deletion preview changed" }
            val missing = if (upload) fresh.localEntries else fresh.remoteEntries
            check(missing.keys.none { it.equals(action.relative, ignoreCase = true) }) { "Missing side reappeared" }
            val parts = action.relative.split('/')
            for (index in parts.dropLast(1).indices) {
                val parent = parts.take(index + 1).joinToString("/")
                check(fresh.localEntries[parent] == plan.localEntries[parent] &&
                    fresh.remoteEntries[parent] == plan.remoteEntries[parent]) { "Parent directory changed" }
            }
            coroutineContext.ensureActive()
        }
        for (action in selected) {
            coroutineContext.ensureActive()
            requireCurrent(action)
            val parts = action.relative.split('/')
            val counterpart = checkNotNull(if (upload) action.remote else action.local)
            if (counterpart.directory) {
                NativeSftpDirectoryPreservation.run(context, session, folders, root, directory, plan,
                    action, upload, record, resources, state, beforeWrite = { requireCurrent(action) })
                beforeWrite()
                state.value = state.value.copy(copied = state.value.copied + 1, incomplete = false)
                continue
            }
            val baselineHash = checkNotNull(record.entries[action.relative]?.sha256)
            for (index in parts.dropLast(1).indices) {
                val relative = parts.take(index + 1).joinToString("/")
                val parent = if (upload) plan.remoteEntries[relative] else plan.localEntries[relative]
                check(parent?.directory == true) { "Parent directory changed" }
                if (upload) NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id,
                    parent, resources)
            }
            state.value = state.value.copy(phase = NativeSftpCopies.Phase.CHECKING,
                name = action.relative)
            if (upload) {
                val remote = checkNotNull(counterpart.remotePath)
                NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id, counterpart, resources)
                val digest = NativeSftpContent.remoteDigest(session, folders, root,
                    plan.connection.id, counterpart, resources)
                check(with(NativeSftpContent) { digest.toHex() } == baselineHash) {
                    "Remote counterpart changed"
                }
                val backupName = "Terma-original-${java.util.UUID.randomUUID()}"
                val backup = NativeSftpSync.joinRemote(remote.substringBeforeLast('/').ifEmpty { "/" }, backupName)
                NativeSftpSync.requireRemoteAbsent(session, plan.connection.id, backup, resources)
                requireCurrent(action)
                coroutineContext.ensureActive()
                NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id, counterpart, resources)
                state.value = state.value.copy(backupPath =
                    (parts.dropLast(1) + backupName).joinToString("/"), incomplete = true)
                NativeSftpRemoteReplacement.rename(session, plan.connection.id, remote, backup, resources)
                val renamed = NativeSftpSync.remoteFile(session, plan.connection.id, backup, resources)
                val verified = NativeSftpContent.remoteDigest(session, folders, root,
                    plan.connection.id, renamed, resources)
                check(with(NativeSftpContent) { verified.toHex() } == baselineHash) {
                    "Remote backup contents changed"
                }
                NativeSftpSync.requireRemoteAbsent(session, plan.connection.id, remote, resources)
            } else {
                var parentId = directory
                for (index in parts.dropLast(1).indices) {
                    val path = parts.take(index + 1).joinToString("/")
                    parentId = checkNotNull(plan.localEntries[path]?.id)
                }
                NativeSftpSync.requireRemoteAbsent(session, plan.connection.id,
                    parts.fold(plan.remoteRoot, NativeSftpSync::joinRemote), resources)
                NativeFolderReplacement(context, folders, root, parentId)
                    .preserve(parts.last(), counterpart, baselineHash, resources, { requireCurrent(action) }) { backup ->
                    state.value = state.value.copy(backupPath =
                        (parts.dropLast(1) + backup).joinToString("/"), incomplete = true)
                }
            }
            beforeWrite()
            state.value = state.value.copy(copied = state.value.copied + 1, incomplete = false)
        }
        state.value = state.value.copy(phase = NativeSftpCopies.Phase.COMPLETE)
    }

}
