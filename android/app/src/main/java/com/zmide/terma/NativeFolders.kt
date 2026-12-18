package com.zmide.terma

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.provider.DocumentsContract
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

/** Only persisted, user-selected SAF trees are addressable; never accepts filesystem paths. */
class NativeFolders(context: Context) {
    private val resolver = context.applicationContext.contentResolver
    private val listedDocuments = java.util.concurrent.ConcurrentHashMap<Uri, MutableSet<String>>()
    data class Entry(val id: String, val name: String, val directory: Boolean, val size: Long?,
        val modifiedAtMillis: Long? = null, val nameExact: Boolean = true, val flags: Int = 0)
    data class Root(val uri: Uri, val name: String, val available: Boolean, val writable: Boolean = false)
    data class Listing(val entries: List<Entry>, val more: Boolean)

    private fun grants() = resolver.persistedUriPermissions.filter {
        it.isReadPermission && it.uri.scheme == "content" && DocumentsContract.isTreeUri(it.uri)
    }

    fun remember(uri: Uri, flags: Int, writable: Boolean = false) {
        require(uri.scheme == "content" && DocumentsContract.isTreeUri(uri))
        require(uri.query == null && uri.fragment == null)
        require(DocumentsContract.getTreeDocumentId(uri).length in 1..MAX_ID_LENGTH)
        require(flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        check(grants().any { it.uri == uri } || grants().size < MAX_ROOTS)
        require(!writable || flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0)
        // Browsing retains only read access; export requires a separate user choice.
        resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or
            (if (writable) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0))
    }

    fun forget(root: Uri) {
        val grant = grants().find { it.uri == root } ?: return
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or
            (if (grant.isWritePermission) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0)
        resolver.releasePersistableUriPermission(root, flags)
        listedDocuments.remove(root)
    }

    suspend fun roots(): List<Root> = withContext(Dispatchers.IO) {
        grants().map { grant ->
            coroutineContext.ensureActive()
            try {
                val info = NativeDocumentQuery.read { signal ->
                    metadata(checkedDocument(grant.uri, DocumentsContract.getTreeDocumentId(grant.uri)), signal)
                }
                Root(grant.uri, info.name, info.directory, grant.isWritePermission)
            } catch (error: Exception) {
                if (error is kotlinx.coroutines.CancellationException) throw error
                Root(grant.uri, grant.uri.authority.orEmpty(), false)
            }
        }.sortedBy { it.name.lowercase() }
    }

    suspend fun children(root: Uri, directory: String, limit: Int = PAGE_SIZE): Listing = NativeDocumentQuery.read { signal ->
        require(limit in PAGE_SIZE..MAX_ENTRIES)
        signal.throwIfCanceled()
        val document = checkedDocument(root, directory)
        require(metadata(document, signal).directory)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(root, directory)
        val entries = mutableListOf<Entry>()
        val seen = mutableSetOf<String>()
        var more = false
        var scanned = 0
        resolver.query(children, COLUMNS, null, null, null, signal)?.use { cursor ->
            while (cursor.moveToNext()) {
                signal.throwIfCanceled()
                if (entries.size >= limit || scanned++ >= MAX_ENTRIES) { more = true; break }
                val id = cursor.getString(0) ?: continue
                if (id.isEmpty() || id.length > MAX_ID_LENGTH || id == directory || !seen.add(id)) continue
                val known = listedDocuments.computeIfAbsent(root) { java.util.concurrent.ConcurrentHashMap.newKeySet() }
                if (known.size < MAX_ENTRIES) known.add(id)
                entries.add(Entry(id, displayName(cursor.getString(1)),
                    cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR,
                    if (cursor.isNull(3)) null else cursor.getLong(3).coerceAtLeast(0),
                    if (cursor.isNull(4)) null else cursor.getLong(4).coerceAtLeast(0),
                    cursor.getString(1) == displayName(cursor.getString(1)), cursor.getInt(5)))
            }
        } ?: throw java.io.FileNotFoundException()
        Listing(entries.sortedWith(compareByDescending<Entry> { it.directory }.thenBy { it.name.lowercase() }), more)
    }

