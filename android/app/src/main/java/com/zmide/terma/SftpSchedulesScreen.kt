package com.zmide.terma

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.basic.Checkbox
import top.yukonga.miuix.kmp.theme.MiuixTheme
import java.text.DateFormat
import java.util.Date

private fun NativeSftpSync.Mode.label() = when (this) {
    NativeSftpSync.Mode.UPLOAD -> R.string.sftp_sync_upload
    NativeSftpSync.Mode.DOWNLOAD -> R.string.sftp_sync_download
    NativeSftpSync.Mode.BIDIRECTIONAL -> R.string.sftp_sync_both
}

private data class ScheduleConfirmation(val task: NativeSftpSchedules.Task, val once: Boolean = false)

@Composable
private fun SchedulePolicy(checked: Boolean, enabled: Boolean, label: String, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)
        .toggleable(value = checked, enabled = enabled, role = Role.Checkbox, onValueChange = onChange),
        verticalAlignment = Alignment.CenterVertically) {
        Checkbox(checked = checked, enabled = enabled, onCheckedChange = onChange,
            modifier = Modifier.padding(end = 8.dp).clearAndSetSemantics { })
        Text(label, fontSize = 14.sp, modifier = Modifier.weight(1f))
    }
}

@Composable
private fun ScheduleDeletionSummary(deleteRemote: Boolean, deleteDevice: Boolean, deleteDirectories: Boolean = false) {
    if (deleteRemote) Text(stringResource(R.string.sftp_schedule_delete_remote), fontSize = 13.sp)
    if (deleteDevice) Text(stringResource(R.string.sftp_schedule_delete_device), fontSize = 13.sp)
    if (deleteRemote || deleteDevice) Text(stringResource(R.string.sftp_schedule_delete_hint,
        NativeSftpScheduledDeletions.MAX_FILES, NativeSftpScheduledDeletions.MAX_PERCENT), fontSize = 12.sp)
    if (deleteDirectories) {
        Text(stringResource(R.string.sftp_schedule_delete_directories), fontSize = 13.sp)
        ScheduleDirectoryDeletionHint()
    }
}

@Composable
private fun ScheduleDirectoryDeletionHint() {
    Text(stringResource(R.string.sftp_schedule_directory_hint, NativeSftpScheduledDeletions.MAX_DIRECTORIES,
        NativeSftpScheduledDeletions.MAX_DIRECTORY_ITEMS, NativeSftpScheduledDeletions.MAX_PERCENT), fontSize = 12.sp)
}

@Composable
internal fun SftpScheduleReviewAction(task: NativeSftpSchedules.Task, enabled: Boolean, onReview: () -> Unit) {
    TextButton(stringResource(R.string.sftp_schedule_review),
        enabled = enabled && NativeSftpSchedules.canInspect(task),
        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = onReview)
}

