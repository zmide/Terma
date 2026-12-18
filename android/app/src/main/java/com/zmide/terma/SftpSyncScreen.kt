package com.zmide.terma

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.basic.Button
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.theme.MiuixTheme
import java.text.DateFormat
import java.util.Date

internal fun visibleSftpSyncConnections(
    connections: List<NativeSftpSync.Connection>,
    schedule: NativeSftpSchedules.Task?
): List<NativeSftpSync.Connection> {
    if (schedule == null) return connections
    return connections.singleOrNull { it.id == schedule.connection.id }?.let(::listOf).orEmpty()
}

@Composable
internal fun SftpSyncScreen(
    session: RuntimeSession?,
    folders: NativeFolders,
    localRoot: Uri,
    localDirectory: String,
    localName: String,
    onClose: () -> Unit,
    localTrail: List<String> = emptyList(),
    schedule: NativeSftpSchedules.Task? = null
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val copy by NativeSftpCopies.state.collectAsStateWithLifecycle()
    val busy = copy.active
    var executed by remember { mutableStateOf(false) }
    var progressId by remember { mutableStateOf<String?>(null) }
    var writable by remember(localRoot) { mutableStateOf(false) }
    var connections by remember { mutableStateOf<List<NativeSftpSync.Connection>>(emptyList()) }
    var selected by remember(schedule) { mutableStateOf(schedule?.connection) }
    var remotePath by remember(schedule) { mutableStateOf(schedule?.remoteRoot ?: ".") }
    var mode by remember(schedule) { mutableStateOf(schedule?.mode ?: NativeSftpSync.Mode.BIDIRECTIONAL) }
    var verifyContents by remember(schedule) { mutableStateOf(schedule?.verifyContents ?: false) }
    var plan by remember { mutableStateOf<NativeSftpSync.Plan?>(null) }
    val baselines = remember(context) { NativeSftpBaseline(context) }
    val recovery = remember(context) { NativeSftpRecovery(context) }
    val recoveryTrail = schedule?.trail ?: localTrail.takeIf { it.isNotEmpty() }
    var recoveryRecords by remember { mutableStateOf<List<NativeSftpRecovery.Record>>(emptyList()) }
    var recoveryStoreFailed by remember { mutableStateOf(false) }
    var recoveryChecked by remember { mutableStateOf(false) }
    var reviewSnapshot by remember { mutableStateOf<List<NativeSftpRecovery.Record>?>(null) }
    var baselineComparison by remember { mutableStateOf<NativeSftpBaseline.Comparison?>(null) }
    var loading by remember { mutableStateOf(session != null) }
    var comparing by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(session == null) }
    var stagingRetained by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    var schedules by remember { mutableStateOf(false) }
    var task by remember { mutableStateOf<Job?>(null) }
    var activeResources by remember { mutableStateOf<NativeTransferResources?>(null) }
    val loadingResources = remember(session, revision) { NativeTransferResources() }
    val outline = MiuixTheme.colorScheme.outline
    val recoveryAllowsWrites = recoveryChecked && !recoveryStoreFailed && recoveryRecords.isEmpty()
    BackHandler(onBack = onClose)

    LaunchedEffect(recovery) {
        try {
            withContext(Dispatchers.IO) { recovery.list() }
            recoveryStoreFailed = false
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            recoveryStoreFailed = true
        }
    }

    suspend fun requireInspectionSchedule(resources: NativeTransferResources) {
        val expected = schedule ?: return
        withContext(Dispatchers.IO) {
            val store = NativeSftpSchedules(context)
            store.requireInspectable(expected)
            check(NativeSftpSchedules.resolve(folders, expected) == localDirectory) {
                "Scheduled directory changed"
            }
            NativeSftpSchedules.requireIdentity(session ?: error("Runtime is unavailable"), expected, resources)
            store.requireInspectable(expected)
        }
    }

    suspend fun requireInspectionBeforeWrite() {
        val expected = schedule ?: return
        withContext(Dispatchers.IO) {
            NativeSftpSchedules(context).requireInspectable(expected)
            check(NativeSftpSchedules.resolve(folders, expected) == localDirectory) { "Scheduled directory changed" }
        }
    }

    fun startComparisonCopy(current: NativeSftpSync.Plan, comparison: NativeSftpBaseline.Comparison?,
        upload: Boolean, paths: Set<String>, selection: NativeSftpCopies.Selection) {
        val runtime = session ?: return
        if (comparing || busy || executed || plan != current || !recoveryAllowsWrites) return
        comparing = true; failed = false; stagingRetained = false
        progressId = null
        task = scope.launch {
            try {
                val snapshot = withContext(Dispatchers.IO) { comparison?.let(baselines::snapshot) }
                executed = NativeSftpCopies.start(context, runtime, folders, localRoot, localDirectory,
                    current, upload = upload, selection = selection, requestedPaths = paths,
                    baselineSnapshot = snapshot, baselineStore = baselines,
                    expectedIdentity = schedule?.identity ?: current.identity,
                    beforeWrite = if (schedule == null) null else ::requireInspectionBeforeWrite,
                    localTrail = recoveryTrail)
                if (executed) progressId = NativeSftpCopies.state.value.operationId
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                failed = true
            } finally { comparing = false }
        }
    }

    DisposableEffect(loadingResources) {
        onDispose { loadingResources.cancel() }
    }
    DisposableEffect(Unit) {
        onDispose { task?.cancel(); activeResources?.cancel() }
    }
    if (schedules) {
        SftpSchedulesScreen(onClose = { schedules = false }, session = session)
        return
    }

    LaunchedEffect(session, revision, schedule) {
        writable = folders.roots().any { it.uri == localRoot && it.writable }
        if (session == null) {
            loading = false
            failed = true
            return@LaunchedEffect
        }
        loading = true
        failed = false
        try {
            connections = withContext(Dispatchers.IO) { NativeSftpSync.connections(session, loadingResources) }
            selected = if (schedule == null) connections.firstOrNull()
                else connections.singleOrNull { it.id == schedule.connection.id }
            failed = selected == null
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            failed = true
        } finally {
            loading = false
        }
    }

    Column(
        Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)
    ) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_up), onClick = onClose,
                insideMargin = PaddingValues(8.dp), cornerRadius = 8.dp)
            Text(stringResource(R.string.sftp_sync_title), fontSize = 18.sp,
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (schedule != null)
            Text(stringResource(R.string.sftp_schedule_review_hint, schedule.name),
                fontSize = 12.sp, modifier = Modifier.padding(vertical = 4.dp), maxLines = 2,
                overflow = TextOverflow.Ellipsis)
        Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
        if (visibleSftpCopyProgress(copy, localRoot, localDirectory, selected?.id,
                plan?.remoteRoot ?: remotePath.takeIf { it.startsWith("/") }, progressId, comparing))
            SftpCopyProgress(copy)
        LazyColumn(Modifier.weight(1f).imePadding()) {
        item {
        Text(stringResource(R.string.sftp_sync_local, localName), fontSize = 12.sp,
            modifier = Modifier.padding(top = 10.dp), maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(stringResource(R.string.sftp_sync_hint), fontSize = 12.sp, modifier = Modifier.padding(vertical = 6.dp))

        Text(stringResource(R.string.sftp_sync_connection), fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp))
        if (loading) Text(stringResource(R.string.folder_loading), modifier = Modifier.padding(vertical = 8.dp))
        if (schedule != null && selected == null)
            Text(stringResource(R.string.sftp_schedule_review_unavailable),
                fontSize = 12.sp, modifier = Modifier.padding(vertical = 8.dp))
        val visibleConnections = visibleSftpSyncConnections(connections, schedule)
        if (visibleConnections.isNotEmpty()) {
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 128.dp)) {
                items(visibleConnections, key = { it.id }) { connection ->
                    val active = selected?.id == connection.id
                    Button(
                        onClick = { selected = connection; plan = null; failed = false; progressId = null },
                        modifier = Modifier.fillMaxWidth(),
                        cornerRadius = 8.dp,
                        minHeight = 48.dp,
                        insideMargin = PaddingValues(8.dp),
                        enabled = schedule == null && !comparing && !busy
                    ) {
                        Text(stringResource(R.string.sftp_sync_connection_row, connection.name, connection.host, connection.port),
                            fontSize = 14.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.fillMaxWidth())
                    }
                    if (active) Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
                }
            }
        }
        if (!loading && connections.isEmpty()) {
            Text(stringResource(R.string.sftp_sync_no_connections), modifier = Modifier.padding(vertical = 8.dp))
            if (session != null) TextButton(stringResource(R.string.folder_refresh),
                onClick = { revision++ }, cornerRadius = 8.dp)
        }

        val remoteLabel = stringResource(R.string.sftp_sync_remote)
        Text(remoteLabel, fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp))
        BasicTextField(
            value = remotePath,
            onValueChange = { remotePath = it.take(4096); plan = null; progressId = null },
            enabled = schedule == null && !comparing && !busy,
            singleLine = true,
            textStyle = androidx.compose.ui.text.TextStyle(fontSize = 14.sp, color = MiuixTheme.colorScheme.onBackground),
            cursorBrush = SolidColor(MiuixTheme.colorScheme.onBackground),
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp)
                .border(1.dp, outline, RoundedCornerShape(8.dp))
                .padding(horizontal = 12.dp, vertical = 12.dp)
                .semantics { contentDescription = remoteLabel }
        )

        Text(stringResource(R.string.sftp_sync_mode), fontSize = 13.sp, modifier = Modifier.padding(top = 8.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            ModeButton(R.string.sftp_sync_upload, mode == NativeSftpSync.Mode.UPLOAD, schedule == null && !comparing && !busy, Modifier.weight(1f)) {
                mode = NativeSftpSync.Mode.UPLOAD; plan = null; progressId = null
            }
            ModeButton(R.string.sftp_sync_download, mode == NativeSftpSync.Mode.DOWNLOAD, schedule == null && !comparing && !busy, Modifier.weight(1f)) {
                mode = NativeSftpSync.Mode.DOWNLOAD; plan = null; progressId = null
            }
            ModeButton(R.string.sftp_sync_both, mode == NativeSftpSync.Mode.BIDIRECTIONAL, schedule == null && !comparing && !busy, Modifier.weight(1f)) {
                mode = NativeSftpSync.Mode.BIDIRECTIONAL; plan = null; progressId = null
            }
        }
        ModeButton(R.string.sftp_sync_verify_contents, verifyContents, schedule == null && !comparing && !busy, Modifier.fillMaxWidth()) {
            verifyContents = !verifyContents; plan = null; progressId = null
        }
        Text(stringResource(R.string.sftp_sync_content_limit), fontSize = 12.sp,
            modifier = Modifier.padding(bottom = 4.dp))
        TextButton(
            stringResource(if (comparing) R.string.sftp_sync_comparing else R.string.sftp_sync_compare),
            enabled = session != null && selected != null && localRoot != Uri.EMPTY &&
                localDirectory.isNotBlank() && !loading && !comparing && !busy,
            onClick = {
                val current = session
                val connection = selected
                if (current != null && connection != null) {
                    comparing = true
                    plan = null
                    recoveryRecords = emptyList()
                    recoveryChecked = false
                    executed = false
                    progressId = null
                    failed = false
                    stagingRetained = false
                    val resources = NativeTransferResources().also { activeResources = it }
                    task = scope.launch {
                        try {
                            withContext(Dispatchers.IO) { recovery.list() }
                            recoveryStoreFailed = false
                            requireInspectionSchedule(resources)
                            val comparison = if (verifyContents) {
                                val result = baselines.compare(current, folders, localRoot, localDirectory,
                                    connection, remotePath, mode, resources)
                                result
                            } else {
                                null
                            }
                            val candidate = comparison?.plan ?: NativeSftpSync.compare(
                                current, folders, localRoot, localDirectory, connection, remotePath, mode, resources)
                            val interrupted = withContext(Dispatchers.IO) {
                                recovery.overlapping(localRoot, connection, candidate.remoteRoot, recoveryTrail)
                            }
                            baselineComparison = comparison
                            recoveryRecords = interrupted
                            recoveryChecked = true
                            plan = candidate
                            requireInspectionBeforeWrite()
                        } catch (error: Exception) {
                            plan = null; baselineComparison = null
                            recoveryChecked = false
                            recoveryStoreFailed = runCatching {
                                withContext(Dispatchers.IO) { recovery.list() }
                            }.isFailure
                            stagingRetained = error is NativeSftpContent.CleanupFailure ||
                                error.suppressed.any { it is NativeSftpContent.CleanupFailure }
                            if (error is CancellationException) throw error
                            failed = true
                        } finally { comparing = false; activeResources = null }
                    }
                }
            },
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            cornerRadius = 8.dp
        )
        if (comparing) TextButton(stringResource(R.string.folder_stop), onClick = {
            task?.cancel(); activeResources?.cancel()
        }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
        if (failed) Text(stringResource(R.string.sftp_sync_failed), fontSize = 13.sp,
            modifier = Modifier.padding(vertical = 8.dp))
        if (stagingRetained) Text(stringResource(R.string.sftp_copy_staging_retained), fontSize = 12.sp)
        if (recoveryStoreFailed) Text(stringResource(R.string.sftp_recovery_storage_error),
            fontSize = 13.sp, modifier = Modifier.padding(vertical = 8.dp))
        }
        val currentPlan = plan
        if (currentPlan != null) {
            val current = currentPlan
            item {
                Text(stringResource(R.string.sftp_sync_result, current.localCount, current.remoteCount, current.actions.size),
                    fontSize = 13.sp, modifier = Modifier.padding(vertical = 8.dp))
                if (recoveryRecords.isNotEmpty()) {
                    Text(stringResource(R.string.sftp_recovery_blocked, recoveryRecords.size),
                        fontSize = 13.sp, modifier = Modifier.padding(bottom = 4.dp))
                    Text(stringResource(R.string.sftp_recovery_inspect_hint),
                        fontSize = 12.sp, modifier = Modifier.padding(bottom = 4.dp))
                    val reviewable = recoveryRecords.filter {
                        it.root == localRoot && it.directory == localDirectory &&
                            it.connection == current.connection && it.remoteRoot == current.remoteRoot &&
                            it.identity == current.identity &&
                            (it.localTrail == null || it.localTrail == recoveryTrail)
                    }
                    if (reviewable.isNotEmpty()) TextButton(
                        stringResource(R.string.sftp_recovery_review),
                        enabled = !comparing && !busy,
                        onClick = { reviewSnapshot = recoveryRecords },
                        modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
                }
                current.content?.let { report ->
                    Text(stringResource(R.string.sftp_sync_content_result, report.checked, report.unchecked), fontSize = 12.sp,
                        modifier = Modifier.padding(bottom = 6.dp))
                }
                if (localTrail.isNotEmpty() && schedule == null)
                    SftpScheduleCreate(session, folders, localRoot, localTrail, current, verifyContents,
                        enabled = recoveryAllowsWrites && !comparing && !busy, onManage = { schedules = true },
                        baselineLoaded = baselineComparison?.takeIf { it.plan == current }?.loaded?.status ==
                            NativeSftpBaseline.Status.LOADED)
                baselineComparison?.takeIf { it.plan == current }?.let { result ->
                    val status = when (result.loaded.status) {
                        NativeSftpBaseline.Status.MISSING -> R.string.sftp_baseline_missing
                        NativeSftpBaseline.Status.LOADED -> R.string.sftp_baseline_loaded
                        NativeSftpBaseline.Status.CORRUPTED -> R.string.sftp_baseline_corrupted
                    }
                    Text(stringResource(status), fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
                    if (schedule == null && NativeSftpBaseline.canEstablish(current) &&
                        result.loaded.status != NativeSftpBaseline.Status.CORRUPTED) TextButton(
                        stringResource(R.string.sftp_baseline_save),
                        enabled = session != null && recoveryAllowsWrites && !comparing && !busy && !executed,
                        onClick = {
                            val runtime = session
                            if (runtime != null) {
                                comparing = true; failed = false; stagingRetained = false
                                val resources = NativeTransferResources().also { activeResources = it }
                                task = scope.launch {
                                    try {
                                        val fresh = baselines.establish(runtime, folders, localRoot, localDirectory, result, resources)
                                        baselineComparison = fresh; plan = fresh.plan
                                    } catch (error: Exception) {
                                        stagingRetained = error is NativeSftpContent.CleanupFailure ||
                                            error.suppressed.any { it is NativeSftpContent.CleanupFailure }
                                        plan = null
                                        if (error is CancellationException) throw error
                                        failed = true
                                    } finally { comparing = false; activeResources = null }
                                }
                            }
                        }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
                    if (schedule == null && result.loaded.status != NativeSftpBaseline.Status.MISSING) TextButton(
                        stringResource(R.string.sftp_baseline_clear),
                        enabled = recoveryAllowsWrites && !comparing && !busy,
                        onClick = {
                            comparing = true; failed = false
                            task = scope.launch {
                                try {
                                    withContext(Dispatchers.IO) { baselines.clear(result.key) }
                                    plan = null; baselineComparison = null
                                } catch (error: Exception) {
                                    if (error is CancellationException) throw error
                                    failed = true
                                } finally { comparing = false }
                            }
                        }, modifier = Modifier.fillMaxWidth(), cornerRadius = 8.dp)
                    Text(stringResource(R.string.sftp_copy_hint), fontSize = 12.sp)
                    if (schedule == null) SftpDeletionActions(current, result,
                        enabled = session != null && recoveryAllowsWrites && !comparing && !busy && !executed,
                        writable = writable,
                        deviceSupported = NativeFolderReplacement.supported(localRoot),
                        onDelete = { upload, paths ->
                            startComparisonCopy(current, result, upload, paths,
                                NativeSftpCopies.Selection.PROTECTED_DELETIONS)
                        })
                }
                SftpRestoreActions(current, enabled = session != null && recoveryAllowsWrites &&
                    !comparing && !busy && !executed,
                    writable = writable,
                    baseline = baselineComparison?.takeIf { it.plan == current }?.loaded?.record,
                    onRestore = { upload, paths ->
                        startComparisonCopy(current, baselineComparison?.takeIf {
                            it.plan == current && it.loaded.record != null
                        }, upload, paths, NativeSftpCopies.Selection.RESTORE_MISSING)
                    })
                SftpUpdateActions(current, enabled = session != null && recoveryAllowsWrites &&
                    !comparing && !busy && !executed,
                    writable = writable, deviceSupported = NativeFolderReplacement.supported(localRoot),
                    onUpdate = { upload, paths ->
                        startComparisonCopy(current, null, upload, paths,
                            NativeSftpCopies.Selection.VERIFIED_UPDATES)
                    })
                SftpBranchCopyActions(current, enabled = session != null && recoveryAllowsWrites &&
                    !comparing && !busy && !executed,
                    writable = writable, selection = NativeSftpCopies.Selection.NEW_BRANCHES,
                    onCopy = { upload, paths ->
                        startComparisonCopy(current, null, upload, paths,
                            NativeSftpCopies.Selection.NEW_BRANCHES)
                    })
                SftpBranchCopyActions(current, enabled = session != null && recoveryAllowsWrites &&
                    !comparing && !busy && !executed,
                    writable = writable, selection = NativeSftpCopies.Selection.CONFLICT_COPIES, onCopy = { upload, paths ->
                        startComparisonCopy(current, null, upload, paths,
                            NativeSftpCopies.Selection.CONFLICT_COPIES)
                    })
            }
                items(current.actions, key = { it.relative }) { action ->
                    val label = when (action.type) {
                        NativeSftpSync.ActionType.UPLOAD -> R.string.sftp_sync_action_upload
                        NativeSftpSync.ActionType.DOWNLOAD -> R.string.sftp_sync_action_download
                        NativeSftpSync.ActionType.CONFLICT -> R.string.sftp_sync_action_conflict
                    }
                    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                        Text(stringResource(label) + " · " + action.relative,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                        val reason = when (action.reason) {
                            NativeSftpSync.Reason.TYPE_COLLISION -> R.string.sftp_sync_reason_type
                            NativeSftpSync.Reason.REMOTE_ONLY -> R.string.sftp_sync_reason_remote_only
                            NativeSftpSync.Reason.LOCAL_ONLY -> R.string.sftp_sync_reason_local_only
                            NativeSftpSync.Reason.UNCERTAIN -> R.string.sftp_sync_reason_uncertain
                            NativeSftpSync.Reason.LOCAL_NEWER -> R.string.sftp_sync_reason_local_newer
                            NativeSftpSync.Reason.REMOTE_NEWER -> R.string.sftp_sync_reason_remote_newer
                            NativeSftpSync.Reason.DIRECTION -> R.string.sftp_sync_reason_direction
                            NativeSftpSync.Reason.CONTENT_DIFFERENT -> R.string.sftp_sync_reason_content
                            NativeSftpSync.Reason.CONTENT_UNCHECKED -> R.string.sftp_sync_reason_unchecked
                            NativeSftpSync.Reason.BASELINE_LOCAL -> R.string.sftp_baseline_local
                            NativeSftpSync.Reason.BASELINE_REMOTE -> R.string.sftp_baseline_remote
                            NativeSftpSync.Reason.BASELINE_BOTH -> R.string.sftp_baseline_both
                            NativeSftpSync.Reason.BASELINE_MISSING -> R.string.sftp_baseline_deleted
                        }
                        Text(stringResource(reason), fontSize = 12.sp)
                    }
                    Box(Modifier.fillMaxWidth().height(1.dp).background(outline))
                }
                if (current.actions.isEmpty()) item {
                    Text(stringResource(if (current.content != null) R.string.sftp_sync_no_changes_verified
                        else R.string.sftp_sync_no_changes), modifier = Modifier.padding(vertical = 16.dp))
                }
        } else if (comparing) {
            item { Text(stringResource(R.string.sftp_sync_scanning), fontSize = 13.sp, modifier = Modifier.padding(vertical = 8.dp)) }
        }
        }
    }

    reviewSnapshot?.let { expected ->
        val eligible = expected.filter {
            val current = plan
            current != null && it.root == localRoot && it.directory == localDirectory &&
                it.connection == current.connection && it.remoteRoot == current.remoteRoot &&
                it.identity == current.identity &&
                (it.localTrail == null || it.localTrail == recoveryTrail)
        }
        val labels = eligible.associate { record ->
            val direction = context.getString(
                if (record.upload) R.string.sftp_sync_upload else R.string.sftp_sync_download)
            val remaining = record.paths.size - 1
            val affected = if (remaining > 0) {
                context.getString(R.string.sftp_recovery_more_paths, record.paths.first(), remaining)
            } else record.paths.first()
            val time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(record.createdAt))
            context.getString(R.string.sftp_recovery_entry, time, direction, affected, record.id.take(8)) to record.id
        }
        SftpFileConfirmation(
            title = stringResource(R.string.sftp_recovery_title),
            explanation = stringResource(R.string.sftp_recovery_explanation),
            paths = labels.keys.toList(),
            confirmLabel = stringResource(R.string.sftp_recovery_confirm),
            countLabel = R.string.sftp_recovery_selected,
            enabled = !comparing && !busy && labels.isNotEmpty(),
            onDismiss = { reviewSnapshot = null },
            onConfirm = { selectedLabels ->
                val current = plan
                val runtime = session
                val selectedIds = selectedLabels.mapNotNull { labels[it] }.toSet()
                if (current == null || runtime == null || selectedIds.isEmpty()) {
                    reviewSnapshot = null
                    return@SftpFileConfirmation
                }
                reviewSnapshot = null
                comparing = true
                failed = false
                val resources = NativeTransferResources().also { activeResources = it }
                task = scope.launch {
                    try {
                        requireInspectionSchedule(resources)
                        val fresh = if (verifyContents) {
                            baselines.compare(runtime, folders, localRoot, localDirectory,
                                current.connection, remotePath, mode, resources).plan
                        } else NativeSftpSync.compare(runtime, folders, localRoot, localDirectory,
                            current.connection, remotePath, mode, resources)
                        check(fresh == current) { "Comparison changed; review the current result again" }
                        withContext(Dispatchers.IO) {
                            recovery.acknowledge(expected, selectedIds, localRoot, localDirectory, fresh, recoveryTrail)
                        }
                        recoveryRecords = withContext(Dispatchers.IO) {
                            recovery.overlapping(localRoot, fresh.connection, fresh.remoteRoot, recoveryTrail)
                        }
                        plan = null
                        baselineComparison = null
                        recoveryChecked = true
                        recoveryStoreFailed = false
                    } catch (error: Exception) {
                        if (error is CancellationException) throw error
                        failed = true
                        plan = null
                        recoveryChecked = false
                        recoveryStoreFailed = runCatching { withContext(Dispatchers.IO) { recovery.list() } }.isFailure
                    } finally {
                        comparing = false
                        activeResources = null
                    }
                }
            },
            hint = stringResource(R.string.sftp_recovery_inspect_hint)
        )
    }
}

@Composable
private fun ModeButton(label: Int, selected: Boolean, enabled: Boolean, modifier: Modifier, onClick: () -> Unit) {
    TextButton(stringResource(label), onClick = onClick, modifier = modifier.semantics { this.selected = selected },
        enabled = enabled,
        colors = if (selected) ButtonDefaults.textButtonColorsPrimary() else ButtonDefaults.textButtonColors(),
        insideMargin = PaddingValues(horizontal = 4.dp, vertical = 8.dp),
        cornerRadius = 8.dp)
}
