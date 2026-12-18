package com.zmide.terma

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import top.yukonga.miuix.kmp.basic.Card
import top.yukonga.miuix.kmp.basic.SmallTitle
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.extra.SuperArrow
import top.yukonga.miuix.kmp.theme.MiuixTheme

/** Native settings reuse the existing file, runtime and workspace actions. */
@Composable
internal fun AppSettings(
    modifier: Modifier,
    runtime: RuntimeState,
    onLicenses: () -> Unit,
    onX11Source: () -> Unit,
    onFiles: () -> Unit,
    onBaselines: () -> Unit,
    onSchedules: () -> Unit,
    onWorkspaceSettings: () -> Unit,
    onLanguage: () -> Unit,
    onTheme: () -> Unit,
    onReload: () -> Unit,
    onUpdates: () -> Unit,
    onExit: () -> Unit
) {
    Column(modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp)) {
        Text(stringResource(R.string.app_settings), fontSize = 28.sp,
            modifier = Modifier.padding(top = 20.dp, bottom = 16.dp))
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(if (runtime is RuntimeState.Ready)
                    R.string.service_ready else R.string.service_starting), fontSize = 17.sp)
                Text(stringResource(R.string.private_data_hint), fontSize = 13.sp,
                    color = MiuixTheme.colorScheme.onSurfaceVariantSummary)
            }
        }
        SmallTitle(stringResource(R.string.settings_workspace_group))
        Card(Modifier.fillMaxWidth()) {
            SuperArrow(title = stringResource(R.string.workspace_preferences), onClick = onWorkspaceSettings)
            SuperArrow(title = stringResource(R.string.workspace_language), onClick = onLanguage)
            SuperArrow(title = stringResource(R.string.workspace_theme), onClick = onTheme)
            SuperArrow(title = stringResource(R.string.reload_workspace), onClick = onReload)
        }
        SmallTitle(stringResource(R.string.settings_device_group))
        Card(Modifier.fillMaxWidth()) {
            SuperArrow(title = stringResource(R.string.device_files), onClick = onFiles)
            SuperArrow(title = stringResource(R.string.sftp_schedules_title), onClick = onSchedules)
            SuperArrow(title = stringResource(R.string.sftp_baselines_title), onClick = onBaselines)
        }
        SmallTitle(stringResource(R.string.settings_about_group))
        Card(Modifier.fillMaxWidth()) {
            SuperArrow(title = stringResource(R.string.check_app_updates), summary = BuildConfig.VERSION_NAME, onClick = onUpdates)
            SuperArrow(title = stringResource(R.string.license_details), onClick = onLicenses)
            SuperArrow(title = stringResource(R.string.x11_source_export), onClick = onX11Source)
            SuperArrow(title = stringResource(R.string.exit_app), onClick = onExit)
        }
        Text(stringResource(R.string.license_summary), fontSize = 12.sp,
            color = MiuixTheme.colorScheme.onSurfaceVariantSummary,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 20.dp))
    }
}
