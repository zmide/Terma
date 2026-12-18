package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

internal typealias NativeExitGuard = (leave: () -> Unit) -> Unit
internal val LocalNativeExitGuard = compositionLocalOf<((NativeExitGuard?) -> Unit)?> { null }

@Composable
internal fun SftpScheduleIntervals(minutes: Int, enabled: Boolean, onChange: (Int) -> Unit) {
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        NativeSftpSchedules.INTERVALS.forEach { interval ->
            val active = interval == minutes
            TextButton(stringResource(R.string.sftp_schedule_interval, interval), enabled = enabled,
                modifier = Modifier.semantics { selected = active }, minHeight = 48.dp, cornerRadius = 8.dp,
                colors = if (active) ButtonDefaults.textButtonColorsPrimary() else ButtonDefaults.textButtonColors(),
                insideMargin = PaddingValues(horizontal = 8.dp, vertical = 8.dp), onClick = { onChange(interval) })
        }
    }
}

/** Editing never changes a persisted grant, path, account, direction or enabled state. */
@Composable
internal fun SftpScheduleEdit(task: NativeSftpSchedules.Task, busy: Boolean, failed: Boolean,
    onSave: (String, Int) -> Unit, onClose: () -> Unit) {
    var name by rememberSaveable(task.id, task.revision) { mutableStateOf(task.name) }
    var minutes by rememberSaveable(task.id, task.revision) { mutableIntStateOf(task.intervalMinutes) }
    var discarding by rememberSaveable(task.id, task.revision) { mutableStateOf(false) }
    var pendingExit by remember(task.id, task.revision) { mutableStateOf<(() -> Unit)?>(null) }
    val registerExit = LocalNativeExitGuard.current
    val dirty = name != task.name || minutes != task.intervalMinutes
    val valid = name.isNotBlank() && name.length <= 256 && name.none(Char::isISOControl)
    fun back() {
        if (!busy) {
            if (discarding) { pendingExit = null; discarding = false }
            else if (dirty) discarding = true else onClose()
        }
    }
    BackHandler(onBack = ::back)
    DisposableEffect(registerExit, dirty, busy) {
        registerExit?.invoke { leave ->
            if (!busy) {
                if (dirty) { pendingExit = leave; discarding = true } else leave()
            }
        }
        onDispose { registerExit?.invoke(null) }
    }
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(stringResource(R.string.folder_up), enabled = !busy, cornerRadius = 8.dp, onClick = ::back)
            Text(stringResource(R.string.sftp_schedule_edit), fontSize = 18.sp,
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp))
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        Column(Modifier.weight(1f).imePadding().verticalScroll(rememberScrollState())) {
            if (discarding) {
                Text(stringResource(R.string.sftp_schedule_discard_confirm), modifier = Modifier.padding(vertical = 12.dp))
                TextButton(stringResource(R.string.sftp_schedule_discard), cornerRadius = 8.dp,
                    modifier = Modifier.fillMaxWidth(), onClick = { (pendingExit ?: onClose).invoke() })
                TextButton(stringResource(R.string.share_receive_close), cornerRadius = 8.dp,
                    modifier = Modifier.fillMaxWidth(), onClick = { pendingExit = null; discarding = false })
            } else {
                val label = stringResource(R.string.sftp_schedule_name)
                Text(stringResource(R.string.sftp_schedule_edit_hint), fontSize = 13.sp,
                    modifier = Modifier.padding(vertical = 12.dp))
                Text(label, fontSize = 14.sp)
                BasicTextField(value = name, onValueChange = { name = it.take(256) }, enabled = !busy,
                    singleLine = true, textStyle = TextStyle(fontSize = 15.sp, color = MiuixTheme.colorScheme.onBackground),
                    cursorBrush = SolidColor(MiuixTheme.colorScheme.onBackground),
                    modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp)
                        .border(1.dp, MiuixTheme.colorScheme.outline, RoundedCornerShape(8.dp))
                        .padding(12.dp).semantics { contentDescription = label })
                if (!valid) Text(stringResource(R.string.sftp_schedule_name_invalid), fontSize = 13.sp)
                SftpScheduleIntervals(minutes, !busy) { minutes = it }
                Text(task.remoteRoot, fontSize = 13.sp, modifier = Modifier.padding(vertical = 12.dp))
                if (failed) Text(stringResource(R.string.sftp_schedule_failed), fontSize = 13.sp)
                TextButton(stringResource(R.string.sftp_schedule_edit_save), enabled = valid && dirty && !busy,
                    cornerRadius = 8.dp, modifier = Modifier.fillMaxWidth(), onClick = { onSave(name, minutes) })
                TextButton(stringResource(R.string.share_receive_close), enabled = !busy,
                    cornerRadius = 8.dp, modifier = Modifier.fillMaxWidth(), onClick = ::back)
            }
        }
    }
}
