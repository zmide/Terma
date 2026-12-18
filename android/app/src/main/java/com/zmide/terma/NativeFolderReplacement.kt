package com.zmide.terma

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext

/** Manual, tree-scoped replacement. The original is renamed to a visible backup, never deleted. */
internal class NativeFolderReplacement(
    context: Context, private val folders: NativeFolders, private val root: Uri, private val parent: String
) {
    private val resolver = context.applicationContext.contentResolver

    /** Rename an unchanged original to a visible backup without deleting anything. */
    suspend fun preserve(name: String, original: NativeSftpSync.Node, originalHash: String,
        resources: NativeTransferResources, beforeWrite: suspend () -> Unit,
        onBackup: (String) -> Unit) {
        WorkspaceFileImports.requireName(name)
        val initial = listing()
        requireOriginal(initial, name, original)
        verify(name, original, originalHash, resources)
        beforeWrite()
        coroutineContext.ensureActive()
        requireOriginal(listing(), name, original)
        val backupName = "Terma-original-" + java.util.UUID.randomUUID()
        onBackup(backupName)
        val backup = rename(checkNotNull(original.id), name, backupName)
        verify(backupName, node(backup), originalHash, resources)
        check(listing().none { it.name.equals(name, ignoreCase = true) }) { "Original file is still present" }
    }

    suspend fun commit(name: String, original: NativeSftpSync.Node, originalHash: String,
        staged: Uri, stagedSize: Long, stagedHash: String, resources: NativeTransferResources,
        beforeWrite: suspend () -> Unit, onBackup: (String) -> Unit) {
        WorkspaceFileImports.requireName(name)
        val stagedId = DocumentsContract.getDocumentId(staged)
        check(stagedId != original.id && stagedSize in 0..NativeSftpContent.MAX_FILE_BYTES)
        require(staged.scheme == "content" && staged.authority == root.authority &&
            staged.query == null && staged.fragment == null && DocumentsContract.isTreeUri(staged) &&
            DocumentsContract.getTreeDocumentId(staged) == DocumentsContract.getTreeDocumentId(root))
        val initial = listing()
        val pending = initial.single { it.id == stagedId }
        check(pending.name.startsWith(".terma-update-") && pending.name.endsWith(".tmp"))
        requireOriginal(initial, name, original)
        verify(pending.name, node(pending), stagedHash, resources)
        // A concurrent edit remains in the backup. Do not install the new version if it changed.
        preserve(name, original, originalHash, resources, beforeWrite, onBackup)
        beforeWrite()
        coroutineContext.ensureActive()
        val updated = rename(stagedId, pending.name, name)
        check(updated.size == stagedSize)
        verify(name, node(updated), stagedHash, resources)
        // Keep the backup even on success; never treat a user's original as disposable staging.
    }

    private suspend fun listing(): List<NativeFolders.Entry> {
        folders.destination(root, parent)
        val result = folders.children(root, parent, NativeFolders.MAX_ENTRIES)
        check(!result.more) { "Choose a smaller destination" }
        return result.entries
    }

    private fun requireOriginal(entries: List<NativeFolders.Entry>, name: String, expected: NativeSftpSync.Node) {
        val current = entries.singleOrNull { it.name.equals(name, ignoreCase = true) }
        check(current != null && current.name == name && current.nameExact &&
            node(current) == expected) { "Original file changed" }
    }

    internal suspend fun renameDirectory(name: String, original: NativeSftpSync.Node, to: String): NativeFolders.Entry {
        require(original.directory)
        requireOriginal(listing(), name, original)
        return rename(checkNotNull(original.id), name, to, directory = true)
    }

    private suspend fun rename(id: String, from: String, to: String, directory: Boolean = false): NativeFolders.Entry {
        WorkspaceFileImports.requireName(to)
        val before = listing()
        check(before.single { it.id == id }.let { it.name == from && it.nameExact && it.directory == directory })
        check(before.none { it.name.equals(to, ignoreCase = true) }) { "Destination appeared during update" }
        val source = if (directory) folders.renamableDirectory(root, id) else folders.renamableFile(root, id)
        val renamed = DocumentsContract.renameDocument(resolver, source, to)
            ?: error("Rename was not confirmed; keep the original and staged files")
        require(renamed.scheme == "content" && renamed.authority == root.authority &&
            renamed.query == null && renamed.fragment == null && DocumentsContract.isTreeUri(renamed) &&
            DocumentsContract.getTreeDocumentId(renamed) == DocumentsContract.getTreeDocumentId(root))
        val resultId = DocumentsContract.getDocumentId(renamed)
        check(before.none { it.id == resultId && it.id != id }) { "Provider returned another file" }
        return listing().single { it.id == resultId }.also {
            check(it.nameExact && it.name == to && it.directory == directory) { "Rename result differs; inspect preserved files" }
        }
    }

    private suspend fun verify(name: String, expected: NativeSftpSync.Node, hash: String,
        resources: NativeTransferResources) {
        val entry = listing().single { it.id == expected.id }
        requireOriginal(listOf(entry), name, expected)
        val actual = NativeDocumentQuery.useInput(resources, { signal ->
            folders.openFile(root, checkNotNull(expected.id), signal)
        }) { _, input ->
            NativeSftpContent.digest(input, checkNotNull(expected.size)) { folders.requireWrite(root) }
        }
        check(with(NativeSftpContent) { actual.toHex() } == hash) { "File contents changed" }
        requireOriginal(listing(), name, expected)
    }

    private fun node(entry: NativeFolders.Entry) = NativeSftpSync.Node(entry.id, null, entry.directory,
        if (entry.directory) null else entry.size,
        if (entry.directory) null else entry.modifiedAtMillis?.takeIf { it > 0 }?.div(1000))

    companion object {
        private val backup = Regex("Terma-original-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")
        fun isBackup(name: String) = backup.matches(name)
        fun supported(root: Uri) = root.authority == "com.android.externalstorage.documents"
    }
}
