package com.zmide.terma

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.activity.compose.setContent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.ui.Modifier
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Renders the production recovery surface. No credential or failure injection in the app. */
class StartupRecoveryUiTest {
    @Test fun transientFailureSurfaceAndRetryAction() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val activity = instrumentation.startActivitySync(
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ) as MainActivity
        val clicked = CountDownLatch(1)
        try {
            instrumentation.runOnMainSync {
                activity.setContent {
                    MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                        Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                            Startup(RuntimeState.Ready(RuntimeSession("http://127.0.0.1:1", "")),
                                WorkspaceStartupFailure.INITIALIZATION, onRetry = { clicked.countDown() })
                        }
                    }
                }
            }
            val label = context.getString(R.string.retry_workspace)
            var button: AccessibilityNodeInfo? = null
            repeat(50) {
                if (button == null) {
                    button = findText(instrumentation.uiAutomation.rootInActiveWindow, label)
                    if (button == null) Thread.sleep(100)
                }
            }
            if (button == null) {
                instrumentation.uiAutomation.takeScreenshot()?.let { image ->
                    try {
                        File(context.cacheDir, "startup-recovery-check.png").outputStream().use {
                            image.compress(Bitmap.CompressFormat.PNG, 100, it)
                        }
                    } finally { image.recycle() }
                }
                fun describe(node: AccessibilityNodeInfo, depth: Int = 0): String =
                    "${" ".repeat(depth)}${node.className} text=${node.text} description=${node.contentDescription}\n" +
                        (0 until node.childCount).mapNotNull { node.getChild(it) }
                            .joinToString("") { describe(it, depth + 1) }
                val root = instrumentation.uiAutomation.rootInActiveWindow
                File(context.cacheDir, "startup-recovery-nodes.txt").writeText(root?.let { describe(it) } ?: "No active window")
            }
            val control = checkNotNull(button) { "Retry action was not visible" }
            val bounds = android.graphics.Rect()
            control.getBoundsInScreen(bounds)
            val display = context.resources.displayMetrics
            assertTrue("Retry action is outside the logical display: $bounds",
                bounds.width() > 0 && bounds.height() > 0 &&
                    bounds.left >= 0 && bounds.top >= 0 &&
                    bounds.right <= display.widthPixels && bounds.bottom <= display.heightPixels)
            var captured: Bitmap? = null
            repeat(20) {
                if (captured == null) {
                    captured = instrumentation.uiAutomation.takeScreenshot()
                    if (captured == null) SystemClock.sleep(100)
                }
            }
            // API 26 UiAutomation cannot capture a display override larger than
            // the physical display. SurfaceFlinger screencap still captures it.
            val screenshot = captured ?: ParcelFileDescriptor.AutoCloseInputStream(
                instrumentation.uiAutomation.executeShellCommand("screencap -p")
            ).use { checkNotNull(BitmapFactory.decodeStream(it)) { "System screenshot surface was unavailable" } }
            try {
                // API 26 screencap retains physical dimensions when wm size is
                // overridden. Accessibility and injected input use logical ones.
                File(context.cacheDir, "startup-recovery-check.png").outputStream().use {
                    assertTrue(screenshot.compress(Bitmap.CompressFormat.PNG, 100, it))
                }
            } finally { screenshot.recycle() }
            assertNull(findText(instrumentation.uiAutomation.rootInActiveWindow,
                context.getString(R.string.webview_unavailable)))
            // Compose virtual nodes on API 26 are not indexed by the framework's
            // text search. Tap the actual visible control rather than a test hook.
            val downTime = SystemClock.uptimeMillis()
            for (type in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                if (type == MotionEvent.ACTION_UP) SystemClock.sleep(70)
                val event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), type,
                    bounds.exactCenterX(), bounds.exactCenterY(), 0)
                event.source = InputDevice.SOURCE_TOUCHSCREEN
                try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
                finally { event.recycle() }
            }
            assertTrue(clicked.await(3, TimeUnit.SECONDS))
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

    private fun findText(node: AccessibilityNodeInfo?, text: String): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isVisibleToUser && node.text?.toString() == text) return node
        for (index in 0 until node.childCount) {
            findText(node.getChild(index), text)?.let { return it }
        }
        return null
    }
}
