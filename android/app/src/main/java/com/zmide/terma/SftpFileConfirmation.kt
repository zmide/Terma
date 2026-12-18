package com.zmide.terma

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.basic.Checkbox
import top.yukonga.miuix.kmp.theme.MiuixTheme

/** File previews scroll independently; dismissal never performs a write. */
@Composable
internal fun SftpFileConfirmation(
    title: String, explanation: String, paths: List<String>, confirmLabel: String,
    enabled: Boolean, onDismiss: () -> Unit, onConfirm: (Set<String>) -> Unit, hint: String? = null,
    countLabel: Int = R.string.sftp_files_selected
) {
    var selected by remember(paths) { mutableStateOf(paths.toSet()) }
    val shape = RoundedCornerShape(16.dp)
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        BoxWithConstraints(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
            Column(
                Modifier.widthIn(max = 520.dp).fillMaxWidth().heightIn(max = maxHeight)
                    .background(MiuixTheme.colorScheme.surface, shape)
                    .border(1.dp, MiuixTheme.colorScheme.outline, shape).padding(20.dp)
            ) {
                val previewLabel = stringResource(R.string.sftp_files_preview)
                LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false)
                    .semantics { contentDescription = previewLabel }) {
                    item {
                        Text(title, fontSize = 20.sp)
                        Text(explanation, modifier = Modifier.padding(top = 8.dp, bottom = 12.dp))
                        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            TextButton(stringResource(R.string.folder_select_all), enabled = enabled,
                                onClick = { selected = paths.toSet() },
                                modifier = Modifier.weight(1f).fillMaxHeight(), cornerRadius = 8.dp)
                            TextButton(stringResource(R.string.folder_clear), enabled = enabled,
                                onClick = { selected = emptySet() },
                                modifier = Modifier.weight(1f).fillMaxHeight(), cornerRadius = 8.dp)
                        }
                    }
                    items(paths, key = { it }) { path ->
                        fun toggle() { selected = if (path in selected) selected - path else selected + path }
                        val label = stringResource(R.string.folder_select_item, path)
                        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled) { toggle() }
                            .padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = path in selected, enabled = enabled, onCheckedChange = { toggle() },
                                modifier = Modifier.padding(end = 8.dp).semantics { contentDescription = label })
                            Text(path, fontSize = 12.sp, modifier = Modifier.weight(1f))
                        }
                    }
                    hint?.let { item { Text(it, fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp)) } }
                }
                Text(stringResource(countLabel, selected.size, paths.size),
                    fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
                TextButton(stringResource(R.string.share_receive_close), onClick = onDismiss,
                    modifier = Modifier.fillMaxWidth().padding(top = 12.dp), cornerRadius = 8.dp)
                TextButton(confirmLabel, enabled = enabled && selected.isNotEmpty(),
                    onClick = { onConfirm(selected.toSet()) },
                    modifier = Modifier.fillMaxWidth().padding(top = 4.dp), cornerRadius = 8.dp)
            }
        }
    }
}
