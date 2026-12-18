package com.zmide.terma

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.basic.TextButton

/** A manual decision for missing files and complete folders, separate from scheduled copying. */
@Composable
internal fun SftpRestoreActions(plan: NativeSftpSync.Plan, enabled: Boolean, writable: Boolean,
    baseline: NativeSftpBaseline.Record? = null,
    onRestore: (Boolean, Set<String>) -> Unit) {
    var uploadDirection by remember(plan) { mutableStateOf<Boolean?>(null) }
    val dialogVisible = remember(plan) { mutableStateOf(false) }
    val downloads = remember(plan, baseline) { NativeSftpCopies.restoreCandidates(plan, false, baseline) }
    val uploads = remember(plan, baseline) { NativeSftpCopies.restoreCandidates(plan, true, baseline) }
    if (downloads.isNotEmpty()) TextButton(stringResource(R.string.sftp_restore_device, NativeSftpCopies.branchRoots(downloads).size),
        enabled = enabled && writable, onClick = {
            uploadDirection = false
            dialogVisible.value = true
        }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    if (uploads.isNotEmpty()) TextButton(stringResource(R.string.sftp_restore_remote, NativeSftpCopies.branchRoots(uploads).size),
        enabled = enabled, onClick = {
            uploadDirection = true
            dialogVisible.value = true
        }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)

    val upload = uploadDirection
    if (dialogVisible.value && upload != null) {
        val selected = if (upload) uploads else downloads
        val dismiss = {
            dialogVisible.value = false
            uploadDirection = null
        }
        SftpFileConfirmation(
            title = stringResource(R.string.sftp_restore_dialog_title),
            explanation = stringResource(if (upload) R.string.sftp_restore_remote_confirmation
                else R.string.sftp_restore_device_confirmation),
            paths = NativeSftpCopies.branchRoots(selected).sorted(),
            countLabel = R.string.sftp_branches_selected,
            hint = stringResource(R.string.sftp_restore_hint),
            confirmLabel = stringResource(R.string.sftp_restore_confirm),
            enabled = enabled && (upload || writable),
            onDismiss = dismiss,
            onConfirm = { paths ->
                dismiss()
                onRestore(upload, paths)
            }
        )
    }
}
