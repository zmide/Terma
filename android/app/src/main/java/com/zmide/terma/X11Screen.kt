package com.zmide.terma

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlin.math.roundToInt
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme

/** Returning to the authenticated workspace keeps the display; explicit stop revokes its SSH grant. */
@Composable
internal fun X11Screen(session: NativeX11Session, onWorkspace: () -> Unit, onStop: () -> Unit,
    title: String = "X11", readyMessage: String? = null, stopLabel: String? = null, helpMessage: String? = null,
    initiallyFullscreen: Boolean = false) {
    val state by session.state.collectAsStateWithLifecycle()
    var desktop by remember(session) { mutableStateOf<X11DesktopView?>(null) }
    var zoom by remember(session) { mutableFloatStateOf(1f) }
    var fullscreen by remember(session) { mutableStateOf(initiallyFullscreen) }
    val immersive = fullscreen && state.stage == NativeX11Session.Stage.READY
    val drawingInsets = remoteDisplayWindowInsets(immersive)
    var keys by remember(session) { mutableStateOf(false) }
    var help by remember(session) { mutableStateOf(false) }
    var rejected by remember(session) { mutableStateOf(false) }
    var text by remember(session) { mutableStateOf("") }
    val owner = LocalLifecycleOwner.current
    val focus = LocalFocusManager.current
    LaunchedEffect(state.stage) { if (state.stage != NativeX11Session.Stage.READY) text = "" }
    DisposableEffect(session, owner) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) { fullscreen = false; text = "" } }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer); text = "" }
    }
    BackHandler(onBack = { fullscreen = false; text = ""; onWorkspace() })
    BackHandler(enabled = immersive) { fullscreen = false }
    BackHandler(enabled = keys || help) { keys = false; help = false }
    BoxWithConstraints(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
        .windowInsetsPadding(drawingInsets).imePadding()) {
      // Reuse the RDP short-window policy so composition and the desktop remain reachable.
      val compactKeyboard = compactRemoteDisplayKeyboard(maxHeight)
      Column(Modifier.fillMaxSize()) {
        FlowRow(Modifier.fillMaxWidth().padding(horizontal = 8.dp)
            .then(if (compactKeyboard) Modifier.horizontalScroll(rememberScrollState()) else Modifier),
            horizontalArrangement = Arrangement.SpaceBetween) {
            Text(title, modifier = Modifier.padding(12.dp))
            if (state.stage == NativeX11Session.Stage.READY)
                RdpToolButton(stringResource(if (fullscreen) R.string.rdp_exit_fullscreen else R.string.rdp_fullscreen),
                    onClick = { fullscreen = !fullscreen })
            TextButton(stringResource(R.string.workspace), onClick = { fullscreen = false; text = ""; onWorkspace() }, cornerRadius = 8.dp)
            TextButton(stopLabel ?: stringResource(R.string.x11_stop),
                onClick = { fullscreen = false; text = ""; onStop() }, cornerRadius = 8.dp)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
        if (!compactKeyboard || state.stage != NativeX11Session.Stage.READY) Text(
            if (state.stage == NativeX11Session.Stage.READY && readyMessage != null) readyMessage else stringResource(when (state.stage) {
            NativeX11Session.Stage.STARTING -> R.string.x11_starting
            NativeX11Session.Stage.READY -> R.string.x11_ready_short
            NativeX11Session.Stage.STOPPING -> R.string.x11_stopping
            NativeX11Session.Stage.STOPPED -> R.string.x11_stopped
            NativeX11Session.Stage.FAILED -> R.string.x11_failed
        }), modifier = Modifier.padding(12.dp))
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().background(Color.Black),
            contentAlignment = Alignment.Center) {
            if (state.stage == NativeX11Session.Stage.READY) {
                val displayWidth = minOf(maxWidth, maxHeight * session.geometry.aspect)
                AndroidView(factory = { X11DesktopView(it, session) { scale -> zoom = scale }.also { view -> desktop = view } },
                    modifier = Modifier.width(displayWidth).height(displayWidth / session.geometry.aspect).clipToBounds())
            }
            if (keys) RdpKeyPanel(onCommand = { rejected = desktop?.command(it.scanCodes()) != true },
                onClose = { keys = false })
            if (help) Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
                .pointerInput(Unit) { detectTapGestures(onTap = {}) }
                .verticalScroll(rememberScrollState()).padding(12.dp)) {
                RdpToolButton(stringResource(R.string.x11_help_close), onClick = { help = false })
                Text(helpMessage ?: stringResource(R.string.x11_ready), modifier = Modifier.padding(vertical = 8.dp))
                Text(stringResource(R.string.x11_input_limit), modifier = Modifier.padding(vertical = 8.dp))
            }
        }
        if (state.stage == NativeX11Session.Stage.READY && !compactKeyboard) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                verticalAlignment = Alignment.CenterVertically) {
                val zoomOut = stringResource(R.string.rdp_zoom_out)
                val zoomIn = stringResource(R.string.rdp_zoom_in)
                RdpToolButton("−", onClick = { desktop?.zoomBy(.8f) }, enabled = zoom > 1f,
                    modifier = Modifier.semantics { contentDescription = zoomOut })
                Text(stringResource(R.string.rdp_zoom_percent, (zoom * 100).roundToInt()),
                    modifier = Modifier.padding(horizontal = 4.dp))
                RdpToolButton("+", onClick = { desktop?.zoomBy(1.25f) }, enabled = zoom < 4f,
                    modifier = Modifier.semantics { contentDescription = zoomIn })
                RdpToolButton(stringResource(R.string.rdp_fit), onClick = { desktop?.fit() })
                RdpToolButton(stringResource(R.string.rdp_keys), onClick = {
                    focus.clearFocus()
                    desktop?.clearFocus()
                    help = false
                    keys = !keys
                })
                RdpToolButton(stringResource(R.string.x11_help), onClick = {
                    focus.clearFocus()
                    desktop?.clearFocus()
                    keys = false
                    help = !help
                })
                for ((label, code) in listOf("Esc" to 0x01, "Tab" to 0x0f, "Enter" to 0x1c,
                    "⌫" to 0x0e, "↑" to 0x148, "↓" to 0x150, "←" to 0x14b, "→" to 0x14d)) {
                    RdpToolButton(label, onClick = { rejected = desktop?.command(intArrayOf(code)) != true })
                }
            }
        }
        if (state.stage == NativeX11Session.Stage.READY) RemoteTextInput(text,
            onChange = { text = it; rejected = false },
            onSend = { if (desktop?.text(text) == true) text = "" else rejected = true })
        if (rejected) Text(stringResource(R.string.rdp_input_rejected), modifier = Modifier.padding(8.dp))
      }
    }
}
