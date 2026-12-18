package com.zmide.terma

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext

/** A destination can write and clean up only documents it created in the selected tree. */
internal class NativeFolderDestination(
    context: Context, private val folders: NativeFolders, private val root: Uri, private val parent: String
) {
    private val application = context.applicationContext
    private val resolver = application.contentResolver
    private val owned = mutableSetOf<Uri>()

    suspend fun create(name: String): Uri = create(name, false)

    suspend fun createDirectory(name: String): Uri = create(name, true)

    suspend fun child(name: String): NativeFolderDestination {
        val created = createDirectory(name)
        try {
            coroutineContext.ensureActive()
            finish(created)
        } catch (error: Throwable) {
            try { discard(created) } catch (cleanup: Exception) { error.addSuppressed(cleanup) }
            throw error
        }
        return NativeFolderDestination(application, folders, root, DocumentsContract.getDocumentId(created))
    }

    /** Navigate an already compared parent without acquiring ownership of it. */
    suspend fun existingChild(name: String, expectedId: String): NativeFolderDestination {
        WorkspaceFileImports.requireName(name)
        folders.requireWrite(root)
        val listing = folders.children(root, parent, NativeFolders.MAX_ENTRIES)
        check(!listing.more) { "Choose a smaller destination" }
        val child = listing.entries.singleOrNull { it.name == name && it.nameExact && it.id == expectedId && it.directory }
            ?: error("Parent directory changed")
        coroutineContext.ensureActive()
        folders.destination(root, child.id)
        return NativeFolderDestination(application, folders, root, child.id)
    }

    private suspend fun create(name: String, directoryEntry: Boolean): Uri {
        WorkspaceFileImports.requireName(name)
        val directory = folders.destination(root, parent)
        val before = folders.children(root, parent, NativeFolders.MAX_ENTRIES)
        require(!before.more) { "Choose a smaller destination" }
        check(before.entries.none { it.name.equals(name, ignoreCase = true) }) { "Destination already exists" }
        coroutineContext.ensureActive()
        folders.requireWrite(root)
        val mime = if (directoryEntry) DocumentsContract.Document.MIME_TYPE_DIR else "application/octet-stream"
        val created = DocumentsContract.createDocument(resolver, directory, mime, name)
            ?: throw java.io.IOException("Could not create document")
        // Never open or delete a provider response that identifies a pre-existing item.
        require(created.scheme == "content" && created.authority == root.authority &&
            created.query == null && created.fragment == null && DocumentsContract.isTreeUri(created) &&
            DocumentsContract.getTreeDocumentId(created) == DocumentsContract.getTreeDocumentId(root))
        val id = DocumentsContract.getDocumentId(created)
        check(id != parent && before.entries.none { it.id == id })
        owned.add(created)
        try {
            coroutineContext.ensureActive()
            folders.requireWrite(root)
            val after = folders.children(root, parent, NativeFolders.MAX_ENTRIES)
            check(!after.more && after.entries.any { it.id == id && it.directory == directoryEntry && it.name == name })
            return created
        } catch (error: Throwable) {
            try { discard(created) } catch (cleanup: Exception) { error.addSuppressed(cleanup) }
            throw error
        }
    }

    fun open(created: Uri): java.io.OutputStream {
        check(created in owned)
        folders.requireWrite(root)
        return resolver.openOutputStream(created, "wt") ?: throw java.io.IOException("Document is not writable")
    }

    fun requireWrite() = folders.requireWrite(root)

    fun finish(created: Uri) {
        check(created in owned)
        folders.requireWrite(root)
        owned.remove(created)
    }

    fun discard(created: Uri) {
        check(created in owned)
        folders.requireWrite(root)
        check(DocumentsContract.deleteDocument(resolver, created)) { "Incomplete document could not be removed" }
        owned.remove(created)
    }

    val hasIncomplete get() = owned.isNotEmpty()
}
