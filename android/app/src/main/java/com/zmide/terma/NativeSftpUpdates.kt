package com.zmide.terma

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.coroutines.coroutineContext

/** Only explicitly previewed, content-verified downloads may update existing regular files. */
internal object NativeSftpUpdates {
    fun candidates(plan: NativeSftpSync.Plan, upload: Boolean = false): List<NativeSftpSync.Action> {
        if ((!upload && plan.mode == NativeSftpSync.Mode.UPLOAD) ||
            (upload && plan.mode == NativeSftpSync.Mode.DOWNLOAD)) return emptyList()
        return plan.actions.filter { action ->
            val local = action.local
            val remote = action.remote
            val hashes = plan.content?.hashes?.get(action.relative)
            action.type == (if (upload) NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD) && local?.directory == false &&
                remote?.directory == false && local.size != null && remote.size != null &&
                local.modifiedAtSeconds != null && remote.modifiedAtSeconds != null &&
                local.size in 0..NativeSftpContent.MAX_FILE_BYTES &&
                remote.size in 0..NativeSftpContent.MAX_FILE_BYTES &&
                plan.content?.files?.get(action.relative) == NativeSftpContent.Match.DIFFERENT &&
                hashes != null && hashes.local != hashes.remote &&
                listOf(hashes.local, hashes.remote).all { it.matches(Regex("[a-f0-9]{64}")) } }
            .sortedBy { it.relative }
    }

    suspend fun run(context: Context, session: RuntimeSession, folders: NativeFolders, root: Uri, directory: String,
        plan: NativeSftpSync.Plan, selected: List<NativeSftpSync.Action>, resources: NativeTransferResources,
        state: MutableStateFlow<NativeSftpCopies.State>, beforeWrite: suspend () -> Unit) {
        check(NativeFolderReplacement.supported(root))
        for (action in selected) {
            coroutineContext.ensureActive()
            beforeWrite()
            var parent = directory
            var destination = NativeFolderDestination(context, folders, root, directory)
            val parts = action.relative.split('/')
            for (index in parts.dropLast(1).indices) {
                val local = checkNotNull(plan.localEntries[parts.take(index + 1).joinToString("/")])
                destination = destination.existingChild(parts[index], checkNotNull(local.id))
                parent = local.id
            }
            val remote = checkNotNull(action.remote)
            val hashes = checkNotNull(plan.content?.hashes?.get(action.relative))
            val download = NativeSftpDownloadJob(session, plan.connection.id, remote, resources)
            state.value = state.value.copy(phase = NativeSftpCopies.Phase.DOWNLOADING, name = action.relative, stagedBytes = 0)
            try {
                download.stage { state.value = state.value.copy(stagedBytes = it); folders.requireWrite(root) }
                beforeWrite()
                NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id, remote, resources)
                state.value = state.value.copy(phase = NativeSftpCopies.Phase.COPYING, incomplete = true)
                val staged = NativeFolderFileCopy.copy(session, download.fetchPath,
                    ".terma-update-${java.util.UUID.randomUUID()}.tmp", checkNotNull(remote.size),
                    destination, resources, verifySource = beforeWrite, expectedHash = hashes.remote) { count ->
                    state.value = state.value.copy(bytes = state.value.bytes + count)
                }
                NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id, remote, resources)
                NativeFolderReplacement(context, folders, root, parent).commit(parts.last(), checkNotNull(action.local),
                    hashes.local, staged, remote.size, hashes.remote, resources, beforeWrite) { backup ->
                    state.value = state.value.copy(backupPath = (parts.dropLast(1) + backup).joinToString("/"))
                }
                state.value = state.value.copy(copied = state.value.copied + 1, incomplete = false)
            } finally {
                if (!download.cleanup()) state.value = state.value.copy(stagingRetained = true)
            }
        }
        state.value = state.value.copy(phase = NativeSftpCopies.Phase.COMPLETE)
    }
}
