package com.zmide.terma

import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme
import kotlin.math.roundToInt

/** Uses the existing Miuix host. The session is stopped on background, back or disposal. */
@Composable
internal fun RdpScreen(session: NativeRdpSession, initiallyFullscreen: Boolean = false, onClose: () -> Unit) {
    val state by session.state.collectAsStateWithLifecycle()
    val owner = LocalLifecycleOwner.current
    val context = LocalContext.current
    var fullscreen by remember(session) { mutableStateOf(initiallyFullscreen) }
    val immersive = fullscreen && state.stage == NativeRdpSession.Stage.CONNECTED
    val audio = remember(session, context) {
        if (session.audioMode == RdpAudioMode.LOCAL) RdpAudioFocus(context, session::stopForAudioFocus) else null
    }
    var text by remember { mutableStateOf("") }
    var rejected by remember { mutableStateOf(false) }
    LaunchedEffect(state.stage) {
        if (state.stage != NativeRdpSession.Stage.CONNECTED) text = ""
        if (state.stage == NativeRdpSession.Stage.STOPPED || state.stage == NativeRdpSession.Stage.FAILED)
            audio?.close()
    }
    DisposableEffect(session, owner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) { fullscreen = false; text = ""; session.stop(); audio?.close() }
        }
        owner.lifecycle.addObserver(observer)
        if (audio?.acquire() != false) session.start() else session.stopForAudioFocus()
        onDispose { owner.lifecycle.removeObserver(observer); text = ""; session.close(); audio?.close() }
    }
    fun close() { text = ""; session.stop(); onClose() }
    BackHandler(onBack = ::close)
    BackHandler(enabled = immersive) { fullscreen = false }
    val drawingInsets = remoteDisplayWindowInsets(immersive)
    BoxWithConstraints(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
        .windowInsetsPadding(drawingInsets).imePadding()) {
      // Short windows still need a visible desktop and a reachable text editor.
      // Back dismisses the IME and restores the complete quick-key/zoom toolbar.
      val compactKeyboard = compactRemoteDisplayKeyboard(maxHeight)
      Column(Modifier.fillMaxSize()) {
        FlowRow(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 8.dp)
            .then(if (compactKeyboard) Modifier.horizontalScroll(rememberScrollState()) else Modifier),
            horizontalArrangement = Arrangement.SpaceBetween) {
            Text("RDP", fontSize = 18.sp, maxLines = 1, modifier = Modifier.padding(vertical = 12.dp))
            if (state.stage == NativeRdpSession.Stage.CONNECTED)
                RdpToolButton(stringResource(if (fullscreen) R.string.rdp_exit_fullscreen else R.string.rdp_fullscreen),
                    onClick = { fullscreen = !fullscreen })
            RdpToolButton(stringResource(R.string.rdp_disconnect), onClick = ::close)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        when (state.stage) {
            NativeRdpSession.Stage.CONNECTED -> {
                var desktop by remember(session) { mutableStateOf<RdpDesktopView?>(null) }
                var zoom by remember(session) { mutableFloatStateOf(1f) }
                var keys by remember(session) { mutableStateOf(false) }
                var clipboard by remember(session) { mutableStateOf(false) }
                var viewport by remember(session) { mutableStateOf(IntSize.Zero) }
                val focus = LocalFocusManager.current
                BackHandler(enabled = keys || clipboard) { keys = false; clipboard = false }
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    AndroidView(factory = { RdpDesktopView(it, session) { scale -> zoom = scale }.also { view -> desktop = view } },
                    // Before API 31, SurfaceView clears an unbounded window hole.
                    // Keep that clear inside this view so surrounding Compose UI survives.
                    modifier = Modifier.fillMaxSize().onSizeChanged { viewport = it }
                        .then(if (Build.VERSION.SDK_INT <= 30) Modifier.clipToBounds() else Modifier)
                        .pointerInput(session) {
                        awaitPointerEventScope {
                            while (true) {
                                val event = awaitPointerEvent(PointerEventPass.Initial)
                                if (event.type == PointerEventType.Scroll) {
                                    for (change in event.changes) if (change.type == PointerType.Mouse
                                        && desktop?.scroll(change.position.x, change.position.y,
                                            -change.scrollDelta.y) == true) change.consume()
                                }
                            }
                        }
                    })
                    if (keys) RdpKeyPanel(onCommand = { command ->
                        rejected = desktop?.command(command) != true
                    }, onClose = { keys = false })
                    if (clipboard) RdpClipboardPanel(session, onClose = { clipboard = false })
                }
                if (session.dynamicDisplay) RdpDisplayStatus(session, viewport, compactKeyboard)
                if (!compactKeyboard) Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                    RdpToolButton(stringResource(R.string.rdp_keys), onClick = {
                        focus.clearFocus()
                        desktop?.clearFocus()
                        clipboard = false
                        keys = !keys
                    })
                    if (session.clipboardEnabled) RdpToolButton(stringResource(R.string.rdp_clipboard), onClick = {
                        focus.clearFocus()
                        desktop?.clearFocus()
                        keys = false
                        clipboard = !clipboard
                    })
                    val zoomOut = stringResource(R.string.rdp_zoom_out)
                    val zoomIn = stringResource(R.string.rdp_zoom_in)
                    RdpToolButton("−", onClick = { desktop?.zoomBy(.8f) }, enabled = zoom > 1f,
                        modifier = Modifier.semantics { contentDescription = zoomOut })
                    Text(stringResource(R.string.rdp_zoom_percent, (zoom * 100).roundToInt()), modifier = Modifier.padding(horizontal = 4.dp))
                    RdpToolButton("+", onClick = { desktop?.zoomBy(1.25f) }, enabled = zoom < 4f,
                        modifier = Modifier.semantics { contentDescription = zoomIn })
                    RdpToolButton(stringResource(R.string.rdp_fit), onClick = { desktop?.fit() })
                    for ((label, code) in listOf("Esc" to 0x01, "Tab" to 0x0f, "Enter" to 0x1c,
                        "⌫" to 0x0e, "↑" to 0x148, "↓" to 0x150, "←" to 0x14b, "→" to 0x14d)) {
                        RdpToolButton(label, onClick = { rejected = !session.key(code) })
                    }
                }
                RemoteTextInput(text, onChange = { text = it; rejected = false },
                    onSend = { if (session.text(text)) text = "" else rejected = true })
                if (rejected) Text(stringResource(R.string.rdp_input_rejected), modifier = Modifier.padding(8.dp))
            }
            NativeRdpSession.Stage.CERTIFICATE -> Column(Modifier.fillMaxSize().padding(16.dp)) {
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
                    Text("${session.host}:${session.port}", modifier = Modifier.padding(bottom = 12.dp))
                    Text(stringResource(R.string.rdp_certificate_title), fontSize = 18.sp)
                    Text(stringResource(R.string.rdp_certificate_hint), modifier = Modifier.padding(vertical = 12.dp))
                    Text("SHA-256\n" + state.fingerprint.chunked(2).joinToString(":"),
                        modifier = Modifier.fillMaxWidth().padding(bottom = 16.dp))
                }
                TextButton(stringResource(R.string.rdp_certificate_reject), cornerRadius = 8.dp,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    onClick = { session.confirm(state.fingerprint, false) })
                Spacer(Modifier.height(4.dp))
                TextButton(stringResource(R.string.rdp_certificate_accept), cornerRadius = 8.dp,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    onClick = { session.confirm(state.fingerprint, true) })
            }
            else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
                Text("${session.host}:${session.port}", modifier = Modifier.padding(bottom = 12.dp))
                Text(stringResource(when (state.stage) {
                    NativeRdpSession.Stage.STARTING -> R.string.rdp_connecting
                    NativeRdpSession.Stage.STOPPED -> R.string.rdp_stopped
                    else -> when (state.code) {
                        "RDP_AUTHENTICATION" -> R.string.rdp_authentication_failed
                        "RDP_AUDIO_FOCUS" -> R.string.rdp_audio_focus_lost
                        else -> R.string.rdp_failed
                    }
                }))
                if (state.stage == NativeRdpSession.Stage.STOPPED)
                    Text(stringResource(R.string.rdp_background_hint), modifier = Modifier.padding(top = 12.dp))
            }
        }
      }
    }
}
