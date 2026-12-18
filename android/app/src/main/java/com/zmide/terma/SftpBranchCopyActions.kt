package com.zmide.terma

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.basic.TextButton

/** Both new and conflict copies select complete source branches and preserve existing items. */
@Composable
internal fun SftpBranchCopyActions(plan: NativeSftpSync.Plan, enabled: Boolean, writable: Boolean,
    selection: NativeSftpCopies.Selection,
    onCopy: (Boolean, Set<String>) -> Unit) {
    require(selection == NativeSftpCopies.Selection.NEW_BRANCHES ||
        selection == NativeSftpCopies.Selection.CONFLICT_COPIES)
    val conflicts = selection == NativeSftpCopies.Selection.CONFLICT_COPIES
    var direction by remember(plan, selection) { mutableStateOf<Boolean?>(null) }
    val downloads = remember(plan, selection) {
        if (conflicts) NativeSftpCopies.conflictCandidates(plan, false) else NativeSftpCopies.candidates(plan)
    }
    val uploads = remember(plan, selection) {
        if (conflicts) NativeSftpCopies.conflictCandidates(plan, true) else NativeSftpCopies.uploadCandidates(plan)
    }
    val maximum = NativeSftpSync.MAX_ENTRIES - if (conflicts) 1 else 0
    if (downloads.size in 1..maximum)
        TextButton(stringResource(if (conflicts) R.string.sftp_conflict_download else R.string.sftp_copy_start, downloads.size),
            enabled = enabled && writable, onClick = { direction = false },
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    if (uploads.size in 1..maximum)
        TextButton(stringResource(if (conflicts) R.string.sftp_conflict_upload else R.string.sftp_upload_start, uploads.size),
            enabled = enabled, onClick = { direction = true },
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
    val upload = direction
    if (upload != null) SftpFileConfirmation(
        title = stringResource(if (conflicts) R.string.sftp_conflict_title else R.string.sftp_new_copy_title),
        explanation = stringResource(if (conflicts) {
            if (upload) R.string.sftp_conflict_upload_confirmation else R.string.sftp_conflict_download_confirmation
        } else if (upload) R.string.sftp_new_upload_confirmation else R.string.sftp_new_download_confirmation),
        paths = NativeSftpCopies.branchRoots(if (upload) uploads else downloads).sorted(),
        confirmLabel = stringResource(if (conflicts) R.string.sftp_conflict_confirm else R.string.sftp_new_copy_confirm),
        countLabel = R.string.sftp_branches_selected,
        enabled = enabled && (upload || writable),
        onDismiss = { direction = null },
        onConfirm = { paths ->
            direction = null
            onCopy(upload, paths)
        }
    )
}
