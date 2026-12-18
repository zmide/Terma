package com.zmide.terma

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import top.yukonga.miuix.kmp.basic.ButtonDefaults
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

/** Transparent Miuix tool commands retain a 48dp touch target without a row of filled cards. */
@Composable
internal fun RdpToolButton(label: String, modifier: Modifier = Modifier,
    enabled: Boolean = true, onClick: () -> Unit) {
    TextButton(label, modifier = modifier, enabled = enabled, onClick = onClick,
        minWidth = 48.dp, minHeight = 48.dp, cornerRadius = 8.dp,
        insideMargin = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
        colors = ButtonDefaults.textButtonColors(color = Color.Transparent, disabledColor = Color.Transparent))
}

/** Covers the desktop without disposing its SurfaceView or losing the local viewport. */
@Composable
internal fun RdpKeyPanel(onCommand: (RdpKeyCommand) -> Unit, onClose: () -> Unit) {
    Box(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
        // A tap target covers the native view underneath. Consuming every final-pass
        // event would cancel the nested scroller before it reaches touch slop.
        .pointerInput(Unit) { detectTapGestures(onTap = {}) }) {
        Column(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.rdp_keys), fontSize = 16.sp, modifier = Modifier.weight(1f))
                RdpToolButton(stringResource(R.string.rdp_keys_close), onClick = onClose)
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 4.dp)) {
                Text(stringResource(R.string.rdp_keys_hint), fontSize = 13.sp, modifier = Modifier.padding(8.dp))
                // Let the actual label width (including system font scale) decide
                // wrapping; equal-width columns can split a key name across lines.
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (command in RdpKeyCommand.entries) RdpToolButton(command.label,
                        onClick = { onCommand(command) })
                }
            }
        }
    }
}
