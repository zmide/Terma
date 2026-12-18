package com.zmide.terma

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.delay
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

@Composable
internal fun RdpClipboardPanel(session: NativeRdpSession, onClose: () -> Unit) {
    val context = LocalContext.current
    val state = remember(session) { RdpClipboardState(context, session) }
    val owner = LocalLifecycleOwner.current
    DisposableEffect(state, owner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) state.clear()
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer); state.clear() }
    }
    LaunchedEffect(state) { while (true) { state.update(); delay(100) } }
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
        .pointerInput(Unit) { detectTapGestures(onTap = {}) }) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 12.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.rdp_clipboard), fontSize = 16.sp, modifier = Modifier.weight(1f))
            RdpToolButton(stringResource(R.string.rdp_clipboard_close), onClick = onClose)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(state.message), fontSize = 13.sp)
            Text(stringResource(R.string.rdp_clipboard_phone), fontSize = 16.sp)
            RdpToolButton(stringResource(R.string.rdp_clipboard_read), enabled = state.ready,
                onClick = state::readPhone)
            ClipboardPreview(state.phone, R.string.rdp_clipboard_phone_preview)
            RdpToolButton(stringResource(R.string.rdp_clipboard_offer),
                enabled = state.ready && state.phone != null, onClick = state::send)
            Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
            Text(stringResource(R.string.rdp_clipboard_remote), fontSize = 16.sp)
            RdpToolButton(stringResource(R.string.rdp_clipboard_request),
                enabled = state.ready && state.available && !state.pending && !state.disabled && state.remote == null,
                onClick = state::request)
            ClipboardPreview(state.remote, R.string.rdp_clipboard_remote_preview)
            RdpToolButton(stringResource(R.string.rdp_clipboard_copy),
                enabled = state.ready && state.remote != null, onClick = state::copyToPhone)
            RdpToolButton(stringResource(R.string.rdp_clipboard_clear), onClick = state::clear)
        }
    }
}

@Composable
private fun ClipboardPreview(text: String?, label: Int) {
    val description = stringResource(label)
    Column(Modifier.fillMaxWidth().semantics { contentDescription = description }) {
        Text(if (text == null) stringResource(R.string.rdp_clipboard_empty)
            else stringResource(R.string.rdp_clipboard_length, text.length), fontSize = 13.sp)
        if (text != null) Box(Modifier.fillMaxWidth().heightIn(max = 120.dp)
            .background(MiuixTheme.colorScheme.surface).verticalScroll(rememberScrollState()).padding(8.dp)) {
            Text(text, fontSize = 14.sp)
        }
    }
}
