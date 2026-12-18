package com.zmide.terma

import android.net.Uri
import android.text.format.Formatter
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

internal fun visibleSftpCopyProgress(state: NativeSftpCopies.State, root: Uri, directory: String,
    connectionId: Int?, remoteRoot: String?, operationId: String?, comparing: Boolean): Boolean =
    state.root == root && state.directory == directory && connectionId != null &&
        state.connectionId == connectionId && (remoteRoot == null || state.remoteRoot == remoteRoot) &&
        (state.active || state.incomplete || state.stagingRetained ||
            (!comparing && operationId != null && state.operationId == operationId))

@Composable
internal fun SftpCopyProgress(state: NativeSftpCopies.State) {
    if (state.phase == NativeSftpCopies.Phase.IDLE) return
    val label = when (state.phase) {
        NativeSftpCopies.Phase.CHECKING -> R.string.sftp_copy_checking
        NativeSftpCopies.Phase.DOWNLOADING -> R.string.sftp_copy_downloading
        NativeSftpCopies.Phase.COPYING -> R.string.sftp_copy_writing
        NativeSftpCopies.Phase.UPLOADING -> R.string.sftp_upload_writing
        NativeSftpCopies.Phase.COMPLETE -> when {
            state.deleting -> R.string.sftp_delete_complete
            state.upload -> R.string.sftp_upload_complete
            else -> R.string.sftp_copy_complete
        }
        NativeSftpCopies.Phase.STOPPED -> if (state.deleting) R.string.sftp_delete_stopped else R.string.sftp_copy_stopped
        else -> if (state.deleting) R.string.sftp_delete_failed else R.string.sftp_copy_failed
    }
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(label, state.copied, state.total), fontSize = 13.sp)
                if (state.active) Text(state.name + " · " + Formatter.formatShortFileSize(
                    LocalContext.current, if (state.phase == NativeSftpCopies.Phase.DOWNLOADING) state.stagedBytes else state.bytes),
                    fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (state.active) TextButton(stringResource(R.string.folder_stop),
                onClick = { NativeSftpCopies.cancel() }, cornerRadius = 8.dp)
        }
        if (state.incomplete && !state.active) Text(stringResource(when {
            state.deleting -> R.string.sftp_delete_incomplete
            state.updating -> R.string.sftp_update_incomplete
            state.upload -> R.string.sftp_upload_incomplete
            else -> R.string.folder_export_incomplete
        }), fontSize = 12.sp)
        if (state.stagingRetained) Text(stringResource(R.string.sftp_copy_staging_retained), fontSize = 12.sp)
        if (state.conflictDirectory.isNotEmpty()) Text(stringResource(R.string.sftp_conflict_directory,
            state.conflictDirectory), fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (state.backupPath.isNotEmpty()) Text(stringResource(if (state.deleting)
            R.string.sftp_delete_backup else R.string.sftp_update_backup,
            state.backupPath), fontSize = 12.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
    }
    Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
}
