package com.zmide.terma

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.basic.TextButton

/** Explicitly propagates a baseline-confirmed deletion by retaining a visible backup. */
@Composable
internal fun SftpDeletionActions(
    plan: NativeSftpSync.Plan, baseline: NativeSftpBaseline.Comparison,
    enabled: Boolean, writable: Boolean, deviceSupported: Boolean,
    onDelete: (Boolean, Set<String>) -> Unit
) {
    var uploadDirection by remember(plan, baseline) { mutableStateOf<Boolean?>(null) }
    val device = remember(plan, baseline) {
        NativeSftpDeletions.selected(plan, baseline, upload = false, requestedPaths = null)
    }
    val remote = remember(plan, baseline) {
        NativeSftpDeletions.selected(plan, baseline, upload = true, requestedPaths = null)
    }
    if (device.isNotEmpty()) TextButton(
        stringResource(R.string.sftp_delete_device, device.size),
        enabled = enabled && writable && deviceSupported, onClick = { uploadDirection = false },
        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp
    )
    if (remote.isNotEmpty()) TextButton(
        stringResource(R.string.sftp_delete_remote, remote.size),
        enabled = enabled, onClick = { uploadDirection = true },
        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp
    )
    uploadDirection?.let { upload ->
        val selected = if (upload) remote else device
        SftpFileConfirmation(
            title = stringResource(R.string.sftp_delete_dialog_title),
            explanation = stringResource(if (upload) R.string.sftp_delete_remote_confirmation
                else R.string.sftp_delete_device_confirmation),
            paths = selected.map { it.relative },
            hint = stringResource(R.string.sftp_delete_hint),
            confirmLabel = stringResource(R.string.sftp_delete_confirm),
            countLabel = R.string.sftp_branches_selected,
            enabled = enabled && (upload || writable && deviceSupported),
            onDismiss = { uploadDirection = null },
            onConfirm = { paths ->
                uploadDirection = null
                onDelete(upload, paths)
            }
        )
    }
}
