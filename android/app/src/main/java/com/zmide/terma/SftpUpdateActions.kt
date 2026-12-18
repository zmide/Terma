package com.zmide.terma

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.basic.TextButton

/** Content-verified updates retain the existing replacement service and backup policy. */
@Composable
internal fun SftpUpdateActions(
    plan: NativeSftpSync.Plan, enabled: Boolean, writable: Boolean, deviceSupported: Boolean,
    onUpdate: (Boolean, Set<String>) -> Unit
) {
    var uploadDirection by remember(plan) { mutableStateOf<Boolean?>(null) }
    val downloads = remember(plan) { NativeSftpUpdates.candidates(plan) }
    val uploads = remember(plan) { NativeSftpUpdates.candidates(plan, upload = true) }
    if (downloads.isNotEmpty() && deviceSupported) TextButton(
        stringResource(R.string.sftp_update_start, downloads.size),
        enabled = enabled && writable, onClick = { uploadDirection = false },
        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    if (uploads.isNotEmpty()) TextButton(
        stringResource(R.string.sftp_update_remote_start, uploads.size),
        enabled = enabled, onClick = { uploadDirection = true },
        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    uploadDirection?.let { upload ->
        SftpFileConfirmation(
            title = stringResource(if (upload) R.string.sftp_update_remote_start else R.string.sftp_update_start,
                if (upload) uploads.size else downloads.size),
            explanation = stringResource(if (upload) R.string.sftp_update_remote_confirmation
                else R.string.sftp_update_confirmation),
            paths = (if (upload) uploads else downloads).map { it.relative },
            confirmLabel = stringResource(R.string.sftp_update_confirm),
            enabled = enabled && (upload || writable && deviceSupported),
            onDismiss = { uploadDirection = null },
            onConfirm = { paths -> uploadDirection = null; onUpdate(upload, paths) }
        )
    }
}
