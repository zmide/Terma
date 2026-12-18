package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.yukonga.miuix.kmp.basic.Checkbox
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme
import java.text.DateFormat
import java.util.Date

/** Manages private checkpoints, including records whose original folder/account is no longer selected. */
@Composable
internal fun SftpBaselineScreen(onClose: () -> Unit) {
    val context = LocalContext.current
    val store = remember(context) { NativeSftpBaseline(context) }
    val scope = rememberCoroutineScope()
    var records by remember { mutableStateOf<List<NativeSftpBaseline.Summary>>(emptyList()) }
    var selected by remember { mutableStateOf<Set<String>>(emptySet()) }
    var confirmation by remember { mutableStateOf<List<NativeSftpBaseline.Summary>?>(null) }
    var busy by remember { mutableStateOf(true) }
    var failed by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    fun back() { if (confirmation != null) confirmation = null else onClose() }
    BackHandler(onBack = ::back)
    LaunchedEffect(revision) {
        busy = true
        failed = false
        selected = emptySet()
        try { records = withContext(Dispatchers.IO) { store.summaries() } }
        catch (error: Exception) {
            if (error is CancellationException) throw error
            records = emptyList()
            failed = true
        } finally { busy = false }
    }
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_up), onClick = ::back, cornerRadius = 8.dp)
            Text(stringResource(R.string.sftp_baselines_title), fontSize = 18.sp, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(horizontal = 8.dp))
            if (confirmation == null) TextButton(stringResource(R.string.folder_refresh),
                onClick = { revision++ }, enabled = !busy, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        LazyColumn(Modifier.weight(1f)) {
            item {
                Text(stringResource(R.string.sftp_baselines_hint), fontSize = 13.sp,
                    modifier = Modifier.padding(vertical = 12.dp))
                if (busy) Text(stringResource(R.string.folder_loading))
                if (failed) Text(stringResource(R.string.sftp_baselines_failed), modifier = Modifier.padding(vertical = 8.dp))
            }
            val pending = confirmation
            if (pending != null) {
                item {
                    Text(pluralStringResource(R.plurals.sftp_baselines_confirm, pending.size, pending.size),
                        modifier = Modifier.padding(vertical = 12.dp))
                    TextButton(stringResource(R.string.sftp_baselines_delete), enabled = !busy, cornerRadius = 8.dp,
                        modifier = Modifier.fillMaxWidth(), onClick = {
                            busy = true
                            failed = false
                            scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { store.clearSelected(pending) }
                                    confirmation = null
                                    revision++
                                } catch (error: Exception) {
                                    if (error is CancellationException) throw error
                                    confirmation = null
                                    selected = emptySet()
                                    failed = true
                                    records = emptyList()
                                } finally { busy = false }
                            }
                        })
                    TextButton(stringResource(R.string.share_receive_close), enabled = !busy, cornerRadius = 8.dp,
                        modifier = Modifier.fillMaxWidth(), onClick = { confirmation = null })
                }
            } else {
                item {
                    Text(pluralStringResource(R.plurals.sftp_baselines_count, records.size,
                        records.size, NativeSftpBaseline.MAX_RECORDS),
                        modifier = Modifier.padding(vertical = 8.dp))
                    if (records.isEmpty() && !busy && !failed) Text(stringResource(R.string.sftp_baselines_empty))
                    if (records.isNotEmpty()) {
                        TextButton(stringResource(if (selected.size == records.size) R.string.sftp_baselines_unselect
                            else R.string.sftp_baselines_select), enabled = !busy, cornerRadius = 8.dp,
                            modifier = Modifier.fillMaxWidth(), onClick = {
                                selected = if (selected.size == records.size) emptySet() else records.map { it.key }.toSet()
                            })
                        TextButton(stringResource(R.string.sftp_baselines_remove, selected.size),
                            enabled = !busy && selected.isNotEmpty(), cornerRadius = 8.dp,
                            modifier = Modifier.fillMaxWidth(), onClick = {
                                confirmation = records.filter { it.key in selected }
                            })
                    }
                }
                items(records, key = { it.key }) { record ->
                    val label = stringResource(R.string.sftp_baselines_record, record.key.take(12))
                    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = record.key in selected, enabled = !busy,
                            modifier = Modifier.semantics { contentDescription = label }, onCheckedChange = { checked ->
                            selected = if (checked) selected + record.key else selected - record.key
                        })
                        Column(Modifier.weight(1f).padding(start = 12.dp)) {
                            Text(label, fontSize = 14.sp)
                            Text(if (record.status == NativeSftpBaseline.Status.CORRUPTED)
                                stringResource(R.string.sftp_baselines_damaged)
                            else pluralStringResource(R.plurals.sftp_baselines_details, checkNotNull(record.entries),
                                DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(checkNotNull(record.savedAt))),
                                checkNotNull(record.entries)), fontSize = 12.sp)
                        }
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
                }
            }
        }
    }
}
