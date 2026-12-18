package com.zmide.terma

import android.os.Build
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.captionBar
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.waterfall
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner

/** Shared scoped system bars and safe drawing for native remote displays. */
@Composable
internal fun remoteDisplayWindowInsets(immersive: Boolean): WindowInsets {
    val activity = requireNotNull(LocalActivity.current)
    val owner = LocalLifecycleOwner.current
    DisposableEffect(activity, owner, immersive) {
        val bars = if (immersive) ImmersiveWindow(activity.window) else null
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) bars?.close()
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer); bars?.close() }
    }
    // Older Android reveals system bars with the IME despite its immersive flags.
    val legacyKeyboard = Build.VERSION.SDK_INT < 30 && WindowInsets.ime.getBottom(LocalDensity.current) > 0
    return if (immersive && !legacyKeyboard)
        WindowInsets.displayCutout.union(WindowInsets.waterfall).union(WindowInsets.captionBar)
    else WindowInsets.safeDrawing
}

/** Large accessibility fonts need room for the header and editor before optional controls. */
@Composable
internal fun compactRemoteDisplayKeyboard(availableHeight: Dp): Boolean {
    val density = LocalDensity.current
    return WindowInsets.ime.getBottom(density) > 0 &&
        availableHeight < 320.dp * density.fontScale.coerceAtLeast(1f)
}
