package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

@Composable
internal fun SharedFilesScreen(source: NativeSharedFiles?, session: RuntimeSession?,
    onClose: () -> Unit, onWorkspace: (String) -> Unit) {
    var entries by remember(source) { mutableStateOf<List<NativeFolders.Entry>>(emptyList()) }
    var failed by remember(source) { mutableStateOf(source == null) }
    var loading by remember(source) { mutableStateOf(source != null) }
    var started by rememberSaveable(source) { mutableStateOf(false) }
    val transfer by WorkspaceFileImports.state.collectAsStateWithLifecycle()
    val copying = transfer.active
    BackHandler(onBack = onClose)
    LaunchedEffect(source) {
        try { entries = source?.entries().orEmpty() }
        catch (error: Exception) {
            if (error is CancellationException) throw error
            failed = true
        } finally { loading = false }
    }
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(16.dp)) {
        Text(stringResource(R.string.share_receive_title), fontSize = 22.sp)
        Spacer(Modifier.height(12.dp))
        Text(stringResource(if (source?.isPlainText == true) R.string.share_receive_text_hint
            else R.string.folder_copy_hint), fontSize = 13.sp)
        if (loading) Text(stringResource(R.string.folder_loading), modifier = Modifier.padding(vertical = 12.dp))
        if (failed) Text(stringResource(R.string.share_receive_unavailable), modifier = Modifier.padding(vertical = 12.dp))
        LazyColumn(Modifier.weight(1f).padding(vertical = 12.dp)) {
            items(entries, key = { it.id }) { entry ->
                Text(entry.name, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 10.dp))
                Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
            }
        }
        if (started) {
            val label = when (transfer.phase) {
                WorkspaceFileImports.Phase.PREPARING -> R.string.folder_preparing
                WorkspaceFileImports.Phase.COMPLETE -> R.string.folder_copied
                WorkspaceFileImports.Phase.STOPPED -> R.string.folder_copy_stopped
                WorkspaceFileImports.Phase.FAILED -> R.string.folder_copy_failed
                else -> R.string.folder_copying
            }
            Text(stringResource(label, transfer.copied, transfer.total), fontSize = 13.sp)
            if (copying) Text(transfer.name, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 12.sp)
        }
        // Stack actions so long translations also fit a 320 dp phone.
        if (started && copying) TextButton(stringResource(R.string.folder_stop),
            onClick = { WorkspaceFileImports.cancel() }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
        else if (started && transfer.workspace.isNotEmpty()) TextButton(stringResource(R.string.folder_workspace),
            onClick = { onWorkspace(transfer.workspace) }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
        else TextButton(stringResource(R.string.folder_copy, entries.size),
            enabled = source != null && session != null && !loading && !failed && entries.isNotEmpty() && !copying,
            onClick = { if (source != null && session != null) started = WorkspaceFileImports.start(session, source) },
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
        TextButton(stringResource(R.string.share_receive_close), onClick = onClose,
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    }
}
