package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import top.yukonga.miuix.kmp.basic.Checkbox
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

@Composable
internal fun WorkspaceExportBrowser(session: RuntimeSession, folders: NativeFolders,
    destination: NativeFolders.Root, directory: NativeFolders.Entry, onClose: () -> Unit) {
    val context = androidx.compose.ui.platform.LocalContext.current
    var workspace by remember { mutableStateOf("") }
    var trail by remember { mutableStateOf<List<NativeWorkspaceFiles.Entry>>(emptyList()) }
    var listing by remember { mutableStateOf(NativeWorkspaceFiles.Listing(emptyList(), 1, 1)) }
    var page by remember { mutableIntStateOf(1) }
    var revision by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<Set<String>>(emptySet()) }
    var started by remember { mutableStateOf(false) }
    val transfer by WorkspaceFileExports.state.collectAsStateWithLifecycle()
    val importing by WorkspaceFileImports.state.collectAsStateWithLifecycle()
    fun up() { if (trail.isEmpty()) onClose() else { trail = trail.dropLast(1); page = 1 } }
    BackHandler { up() }
    LaunchedEffect(trail, page, revision) {
        busy = true; failed = false; selected = emptySet()
        try {
            listing = withContext(Dispatchers.IO) {
                val current = session.refresh()
                if (workspace.isEmpty()) workspace = NativeWorkspaceFiles.root(current)
                folders.destination(destination.uri, directory.id)
                NativeWorkspaceFiles.list(current, trail.lastOrNull()?.path ?: workspace, page)
            }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            failed = true
            listing = NativeWorkspaceFiles.Listing(emptyList(), page, page)
        } finally { busy = false }
    }
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_up), onClick = { up() }, cornerRadius = 8.dp)
            Text(trail.lastOrNull()?.name ?: stringResource(R.string.folder_workspace),
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp), fontSize = 18.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            TextButton(stringResource(R.string.folder_refresh), onClick = { revision++ }, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        Text(stringResource(R.string.folder_export_hint, directory.name), fontSize = 12.sp,
            modifier = Modifier.padding(vertical = 8.dp))
        if (failed) Text(stringResource(R.string.folder_export_failed), fontSize = 13.sp)
        if (busy) Text(stringResource(R.string.folder_loading))
        LazyColumn(Modifier.weight(1f)) {
            items(listing.entries, key = { it.path }) { entry ->
                fun select() {
                    selected = if (entry.path in selected) selected - entry.path
                        else if (selected.size < WorkspaceFileImports.MAX_FILES) selected + entry.path else selected
                }
                val label = stringResource(R.string.folder_select_item, entry.name)
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = !transfer.active) {
                    if (entry.directory) { trail = trail + entry; page = 1 } else select()
                }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(entry.path in selected, onCheckedChange = { select() },
                        enabled = !transfer.active &&
                            (entry.path in selected || selected.size < WorkspaceFileImports.MAX_FILES),
                        modifier = Modifier.padding(end = 8.dp).semantics { contentDescription = label })
                    if (entry.directory) Text("▸", modifier = Modifier.width(20.dp))
                    Text(entry.name, modifier = Modifier.weight(1f), maxLines = 2)
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
            }
            if (!busy && !failed && listing.entries.isEmpty()) item { Text(stringResource(R.string.folder_empty)) }
        }
        if (listing.pages > 1) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_previous), enabled = page > 1 && !busy && !transfer.active,
                onClick = { page-- }, cornerRadius = 8.dp)
            Text("$page / ${listing.pages}", modifier = Modifier.weight(1f), fontSize = 12.sp)
            TextButton(stringResource(R.string.folder_next), enabled = page < listing.pages && !busy && !transfer.active,
                onClick = { page++ }, cornerRadius = 8.dp)
        }
        if (started || transfer.active) {
            val label = when (transfer.phase) {
                WorkspaceFileExports.Phase.PREPARING -> R.string.folder_preparing
                WorkspaceFileExports.Phase.COPYING -> R.string.folder_exporting
                WorkspaceFileExports.Phase.COMPLETE -> R.string.folder_exported
                WorkspaceFileExports.Phase.STOPPED -> R.string.folder_export_stopped
                else -> R.string.folder_export_failed
            }
            Text(stringResource(label, transfer.copied, transfer.total), fontSize = 13.sp)
            if (transfer.active) Text(transfer.name, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (transfer.incomplete) Text(stringResource(R.string.folder_export_incomplete), fontSize = 12.sp)
        }
        if (transfer.active) TextButton(stringResource(R.string.folder_stop),
            onClick = { WorkspaceFileExports.cancel() }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
        else TextButton(stringResource(R.string.folder_export, selected.size),
            enabled = selected.isNotEmpty() && !busy && !failed && !importing.active,
            onClick = {
                try {
                    started = WorkspaceFileExports.start(context, session, folders, destination.uri,
                        directory.id, listing.entries.filter { it.path in selected })
                    if (started) selected = emptySet()
                } catch (_: IllegalArgumentException) { failed = true }
            }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
        TextButton(stringResource(R.string.folder_export_close), onClick = onClose,
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    }
}
