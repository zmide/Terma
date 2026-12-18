package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import kotlin.coroutines.coroutineContext

/** Upload to an exclusive staging name, keep the original backup, then use non-replacing SFTP rename. */
internal object NativeSftpRemoteReplacement {
    suspend fun run(session: RuntimeSession, folders: NativeFolders, root: Uri, directory: String,
        plan: NativeSftpSync.Plan, selected: List<NativeSftpSync.Action>, resources: NativeTransferResources,
        state: MutableStateFlow<NativeSftpCopies.State>, beforeWrite: suspend () -> Unit) {
        val uploader = NativeSftpFolderUpload(session, folders, root, directory, plan, resources, state, beforeWrite)
        for (action in selected) {
            coroutineContext.ensureActive()
            beforeWrite()
            val name = action.relative.substringAfterLast('/')
            val local = checkNotNull(action.local)
            val remote = checkNotNull(action.remote)
            val target = checkNotNull(remote.remotePath)
            val parent = target.substringBeforeLast('/').ifEmpty { "/" }
            val hashes = checkNotNull(plan.content?.hashes?.get(action.relative))
            suspend fun verifyLocal() {
                val digest = NativeSftpContent.localDigest(folders, root, name, local, resources)
                check(with(NativeSftpContent) { digest.toHex() } == hashes.local) { "Local source contents changed" }
            }
            suspend fun verifyRemote(node: NativeSftpSync.Node, expected: String) {
                val digest = NativeSftpContent.remoteDigest(session, folders, root, plan.connection.id, node, resources)
                check(with(NativeSftpContent) { digest.toHex() } == expected) { "Remote file contents changed" }
            }
            for (index in action.relative.split('/').dropLast(1).indices) {
                val path = action.relative.split('/').take(index + 1).joinToString("/")
                NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id,
                    checkNotNull(plan.remoteEntries[path]).also { check(it.directory) }, resources)
            }
            verifyLocal()
            verifyRemote(remote, hashes.remote)
            val temporary = NativeSftpSync.joinRemote(parent, ".terma-update-${java.util.UUID.randomUUID()}.tmp")
            NativeSftpSync.requireRemoteAbsent(session, plan.connection.id, temporary, resources)
            state.value = state.value.copy(phase = NativeSftpCopies.Phase.UPLOADING, name = action.relative,
                incomplete = true)
            uploader.upload(local, temporary, name, hashes.local)
            state.value = state.value.copy(phase = NativeSftpCopies.Phase.CHECKING)
            val staged = NativeSftpSync.remoteFile(session, plan.connection.id, temporary, resources)
            check(staged.size == local.size)
            verifyRemote(staged, hashes.local)
            verifyLocal()
            verifyRemote(remote, hashes.remote)
            beforeWrite()
            coroutineContext.ensureActive()
            val backupName = "Terma-original-${java.util.UUID.randomUUID()}"
            val backup = NativeSftpSync.joinRemote(parent, backupName)
            state.value = state.value.copy(backupPath = (action.relative.split('/').dropLast(1) + backupName).joinToString("/"))
            rename(session, plan.connection.id, target, backup, resources)
            verifyRemote(NativeSftpSync.remoteFile(session, plan.connection.id, backup, resources), hashes.remote)
            beforeWrite()
            coroutineContext.ensureActive()
            rename(session, plan.connection.id, temporary, target, resources)
            verifyRemote(NativeSftpSync.remoteFile(session, plan.connection.id, target, resources), hashes.local)
            state.value = state.value.copy(copied = state.value.copied + 1, incomplete = false)
        }
        state.value = state.value.copy(phase = NativeSftpCopies.Phase.COMPLETE)
    }

    internal fun rename(session: RuntimeSession, connectionId: Int, from: String, to: String,
        resources: NativeTransferResources) {
        NativeSftpSync.requireSafeRemotePath(from)
        NativeSftpSync.requireSafeRemotePath(to)
        val request = session.request("/api/connections/$connectionId/sftp/rename")
        resources.track(request)
        try {
            request.requestMethod = "POST"; request.doOutput = true
            request.setRequestProperty("Content-Type", "application/json")
            request.outputStream.use { it.write(JSONObject().put("from", from).put("to", to).toString().toByteArray(Charsets.UTF_8)) }
            check(request.responseCode == 200 && NativeWorkspaceFiles.json(request).optBoolean("ok")) {
                "Rename not confirmed; inspect original backup and staging file"
            }
        } finally { resources.disconnect(request) }
    }
}