    internal fun requireRead(root: Uri) {
        if (grants().none { it.uri == root }) throw SecurityException("Directory permission unavailable")
    }

    internal fun requireWrite(root: Uri) {
        if (grants().none { it.uri == root && it.isWritePermission })
            throw SecurityException("Writable directory permission unavailable")
    }

    internal fun destination(root: Uri, id: String): Uri {
        requireWrite(root)
        return checkedDocument(root, id).also { require(metadata(it).directory) }
    }

    internal fun entry(root: Uri, id: String) = metadata(checkedDocument(root, id))

    internal fun renamableFile(root: Uri, id: String): Uri = renamable(root, id, false)

    internal fun renamableDirectory(root: Uri, id: String): Uri = renamable(root, id, true)

    private fun renamable(root: Uri, id: String, directory: Boolean): Uri {
        requireWrite(root)
        // Other providers need their own replacement/collision validation before enabling updates.
        require(root.authority == "com.android.externalstorage.documents") { "Provider updates not supported" }
        return checkedDocument(root, id).also { uri ->
            val entry = metadata(uri)
            check(entry.directory == directory && entry.nameExact &&
                entry.flags and DocumentsContract.Document.FLAG_SUPPORTS_RENAME != 0) { "Document cannot be renamed" }
        }
    }

    internal fun openFile(root: Uri, id: String, signal: CancellationSignal = CancellationSignal()): Pair<Entry, java.io.InputStream> {
        signal.throwIfCanceled()
        val document = checkedDocument(root, id)
        val entry = metadata(document, signal)
        require(!entry.directory) { "Select a file" }
        return entry to NativeDocumentQuery.openInput(resolver, document, signal)
    }

    private fun checkedDocument(root: Uri, id: String): Uri {
        require(root.scheme == "content" && root.query == null && root.fragment == null)
        require(id.isNotEmpty() && id.length <= MAX_ID_LENGTH)
        requireRead(root)
        val rootDocument = DocumentsContract.buildDocumentUriUsingTree(root, DocumentsContract.getTreeDocumentId(root))
        val document = DocumentsContract.buildDocumentUriUsingTree(root, id)
        if (id != DocumentsContract.getTreeDocumentId(root)) {
            // Android 8/9 do not expose isChildDocument. Only navigate IDs returned
            // by this service's prior tree-scoped query; the provider enforces the tree grant too.
            if (listedDocuments[root]?.contains(id) != true ||
                (Build.VERSION.SDK_INT >= 29 && !DocumentsContract.isChildDocument(resolver, rootDocument, document))) {
                throw SecurityException("Document outside selected directory")
            }
        }
        return document
    }

    private fun metadata(uri: Uri, signal: CancellationSignal? = null): Entry {
        signal?.throwIfCanceled()
        resolver.query(uri, COLUMNS, null, null, null, signal)?.use { cursor ->
            signal?.throwIfCanceled()
            if (cursor.moveToFirst()) return Entry(cursor.getString(0), displayName(cursor.getString(1)),
                cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR,
                if (cursor.isNull(3)) null else cursor.getLong(3).coerceAtLeast(0),
                if (cursor.isNull(4)) null else cursor.getLong(4).coerceAtLeast(0),
                cursor.getString(1) == displayName(cursor.getString(1)), cursor.getInt(5))
        }
        throw java.io.FileNotFoundException()
    }

    private fun displayName(value: String?) = value.orEmpty().take(512)
        .replace(Regex("[\\p{Cntrl}]"), " ").ifBlank { "?" }

    companion object {
        const val MAX_ROOTS = 16
        const val PAGE_SIZE = 200
        const val MAX_ENTRIES = 10000
        private const val MAX_ID_LENGTH = 8192
        private val COLUMNS = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            DocumentsContract.Document.COLUMN_FLAGS)
    }
}
