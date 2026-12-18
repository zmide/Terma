package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.basic.TextField
import top.yukonga.miuix.kmp.theme.MiuixTheme

/** Explicit foreground confirmation; credentials never enter saved state or the WebView. */
@Composable
internal fun RdpLaunchScreen(launch: NodeRdpLaunch.Launch) {
    val closed by launch.closed.collectAsStateWithLifecycle()
    val owner = LocalLifecycleOwner.current
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    var session by remember(launch) { mutableStateOf<NativeRdpSession?>(null) }
    var user by remember(launch) { mutableStateOf(launch.username) }
    var domain by remember(launch) { mutableStateOf(launch.domain) }
    var password by remember(launch) { mutableStateOf("") }
    var failed by remember(launch) { mutableStateOf(false) }
    fun close() { password = ""; NodeRdpLaunch.dismiss(launch) }
    DisposableEffect(launch, owner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) { password = ""; launch.close() }
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer); password = ""; launch.close() }
    }
    if (session != null) { RdpScreen(requireNotNull(session), launch.fullscreen, ::close); return }
    val fields = remember(launch) { List(3) { BringIntoViewRequester() } }
    var focusedField by remember(launch) { mutableStateOf<BringIntoViewRequester?>(null) }
    val imeBottom = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(focusedField, imeBottom) {
        if (imeBottom > 0) focusedField?.bringIntoView()
    }
    fun fieldModifier(requester: BringIntoViewRequester) = Modifier.fillMaxWidth()
        .bringIntoViewRequester(requester).onFocusChanged {
            if (it.isFocused) focusedField = requester
            else if (focusedField === requester) focusedField = null
        }
    BackHandler(onBack = ::close)
    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).safeDrawingPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.rdp_open), fontSize = 18.sp, modifier = Modifier.weight(1f))
            TextButton(stringResource(R.string.rdp_cancel), onClick = ::close, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(if (launch.host.contains(':')) "[${launch.host}]:${launch.port}" else "${launch.host}:${launch.port}")
            Text(stringResource(if (launch.dynamicDisplay) R.string.rdp_launch_dynamic_resolution
                else R.string.rdp_launch_resolution, launch.width, launch.height), fontSize = 14.sp)
            Text(stringResource(if (launch.fullscreen) R.string.rdp_start_fullscreen else R.string.rdp_start_windowed), fontSize = 14.sp)
            Text(stringResource(if (launch.adminSession) R.string.rdp_admin_session else R.string.rdp_standard_session),
                fontSize = 14.sp)
            Text(stringResource(if (launch.clipboard) R.string.rdp_manual_clipboard else R.string.rdp_disabled_clipboard),
                fontSize = 14.sp)
            Text(stringResource(when (launch.audio) {
                RdpAudioMode.LOCAL -> R.string.rdp_audio_local
                RdpAudioMode.REMOTE -> R.string.rdp_audio_remote
                RdpAudioMode.OFF -> R.string.rdp_audio_off
            }), fontSize = 14.sp)
            Text(stringResource(R.string.rdp_preview_limitations), fontSize = 14.sp)
            if (closed) Text(stringResource(R.string.rdp_launch_expired))
            else {
                TextField(user, { if (it.length <= 255) user = it }, label = stringResource(R.string.rdp_username),
                    modifier = fieldModifier(fields[0]), singleLine = true, enabled = !launch.hasSavedPassword)
                TextField(domain, { if (it.length <= 253) domain = it }, label = stringResource(R.string.rdp_domain),
                    modifier = fieldModifier(fields[1]), singleLine = true, enabled = !launch.hasSavedPassword)
                if (launch.hasSavedPassword) Text(stringResource(R.string.rdp_saved_password))
                else TextField(password, { if (it.length <= 4096) password = it },
                    label = stringResource(R.string.rdp_password), modifier = fieldModifier(fields[2]),
                    singleLine = true, visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
                if (failed) Text(stringResource(R.string.rdp_launch_invalid))
            }
        }
        TextButton(stringResource(R.string.rdp_connect), enabled = !closed, cornerRadius = 8.dp,
            modifier = Modifier.fillMaxWidth().padding(12.dp).heightIn(min = 48.dp), onClick = {
                val bytes = password.toByteArray(Charsets.UTF_8)
                password = ""
                try {
                    val connected = launch.connect(user, domain, bytes)
                    focus.clearFocus()
                    keyboard?.hide()
                    session = connected
                }
                catch (_: IllegalArgumentException) { failed = true }
                catch (_: IllegalStateException) { failed = true }
                finally { bytes.fill(0) }
            })
    }
}
