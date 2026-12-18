package com.zmide.terma

import android.app.Activity
import android.content.Intent
import android.provider.DocumentsContract
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.basic.Checkbox
import top.yukonga.miuix.kmp.theme.MiuixTheme

@Composable
fun FolderBrowser(session: RuntimeSession?, onClose: () -> Unit, onWorkspace: (String) -> Unit) {
    val context = LocalContext.current
    val folders = remember { NativeFolders(context) }
    val scope = rememberCoroutineScope()
    var revision by remember { mutableIntStateOf(0) }
    var roots by remember { mutableStateOf<List<NativeFolders.Root>>(emptyList()) }
    var root by remember { mutableStateOf<NativeFolders.Root?>(null) }
    var trail by remember { mutableStateOf<List<NativeFolders.Entry>>(emptyList()) }
    var listing by remember { mutableStateOf(NativeFolders.Listing(emptyList(), false)) }
    var limit by remember { mutableIntStateOf(NativeFolders.PAGE_SIZE) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var actionFailed by remember { mutableStateOf(false) }
    var selected by remember { mutableStateOf<Set<String>>(emptySet()) }
    var writableRequested by rememberSaveable { mutableStateOf(false) }
    var exporting by remember { mutableStateOf(false) }
    var syncing by remember { mutableStateOf(false) }
    val transfer by WorkspaceFileImports.state.collectAsStateWithLifecycle()
    val export by WorkspaceFileExports.state.collectAsStateWithLifecycle()
    val sftpCopy by NativeSftpCopies.state.collectAsStateWithLifecycle()
    val copying = transfer.active
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            val uri = data?.data
            if (uri != null) {
                try { folders.remember(uri, data.flags, writableRequested); actionFailed = false; revision++ }
                catch (_: SecurityException) { actionFailed = true }
                catch (_: IllegalArgumentException) { actionFailed = true }
                catch (_: IllegalStateException) { actionFailed = true }
            }
        }
    }
    fun choose(writable: Boolean) {
        actionFailed = false
        writableRequested = writable
        pick.launch(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                (if (writable) Intent.FLAG_GRANT_WRITE_URI_PERMISSION else 0)))
    }
    fun up() {
        if (trail.size > 1) trail = trail.dropLast(1)
        else { root = null; trail = emptyList() }
        limit = NativeFolders.PAGE_SIZE
    }
    BackHandler { if (root != null) up() else onClose() }
    LaunchedEffect(root, trail) { selected = emptySet() }
    LaunchedEffect(root, trail, limit, revision) {
        busy = true
        failed = false
        listing = NativeFolders.Listing(emptyList(), false)
        try {
            val current = root
            if (current == null) roots = folders.roots()
            else listing = folders.children(current.uri, trail.last().id, limit)
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            failed = true
        } finally { busy = false }
    }
    val destination = root
    if (syncing && destination != null && session != null) {
        SftpSyncScreen(session, folders, destination.uri, trail.last().id, trail.last().name,
            localTrail = trail.map { it.id },
            onClose = { syncing = false; revision++ })
        return
    }
    if (exporting && destination != null && session != null) {
        WorkspaceExportBrowser(session, folders, destination, trail.last(),
            onClose = { exporting = false; revision++ })
        return
    }
    val outline = MiuixTheme.colorScheme.outline
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(if (root == null) R.string.workspace else R.string.folder_up),
                onClick = { if (root == null) onClose() else up() }, cornerRadius = 8.dp)
            Text(if (root == null) stringResource(R.string.device_files) else trail.lastOrNull()?.name.orEmpty(),
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp), fontSize = 18.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            TextButton(stringResource(R.string.folder_refresh), onClick = { revision++ }, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
        if (root == null) {
            Text(stringResource(R.string.folder_scope_hint), fontSize = 13.sp, modifier = Modifier.padding(vertical = 12.dp))
            TextButton(stringResource(R.string.folder_add), onClick = { choose(false) }, cornerRadius = 8.dp)
            TextButton(stringResource(R.string.folder_add_writable), onClick = { choose(true) }, cornerRadius = 8.dp)
        }
        if (busy) Text(stringResource(R.string.folder_loading), modifier = Modifier.padding(vertical = 12.dp))
        if (failed || actionFailed)
            Text(stringResource(R.string.folder_unavailable), modifier = Modifier.padding(vertical = 12.dp))
        if (root != null) {
            if (root?.writable == true) {
                TextButton(stringResource(R.string.folder_export_open),
                    onClick = { exporting = true }, enabled = session != null && !copying && !sftpCopy.active,
                    modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
            }
            TextButton(stringResource(R.string.sftp_sync_open),
                onClick = { syncing = true }, enabled = session != null && !copying && !export.active,
                modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
            Text(stringResource(R.string.folder_tree_copy_hint), fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                TextButton(stringResource(R.string.folder_copy, selected.size), enabled = selected.isNotEmpty() && !copying && !export.active && !sftpCopy.active && session != null,
                    onClick = {
                        val current = root
                        if (current != null && session != null) {
                            if (WorkspaceFileImports.start(session, folders, current.uri, selected.toList()))
                                selected = emptySet()
                        }
                    }, cornerRadius = 8.dp)
                TextButton(stringResource(R.string.folder_select_all), enabled = !copying,
                    onClick = { selected = listing.entries.take(WorkspaceFileImports.MAX_FILES).map { it.id }.toSet() },
                    cornerRadius = 8.dp)
                TextButton(stringResource(R.string.folder_clear), enabled = selected.isNotEmpty(),
                    onClick = { selected = emptySet() }, cornerRadius = 8.dp)
            }
        }
        if (transfer.phase != WorkspaceFileImports.Phase.IDLE) {
            Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    val label = when (transfer.phase) {
                        WorkspaceFileImports.Phase.PREPARING -> R.string.folder_preparing
                        WorkspaceFileImports.Phase.COPYING -> R.string.folder_copying
                        WorkspaceFileImports.Phase.COMPLETE -> R.string.folder_copied
                        WorkspaceFileImports.Phase.STOPPED -> R.string.folder_copy_stopped
                        else -> R.string.folder_copy_failed
                    }
                    Text(stringResource(label, transfer.copied, transfer.total), fontSize = 13.sp)
                    if (copying) Text(transfer.name + " · " + android.text.format.Formatter.formatShortFileSize(context, transfer.bytes),
                        fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (copying) TextButton(stringResource(R.string.folder_stop),
                    onClick = { WorkspaceFileImports.cancel() }, cornerRadius = 8.dp)
                else TextButton(stringResource(R.string.folder_workspace),
                    onClick = { onWorkspace(transfer.workspace) }, cornerRadius = 8.dp)
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
        }
        SftpCopyProgress(sftpCopy)
        LazyColumn(Modifier.weight(1f)) {
            if (root == null) {
                items(roots, key = { it.uri.toString() }) { item ->
                    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).clickable(enabled = item.available) {
                            root = item
                            trail = listOf(NativeFolders.Entry(DocumentsContract.getTreeDocumentId(item.uri), item.name, true, null))
                            limit = NativeFolders.PAGE_SIZE
                        }.padding(vertical = 12.dp)) {
                            Text(item.name, maxLines = 2)
                            Text(stringResource(if (item.writable) R.string.folder_writable else R.string.folder_read_only), fontSize = 12.sp)
                            if (!item.available) Text(stringResource(R.string.folder_unavailable), fontSize = 12.sp)
                        }
                        TextButton(stringResource(R.string.folder_revoke), onClick = {
                            scope.launch {
                                try {
                                    WorkspaceFileImports.cancel(item.uri)
                                    WorkspaceFileExports.cancel(item.uri)
                                    NativeSftpCopies.cancel(item.uri)
                                    folders.forget(item.uri)
                                    actionFailed = false
                                    revision++
                                }
                                catch (_: SecurityException) { actionFailed = true }
                                catch (_: IllegalArgumentException) { actionFailed = true }
                            }
                        }, cornerRadius = 8.dp)
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
                }
                if (!busy && roots.isEmpty()) item {
                    Text(stringResource(R.string.folder_empty_roots), modifier = Modifier.padding(vertical = 16.dp))
                }
            } else {
                items(listing.entries, key = { it.id }) { entry ->
                    val selectionLabel = stringResource(R.string.folder_select_item, entry.name)
                    fun select() {
                        selected = if (entry.id in selected) selected - entry.id
                        else if (selected.size < WorkspaceFileImports.MAX_FILES) selected + entry.id else selected
                    }
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
                        .clickable(enabled = entry.directory || !copying) {
                            if (entry.directory) { trail = trail + entry; limit = NativeFolders.PAGE_SIZE } else select()
                        }
                        .padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = entry.id in selected, onCheckedChange = { select() },
                            enabled = !copying && (entry.id in selected || selected.size < WorkspaceFileImports.MAX_FILES),
                            modifier = Modifier.padding(end = 8.dp).semantics { contentDescription = selectionLabel })
                        if (entry.directory) Text("▸", modifier = Modifier.width(20.dp))
                        Text(entry.name, modifier = Modifier.weight(1f), maxLines = 2)
                        if (!entry.directory && entry.size != null)
                            Text(android.text.format.Formatter.formatShortFileSize(context, entry.size), fontSize = 12.sp)
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
                }
                if (!busy && !failed && listing.entries.isEmpty()) item {
                    Text(stringResource(R.string.folder_empty), modifier = Modifier.padding(vertical = 16.dp))
                }
                if (listing.more) item {
                    if (limit < NativeFolders.MAX_ENTRIES) TextButton(stringResource(R.string.folder_more),
                        onClick = { limit = (limit + NativeFolders.PAGE_SIZE).coerceAtMost(NativeFolders.MAX_ENTRIES) }, cornerRadius = 8.dp)
                    else Text(stringResource(R.string.folder_limit), modifier = Modifier.padding(vertical = 12.dp))
                }
            }
        }
    }
}
