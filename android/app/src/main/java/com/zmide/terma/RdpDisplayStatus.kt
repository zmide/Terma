package com.zmide.terma

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import top.yukonga.miuix.kmp.basic.Text

/** UI scheduling only. Native code owns protocol validation, limits and frame acknowledgement. */
@Composable
internal fun RdpDisplayStatus(session: NativeRdpSession, viewport: IntSize, compact: Boolean = false) {
    var capability by remember(session) { mutableIntStateOf(1) }
    var actual by remember(session) { mutableStateOf(IntSize.Zero) }
    var requested by remember(session) { mutableStateOf<IntSize?>(null) }
    var accepted by remember(session) { mutableStateOf(true) }
    val keyboard = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    LaunchedEffect(session) {
        while (true) {
            capability = session.displayStatus()
            val frame = session.frameInfo()
            actual = IntSize(frame[0].toInt(), frame[1].toInt())
            delay(150)
        }
    }
    val target = if (viewport.width > 0 && viewport.height > 0) IntSize(
        viewport.width.coerceIn(320, 1920) and -2, viewport.height.coerceIn(200, 1200)
    ) else null
    // A stable status height prevents its own text from changing the requested desktop.
    // Freeze while IME is visible, including its animation, and debounce window/inset changes.
    LaunchedEffect(session, target, capability, keyboard) {
        if (capability != 2 || keyboard || target == null) return@LaunchedEffect
        delay(400)
        requested = target
        accepted = session.resize(target.width, target.height)
    }
    val status = when {
        keyboard -> R.string.rdp_dynamic_keyboard
        capability != 2 -> R.string.rdp_dynamic_waiting
        !accepted -> R.string.rdp_dynamic_rejected
        requested != null && requested != actual -> R.string.rdp_dynamic_pending
        else -> R.string.rdp_dynamic_active
    }
    Text(stringResource(status, actual.width, actual.height),
        modifier = Modifier.fillMaxWidth().height(if (compact) 32.dp else 56.dp)
            .padding(horizontal = 8.dp, vertical = 6.dp),
        fontSize = 12.sp, maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis)
}
