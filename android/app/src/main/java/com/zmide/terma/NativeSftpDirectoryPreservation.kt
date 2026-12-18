package com.zmide.terma

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.coroutines.coroutineContext

/** Preserve a complete baseline subtree with one rename. Never merge, replace or permanently delete it. */
internal object NativeSftpDirectoryPreservation {
    suspend fun run(context: Context, session: RuntimeSession, folders: NativeFolders, root: Uri,
        directory: String, plan: NativeSftpSync.Plan, action: NativeSftpSync.Action, upload: Boolean,
        baseline: NativeSftpBaseline.Record, resources: NativeTransferResources,
        state: MutableStateFlow<NativeSftpCopies.State>, beforeWrite: suspend () -> Unit) {
        val original = checkNotNull(if (upload) action.remote else action.local)
        require(original.directory)
        val parts = action.relative.split('/')
        parts.forEach(WorkspaceFileImports::requireName)
        val entries = if (upload) plan.remoteEntries else plan.localEntries
        val prefix = action.relative + "/"
        val expected = entries.filterKeys { it.startsWith(prefix) }.mapKeys { it.key.removePrefix(prefix) }
        var parentId = directory
        for (index in parts.dropLast(1).indices) {
            val parent = parts.take(index + 1).joinToString("/")
            if (upload) NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id,
                checkNotNull(plan.remoteEntries[parent]), resources)
            else parentId = checkNotNull(plan.localEntries[parent]?.id)
        }
        suspend fun localRoot(node: NativeSftpSync.Node, name: String) {
            folders.destination(root, parentId)
            val listing = folders.children(root, parentId, NativeFolders.MAX_ENTRIES)
            check(!listing.more)
            val entry = listing.entries.singleOrNull { it.name.equals(name, ignoreCase = true) }
            check(entry != null && entry.id == node.id && entry.name == name &&
                entry.nameExact && entry.directory) { "Directory changed" }
        }
        suspend fun scan(node: NativeSftpSync.Node, name: String): Map<String, NativeSftpSync.Node> {
            coroutineContext.ensureActive()
            return if (upload) {
                NativeSftpSync.requireRemoteUnchanged(session, plan.connection.id, node, resources)
                NativeSftpSync.scanRemote(session, plan.connection.id, checkNotNull(node.remotePath),
                    resources, includeExcluded = true)
            } else {
                localRoot(node, name)
                NativeSftpSync.scanLocal(folders, root, checkNotNull(node.id), includeExcluded = true)
            }
        }
        suspend fun verify(node: NativeSftpSync.Node, name: String, originalLocation: Boolean) {
            val actual = scan(node, name)
            check(actual.keys == expected.keys && actual.all { (path, value) ->
                val prior = checkNotNull(expected[path])
                val saved = checkNotNull(baseline.entries[prefix + path])
                saved.directory == value.directory && value.directory == prior.directory &&
                    value.size == prior.size && value.modifiedAtSeconds == prior.modifiedAtSeconds &&
                    (!originalLocation || value == prior)
            }) { "Directory membership or metadata changed" }
            for ((path, value) in actual.toSortedMap()) {
                coroutineContext.ensureActive()
                if (!upload) folders.requireWrite(root) else folders.requireRead(root)
                if (value.directory) continue
                val hash = if (upload) NativeSftpContent.remoteDigest(session, folders, root,
                    plan.connection.id, value, resources)
                else NativeSftpContent.localDigest(folders, root, path.substringAfterLast('/'), value, resources)
                check(with(NativeSftpContent) { hash.toHex() } == baseline.entries[prefix + path]?.sha256) {
                    "Directory contents changed"
                }
            }
            check(scan(node, name) == actual) { "Directory changed during verification" }
        }
        state.value = state.value.copy(phase = NativeSftpCopies.Phase.CHECKING, name = action.relative)
        beforeWrite()
        verify(original, parts.last(), originalLocation = true)
        beforeWrite()
        // The complete inclusive scan also rejects excluded backup/staging names not present in the baseline.
        check(scan(original, parts.last()) == expected) { "Directory changed before rename" }
        coroutineContext.ensureActive()
        val backupName = "Terma-original-${java.util.UUID.randomUUID()}"
        val backupPath = (parts.dropLast(1) + backupName).joinToString("/")
        state.value = state.value.copy(backupPath = backupPath, incomplete = true)
        if (upload) {
            val remote = checkNotNull(original.remotePath)
            val backup = NativeSftpSync.joinRemote(remote.substringBeforeLast('/').ifEmpty { "/" }, backupName)
            NativeSftpSync.requireRemoteAbsent(session, plan.connection.id, backup, resources)
            NativeSftpRemoteReplacement.rename(session, plan.connection.id, remote, backup, resources)
            val renamed = original.copy(remotePath = backup)
            verify(renamed, backupName, originalLocation = false)
            NativeSftpSync.requireRemoteAbsent(session, plan.connection.id, remote, resources)
        } else {
            val renamed = NativeFolderReplacement(context, folders, root, parentId)
                .renameDirectory(parts.last(), original, backupName)
            verify(original.copy(id = renamed.id), backupName, originalLocation = false)
            check(folders.children(root, parentId, NativeFolders.MAX_ENTRIES).entries
                .none { it.name.equals(parts.last(), ignoreCase = true) }) { "Original directory reappeared" }
        }
    }
}
