package com.zmide.terma

import kotlinx.coroutines.ensureActive
import java.util.Locale
import kotlin.coroutines.coroutineContext

/** Scan the authenticated workspace completely before creating a destination. */
internal class NativeWorkspaceExportPlan(private val selected: List<NativeWorkspaceFiles.Entry>) {
    data class Item(val entry: NativeWorkspaceFiles.Entry, val relative: List<String>)
    private val planned = mutableListOf<Item>()
    val items: List<Item> get() = planned

    init {
        require(selected.size in 1..WorkspaceFileImports.MAX_FILES)
        require(selected.map { it.path }.distinct().size == selected.size)
        require(selected.map { it.name.lowercase(Locale.ROOT) }.distinct().size == selected.size)
        selected.forEach(::validate)
    }

    suspend fun prepare(session: RuntimeSession, workspace: String,
        track: (java.net.HttpURLConnection) -> Unit = {}) {
        check(planned.isEmpty())
        val seen = mutableSetOf<String>()
        val paths = mutableSetOf<List<String>>()
        var total = 0L
        suspend fun visit(entry: NativeWorkspaceFiles.Entry, parent: List<String>) {
            coroutineContext.ensureActive()
            validate(entry)
            require(entry.path.startsWith("$workspace/") && seen.add(entry.path))
            val relative = parent + entry.name
            require(relative.size <= NativeFolderCopySource.MAX_DEPTH)
            require(paths.add(relative.map { it.lowercase(Locale.ROOT) }))
            require(planned.size < WorkspaceFileImports.MAX_COPY_ENTRIES)
            if (!entry.directory) {
                total += entry.size
                require(total <= WorkspaceFileImports.MAX_TOTAL_BYTES)
            }
            planned.add(Item(entry, relative))
            if (entry.directory) {
                var page = 1
                var pages: Int? = null
                do {
                    coroutineContext.ensureActive()
                    val listing = NativeWorkspaceFiles.list(session, entry.path, page, track)
                    require(listing.page == page && listing.pages in page..10000)
                    check(pages == null || pages == listing.pages) { "Source changed during scan" }
                    pages = listing.pages
                    for (child in listing.entries) visit(child, relative)
                    page++
                } while (page <= checkNotNull(pages))
            }
        }
        for (entry in selected) visit(entry, emptyList())
    }

    private fun validate(entry: NativeWorkspaceFiles.Entry) {
        NativeWorkspaceFiles.requirePath(entry.path)
        WorkspaceFileImports.requireName(entry.name)
        require(entry.path.substringAfterLast('/') == entry.name)
        require(entry.size >= 0 && (entry.directory || entry.size <= WorkspaceFileImports.MAX_FILE_BYTES))
    }
}