@Composable
internal fun SftpScheduleCreate(session: RuntimeSession?, folders: NativeFolders, root: Uri, trail: List<String>,
    plan: NativeSftpSync.Plan, verifyContents: Boolean, enabled: Boolean, onManage: () -> Unit,
    baselineLoaded: Boolean = false) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var minutes by remember(plan) { mutableIntStateOf(60) }
    var confirming by remember(plan) { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var saved by remember(plan) { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val canUpdate = verifyContents && baselineLoaded &&
        (plan.mode == NativeSftpSync.Mode.UPLOAD || NativeFolderReplacement.supported(root))
    var updateExisting by remember(plan, root, canUpdate) { mutableStateOf(false) }
    val canDeleteRemote = verifyContents && baselineLoaded && plan.mode != NativeSftpSync.Mode.DOWNLOAD
    val canDeleteDevice = verifyContents && baselineLoaded && plan.mode != NativeSftpSync.Mode.UPLOAD &&
        NativeFolderReplacement.supported(root)
    var deleteRemote by remember(plan, root, canDeleteRemote) { mutableStateOf(false) }
    var deleteDevice by remember(plan, root, canDeleteDevice) { mutableStateOf(false) }
    var deleteDirectories by remember(plan, root, deleteRemote, deleteDevice) { mutableStateOf(false) }
    val canRestore = verifyContents && baselineLoaded
    var restoreMissing by remember(plan, root, canRestore) { mutableStateOf(false) }
    Text(stringResource(R.string.sftp_schedule_hint), fontSize = 12.sp, modifier = Modifier.padding(top = 8.dp))
    if (confirming) {
        Text(stringResource(R.string.sftp_schedule_confirm, minutes, stringResource(plan.mode.label())), fontSize = 14.sp,
            modifier = Modifier.padding(vertical = 8.dp))
        if (updateExisting) Text(stringResource(R.string.sftp_schedule_update_hint), fontSize = 13.sp)
        if (restoreMissing) Text(stringResource(R.string.sftp_schedule_restore_hint), fontSize = 13.sp)
        ScheduleDeletionSummary(deleteRemote, deleteDevice, deleteDirectories)
        TextButton(stringResource(R.string.sftp_schedule_save), enabled = enabled && !busy && session != null,
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = {
                val current = session ?: return@TextButton
                busy = true; failed = false
                scope.launch {
                    try {
                        val task = withContext(Dispatchers.IO) {
                            NativeSftpScheduleRunner(context, folders).prepare(current, root, trail, plan, minutes,
                                verifyContents, updateExisting, deleteRemote, deleteDevice, deleteDirectories,
                                restoreMissing)
                        }
                        NativeSftpScheduleController.add(context, task)
                        saved = true; confirming = false
                    } catch (error: Exception) {
                        if (error is CancellationException) throw error
                        failed = true
                    } finally { busy = false }
                }
            })
        TextButton(stringResource(R.string.share_receive_close), enabled = !busy,
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = { confirming = false })
    } else if (!saved) {
        SftpScheduleIntervals(minutes, enabled && !busy) { minutes = it }
        SchedulePolicy(updateExisting, enabled && !busy && canUpdate,
            stringResource(R.string.sftp_schedule_update_existing)) { updateExisting = it }
        Text(stringResource(if (canUpdate) R.string.sftp_schedule_update_hint else R.string.sftp_schedule_update_requires),
            fontSize = 12.sp)
        SchedulePolicy(restoreMissing, enabled && !busy && canRestore && !deleteRemote && !deleteDevice,
            stringResource(R.string.sftp_schedule_restore_missing)) { restoreMissing = it }
        Text(stringResource(if (canRestore) R.string.sftp_schedule_restore_hint else R.string.sftp_schedule_restore_requires),
            fontSize = 12.sp)
        if (plan.mode != NativeSftpSync.Mode.DOWNLOAD)
            SchedulePolicy(deleteRemote, enabled && !busy && canDeleteRemote && !restoreMissing,
                stringResource(R.string.sftp_schedule_delete_remote)) { deleteRemote = it }
        if (plan.mode != NativeSftpSync.Mode.UPLOAD)
            SchedulePolicy(deleteDevice, enabled && !busy && canDeleteDevice && !restoreMissing,
                stringResource(R.string.sftp_schedule_delete_device)) { deleteDevice = it }
        Text(stringResource(R.string.sftp_schedule_delete_hint, NativeSftpScheduledDeletions.MAX_FILES,
            NativeSftpScheduledDeletions.MAX_PERCENT), fontSize = 12.sp)
        if (!verifyContents || !baselineLoaded || plan.mode != NativeSftpSync.Mode.UPLOAD && !canDeleteDevice)
            Text(stringResource(R.string.sftp_schedule_delete_requires), fontSize = 12.sp)
        SchedulePolicy(deleteDirectories, enabled && !busy && (deleteRemote || deleteDevice),
            stringResource(R.string.sftp_schedule_delete_directories)) { deleteDirectories = it }
        ScheduleDirectoryDeletionHint()
        TextButton(stringResource(R.string.sftp_schedule_create), enabled = enabled && !busy,
            modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = { confirming = true })
    }
    if (saved) Text(stringResource(R.string.sftp_schedule_saved), fontSize = 13.sp)
    if (busy) Text(stringResource(R.string.sftp_schedule_saving), fontSize = 13.sp)
    if (failed) Text(stringResource(R.string.sftp_schedule_failed), fontSize = 13.sp)
    TextButton(stringResource(R.string.sftp_schedules_title), enabled = !busy,
        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = onManage)
}

@Composable
internal fun SftpSchedulesScreen(onClose: () -> Unit, session: RuntimeSession? = null) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snapshot by NativeSftpScheduleController.state.collectAsStateWithLifecycle()
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var confirmation by remember { mutableStateOf<ScheduleConfirmation?>(null) }
    var editing by remember { mutableStateOf<NativeSftpSchedules.Task?>(null) }
    var reviewing by remember { mutableStateOf<NativeSftpSchedules.Task?>(null) }
    var revision by remember { mutableIntStateOf(0) }
    fun back() {
        when {
            reviewing != null -> reviewing = null
            confirmation != null -> confirmation = null
            else -> onClose()
        }
    }
    BackHandler(enabled = editing == null, onBack = ::back)
    LaunchedEffect(revision) {
        busy = true; failed = false
        try { NativeSftpScheduleController.refresh(context) }
        catch (error: Exception) {
            if (error is CancellationException) throw error
            failed = true
        } finally { busy = false }
    }
    fun action(block: suspend () -> Unit) {
        busy = true; failed = false
        scope.launch {
            try { block() }
            catch (error: Exception) {
                if (error is CancellationException) throw error
                failed = true
            } finally { busy = false }
        }
    }
    reviewing?.let { task ->
        key(task) {
            SftpSyncScreen(session, remember(context) { NativeFolders(context) }, task.root,
                task.trail.last(), task.name, onClose = { reviewing = null; revision++ },
                localTrail = task.trail, schedule = task)
        }
        return
    }
    editing?.let { task ->
        SftpScheduleEdit(task, busy, failed, onSave = { name, minutes ->
            action { NativeSftpScheduleController.edit(context, task, name, minutes); editing = null }
        }, onClose = { editing = null; failed = false })
        return
    }
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_up), onClick = ::back, cornerRadius = 8.dp)
            Text(stringResource(R.string.sftp_schedules_title), fontSize = 18.sp, maxLines = 1,
                overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(horizontal = 8.dp))
            TextButton(stringResource(R.string.folder_refresh), enabled = !busy,
                cornerRadius = 8.dp, onClick = { revision++ })
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        LazyColumn(Modifier.weight(1f)) {
            item {
                Text(stringResource(R.string.sftp_schedule_hint), fontSize = 13.sp,
                    modifier = Modifier.padding(vertical = 12.dp))
                if (busy) Text(stringResource(R.string.folder_loading))
                if (failed || snapshot.failed) Text(stringResource(R.string.sftp_schedule_failed))
            }
            val pending = confirmation
            if (pending != null) {
                item {
                    Text(stringResource(if (pending.once) R.string.sftp_schedule_once_confirm
                        else R.string.sftp_schedule_remove_confirm, pending.task.name),
                        modifier = Modifier.padding(vertical = 12.dp))
                    if (pending.once && pending.task.updateExisting)
                        Text(stringResource(R.string.sftp_schedule_update_hint), fontSize = 13.sp)
                    if (pending.task.restoreMissing)
                        Text(stringResource(R.string.sftp_schedule_restore_hint), fontSize = 13.sp)
                    ScheduleDeletionSummary(pending.task.deleteRemote, pending.task.deleteDevice, pending.task.deleteDirectories)
                    TextButton(stringResource(if (pending.once) R.string.sftp_schedule_once else R.string.sftp_schedule_remove),
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = {
                            action {
                                if (pending.once) NativeSftpScheduleController.runOnce(context, pending.task)
                                else NativeSftpScheduleController.remove(context, pending.task)
                                confirmation = null
                            }
                        })
                    TextButton(stringResource(R.string.share_receive_close), enabled = !busy,
                        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp, onClick = { confirmation = null })
                }
            } else {
                item {
                    Text(pluralStringResource(R.plurals.sftp_schedule_count, snapshot.tasks.size,
                        snapshot.tasks.size, NativeSftpSchedules.MAX_TASKS), modifier = Modifier.padding(vertical = 8.dp))
                }
                if (snapshot.tasks.isEmpty() && !busy && !failed && !snapshot.failed) item {
                    Text(stringResource(R.string.sftp_schedule_empty), modifier = Modifier.padding(vertical = 12.dp))
                }
                items(snapshot.tasks, key = { it.id }) { task ->
                    Column(Modifier.fillMaxWidth().padding(vertical = 10.dp)) {
                        Text(task.name, fontSize = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        val status = when {
                            task.result == NativeSftpSchedules.Result.RUNNING -> R.string.sftp_schedule_running
                            task.result == NativeSftpSchedules.Result.ATTENTION -> R.string.sftp_schedule_attention
                            task.result == NativeSftpSchedules.Result.INTERRUPTED -> R.string.sftp_schedule_interrupted
                            task.runOnce -> R.string.sftp_schedule_once_queued
                            task.enabled -> R.string.sftp_schedule_enabled
                            task.result == NativeSftpSchedules.Result.COMPLETE -> R.string.sftp_schedule_once_complete
                            else -> R.string.sftp_schedule_paused
                        }
                        Text(stringResource(status), fontSize = 13.sp)
                        Text(stringResource(task.mode.label()) + " · " +
                            stringResource(R.string.sftp_schedule_interval, task.intervalMinutes), fontSize = 12.sp)
                        if (task.updateExisting) Text(stringResource(R.string.sftp_schedule_update_existing), fontSize = 12.sp)
                        if (task.restoreMissing) Text(stringResource(R.string.sftp_schedule_restore_missing), fontSize = 12.sp)
                        ScheduleDeletionSummary(task.deleteRemote, task.deleteDevice, task.deleteDirectories)
                        Text(task.remoteRoot, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        SftpScheduleReviewAction(task, enabled = !busy && session != null) { reviewing = task }
                        if (task.enabled) Text(stringResource(R.string.sftp_schedule_next,
                            DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(task.nextAt))), fontSize = 12.sp)
                        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
                            val pausable = task.enabled || task.runOnce || task.result == NativeSftpSchedules.Result.RUNNING
                            TextButton(stringResource(if (pausable) R.string.sftp_schedule_pause else R.string.sftp_schedule_enable),
                                enabled = !busy, cornerRadius = 8.dp, modifier = Modifier.weight(1f).fillMaxHeight(),
                                onClick = { action { NativeSftpScheduleController.enable(context, task, !pausable) } })
                            TextButton(stringResource(R.string.sftp_schedule_remove), enabled = !busy,
                                cornerRadius = 8.dp, modifier = Modifier.weight(1f).fillMaxHeight(),
                                onClick = { confirmation = ScheduleConfirmation(task) })
                        }
                        if (!task.enabled && !task.runOnce && task.result != NativeSftpSchedules.Result.RUNNING) {
                            Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
                                TextButton(stringResource(R.string.sftp_schedule_once), enabled = !busy,
                                    cornerRadius = 8.dp, modifier = Modifier.weight(1f).fillMaxHeight(),
                                    onClick = { confirmation = ScheduleConfirmation(task, once = true) })
                                TextButton(stringResource(R.string.sftp_schedule_edit), enabled = !busy,
                                    cornerRadius = 8.dp, modifier = Modifier.weight(1f).fillMaxHeight(),
                                    onClick = { failed = false; editing = task })
                            }
                        }
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
                }
            }
        }
    }
}
