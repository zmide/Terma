package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext

/** Builds a bounded, tree-scoped plan before any destination is created. */
internal class NativeFolderCopySource(
    private val folders: NativeFolders,
    override val root: Uri,
    private val selected: List<String>
) : WorkspaceFileImports.Source {
    private data class Item(val entry: NativeFolders.Entry, val path: List<String>)
    private val items = mutableListOf<Item>()
    override val count get() = if (items.isEmpty()) selected.size else items.size

    override suspend fun prepare() {
        check(items.isEmpty())
        val seen = mutableSetOf<String>()
        val paths = mutableSetOf<List<String>>()
        suspend fun visit(entry: NativeFolders.Entry, parent: List<String>) {
            coroutineContext.ensureActive()
            folders.requireRead(root)
            WorkspaceFileImports.requireName(entry.name)
            val path = parent + entry.name
            require(path.size <= MAX_DEPTH && seen.add(entry.id) && paths.add(path))
            require(items.size < WorkspaceFileImports.MAX_COPY_ENTRIES)
            items.add(Item(entry, path))
            if (entry.directory) {
                val listing = folders.children(root, entry.id, WorkspaceFileImports.MAX_COPY_ENTRIES)
                require(!listing.more)
                for (child in listing.entries) visit(child, path)
            }
        }
        for (id in selected) visit(folders.entry(root, id), emptyList())
    }

    override fun directory(index: Int) = items[index].takeIf { it.entry.directory }?.path
    override fun parent(index: Int) = items[index].path.dropLast(1)
    override fun requireRead(index: Int) = folders.requireRead(root)
    override fun open(index: Int, signal: android.os.CancellationSignal): Pair<NativeFolders.Entry, java.io.InputStream> {
        val planned = items[index].entry
        val opened = folders.openFile(root, planned.id, signal)
        try {
            check(opened.first.name == planned.name && opened.first.size == planned.size)
            return opened
        } catch (error: Throwable) { opened.second.close(); throw error }
    }

    companion object { const val MAX_DEPTH = 32 }
}
