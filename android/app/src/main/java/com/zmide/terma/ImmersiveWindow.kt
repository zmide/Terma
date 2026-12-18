package com.zmide.terma

import android.view.Window
import android.os.Build
import android.view.View
import android.view.WindowManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/** Scoped system-bar ownership shared by native RDP and WebView custom views. */
internal class ImmersiveWindow(window: Window) : AutoCloseable {
    private val controller = WindowCompat.getInsetsController(window, window.decorView)
    @Suppress("DEPRECATION")
    private val behavior = if (Build.VERSION.SDK_INT < 30) {
        // Core 1.13's legacy getter always returns 0, even for an immersive window.
        when {
            window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY != 0 ->
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_IMMERSIVE != 0 ->
                WindowInsetsControllerCompat.BEHAVIOR_DEFAULT
            else -> 0
        }
    } else controller.systemBarsBehavior
    private val types = intArrayOf(WindowInsetsCompat.Type.statusBars(), WindowInsetsCompat.Type.navigationBars(),
        WindowInsetsCompat.Type.captionBar())
    private val insets = ViewCompat.getRootWindowInsets(window.decorView)
    // Before API 30 root insets can retain stable bar sizes after hiding them.
    // Snapshot the flags used by the compatibility controller on those systems.
    @Suppress("DEPRECATION")
    private val visible = if (Build.VERSION.SDK_INT < 30) {
        val flags = window.decorView.systemUiVisibility
        (if (flags and View.SYSTEM_UI_FLAG_FULLSCREEN == 0 &&
            window.attributes.flags and WindowManager.LayoutParams.FLAG_FULLSCREEN == 0)
            WindowInsetsCompat.Type.statusBars() else 0) or
            (if (flags and View.SYSTEM_UI_FLAG_HIDE_NAVIGATION == 0)
                WindowInsetsCompat.Type.navigationBars() else 0)
    } else types.filter { insets?.isVisible(it) != false }.fold(0) { mask, type -> mask or type }
    private var closed = false

    init {
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun close() {
        if (closed) return
        closed = true
        controller.systemBarsBehavior = behavior
        controller.show(visible)
        controller.hide(WindowInsetsCompat.Type.systemBars() and visible.inv())
    }
}
