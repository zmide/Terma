package com.zmide.terma

import android.graphics.Rect
import android.content.Intent
import android.os.SystemClock
import android.os.Build
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import android.view.MotionEvent
import android.view.InputDevice
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import java.io.File
import java.util.concurrent.TimeUnit

/** Shared native accessibility, touch and frame assertions for RDP production screens. */
abstract class NativeRdpUiTest {
    protected val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    protected val context get() = instrumentation.targetContext
    internal fun nativeDesktop(view: View): RdpDesktopView? {
        if (view is RdpDesktopView) return view
        if (view is ViewGroup) for (index in 0 until view.childCount)
            nativeDesktop(view.getChildAt(index))?.let { return it }
        return null
    }
    internal fun openSession(session: NativeRdpSession, fullscreen: Boolean = false): RdpPreviewActivity {
        instrumentation.runOnMainSync { RdpPreviewActivity.supplied = session }
        return instrumentation.startActivitySync(Intent(context, RdpPreviewActivity::class.java)
            .putExtra("fullscreen", fullscreen)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as RdpPreviewActivity
    }
    internal fun withDesktop(test: (NativeRdpSession, RdpPreviewActivity, RdpDesktopView, Rect) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                width = 800, height = 600)
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
                screenshot("desktop-ready", desktop = true)
                val bounds = Rect()
                node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
                    .getBoundsInScreen(bounds)
                touch(bounds.exactCenterX(), bounds.exactCenterY())
                var view: RdpDesktopView? = null
                instrumentation.runOnMainSync { view = nativeDesktop(activity.window.decorView) }
                assertNotNull(view)
                eventually { requireNotNull(view).hasFocus() }
                test(session, activity, requireNotNull(view), bounds)
                assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
            } finally { session.close(); finishSession(activity) }
        }
    }


    /** Acknowledge the OS's first-use coachmark by touch; never disable it globally. */
    protected fun acknowledgeImmersiveEducation() {
        repeat(30) {
            val button = find(refresh = true) {
                it.packageName?.toString() == "android" &&
                    it.text?.toString()?.equals("Got it", ignoreCase = true) == true
            }
            if (button != null) {
                val bounds = Rect()
                button.getBoundsInScreen(bounds)
                assertFalse(bounds.isEmpty)
                touch(bounds.exactCenterX(), bounds.exactCenterY())
                eventually { instrumentation.uiAutomation.rootInActiveWindow?.packageName?.toString() != "android" }
                return
            }
            Thread.sleep(100)
        }
    }
    protected fun finishSession(activity: RdpPreviewActivity) {
        instrumentation.runOnMainSync { activity.finish() }
        instrumentation.waitForIdleSync()
    }
    protected fun visible(activity: android.app.Activity, type: Int): Boolean {
        var shown = false
        instrumentation.runOnMainSync {
            val decor = activity.window.decorView
            @Suppress("DEPRECATION")
            val legacyFlag = when (type) {
                WindowInsetsCompat.Type.statusBars() -> View.SYSTEM_UI_FLAG_FULLSCREEN
                WindowInsetsCompat.Type.navigationBars() -> View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                else -> 0
            }
            @Suppress("DEPRECATION")
            shown = if (Build.VERSION.SDK_INT < 30 && legacyFlag != 0)
                decor.systemUiVisibility and legacyFlag == 0
            else ViewCompat.getRootWindowInsets(decor)?.isVisible(type) == true
        }
        return shown
    }
    protected fun eventually(condition: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
        while (!condition()) {
            assertTrue("Native RDP screen condition timed out", System.nanoTime() < until)
            Thread.sleep(50)
        }
    }
    protected fun find(refresh: Boolean = false, predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        fun visit(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
            if (node == null) return null
            if (refresh && !node.refresh()) return null
            if (predicate(node)) return node
            for (index in 0 until node.childCount) visit(node.getChild(index))?.let { return it }
            return null
        }
        return visit(instrumentation.uiAutomation.rootInActiveWindow)
    }
    protected fun node(predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        var found: AccessibilityNodeInfo? = null
        eventually { found = find(predicate = predicate); found != null }
        return requireNotNull(found)
    }
    protected fun scrollTo(predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        repeat(8) {
            // Older Android accessibility caches can retain the original, clipped
            // child list after Compose scrolls. Read the current provider tree.
            val target = find(refresh = true) { predicate(it) && it.isVisibleToUser }
            val bounds = Rect()
            target?.getBoundsInScreen(bounds)
            if (target != null && !bounds.isEmpty) {
                var ancestor = target.parent
                var contained = true
                while (ancestor != null) {
                    if (ancestor.isScrollable) {
                        val viewport = Rect()
                        ancestor.getBoundsInScreen(viewport)
                        if (!viewport.contains(bounds)) contained = false
                    }
                    ancestor = ancestor.parent
                }
                // Compose can expose a sliver of a TextField below the scrolling
                // viewport. Do not tap that sliver underneath a pinned action.
                if (contained && (!target.isEditable ||
                        bounds.height() >= 40 * context.resources.displayMetrics.density)) return target
            }
            swipeUp()
        }
        throw AssertionError("Native RDP field is not reachable")
    }
    private fun swipeUp() {
        val display = context.resources.displayMetrics
        val x = display.widthPixels / 2f
        val at = SystemClock.uptimeMillis()
        for (step in 0..10) {
            val action = when (step) { 0 -> MotionEvent.ACTION_DOWN; 10 -> MotionEvent.ACTION_UP; else -> MotionEvent.ACTION_MOVE }
            val event = MotionEvent.obtain(at, SystemClock.uptimeMillis(), action, x,
                display.heightPixels * (.75f - .045f * step), 0)
                .apply { source = InputDevice.SOURCE_TOUCHSCREEN }
            try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
            finally { event.recycle() }
            Thread.sleep(25)
        }
        Thread.sleep(200)
    }
    protected fun click(text: String) {
        instrumentation.uiAutomation.waitForIdle(100, 5000)
        repeat(5) {
            val target = find(refresh = true) { it.text?.toString() == text && it.isEnabled && it.isVisibleToUser }
            val bounds = Rect()
            target?.getBoundsInScreen(bounds)
            if (target != null && !bounds.isEmpty) {
                // IME/inset transitions can move Compose controls after accessibility
                // publishes their first bounds. Only inject once the target settles.
                Thread.sleep(150)
                val current = Rect()
                find(refresh = true) { it.text?.toString() == text && it.isEnabled && it.isVisibleToUser }
                    ?.getBoundsInScreen(current)
                if (current != bounds) return@repeat
                touch(bounds.centerX().toFloat(), bounds.centerY().toFloat())
                return
            }
            val horizontal = find(refresh = true) {
                val rectangle = Rect()
                it.getBoundsInScreen(rectangle)
                it.isScrollable && rectangle.width() > rectangle.height() * 3
            }
            if (horizontal?.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD) == true)
                Thread.sleep(200)
            else swipeUp()
        }
        val target = find(refresh = true) { it.text?.toString() == text }
        val bounds = Rect()
        target?.getBoundsInScreen(bounds)
        fail("Native RDP action is not reachable: $text; root=" +
            "${instrumentation.uiAutomation.rootInActiveWindow?.packageName}; " +
            "target=${target?.isEnabled}/${target?.isVisibleToUser}/$bounds")
    }
    protected fun certificateActionsVisible() {
        for (label in intArrayOf(R.string.rdp_certificate_reject, R.string.rdp_certificate_accept)) {
            val action = node { it.text?.toString() == context.getString(label) && it.isVisibleToUser }
            val bounds = Rect()
            val window = Rect()
            action.getBoundsInScreen(bounds)
            requireNotNull(instrumentation.uiAutomation.rootInActiveWindow).getBoundsInScreen(window)
            assertTrue("Certificate action must be fully inside the window", !bounds.isEmpty && window.contains(bounds))
        }
    }
    protected fun pointers(action: Int, coordinates: List<Pair<Float, Float>>, down: Long) {
        val properties = coordinates.indices.map { index -> MotionEvent.PointerProperties().apply {
            id = index; toolType = MotionEvent.TOOL_TYPE_FINGER
        } }.toTypedArray()
        val positions = coordinates.map { (px, py) -> MotionEvent.PointerCoords().apply {
            x = px; y = py; pressure = 1f; size = 1f
        } }.toTypedArray()
        val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action,
            coordinates.size, properties, positions, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
        try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
        finally { event.recycle() }
        Thread.sleep(35)
    }
    protected fun touch(x: Float, y: Float) {
        val at = SystemClock.uptimeMillis()
        for (action in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val event = MotionEvent.obtain(at, SystemClock.uptimeMillis(), action, x, y, 0)
                .apply { source = InputDevice.SOURCE_TOUCHSCREEN }
            try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
            finally { event.recycle() }
            if (action == MotionEvent.ACTION_DOWN) Thread.sleep(60)
        }
    }
    protected fun captureScreen(): android.graphics.Bitmap {
        var bitmap = instrumentation.uiAutomation.takeScreenshot()
        repeat(15) {
            if (bitmap == null) {
                Thread.sleep(200)
                bitmap = instrumentation.uiAutomation.takeScreenshot()
            }
        }
        return requireNotNull(bitmap) { "Android did not return a native screen capture" }
    }
    protected fun screenshot(name: String, desktop: Boolean = false) {
        Thread.sleep(350)
        var captured = captureScreen()
        fun desktopVisible(bitmap: android.graphics.Bitmap): Boolean {
            var red = 0
            var blue = 0
            val row = IntArray(bitmap.width)
            // With large fonts and the IME, Fit can reduce a 32px marker to 4px.
            // Inspect every pixel so sampling does not miss a genuinely visible corner.
            for (y in 0 until bitmap.height) {
                bitmap.getPixels(row, 0, bitmap.width, 0, y, bitmap.width, 1)
                for (x in row.indices) {
                    if (row[x] == android.graphics.Color.RED) red++
                    if (row[x] == android.graphics.Color.BLUE) blue++
                }
                if (red >= 4 && blue >= 4) return true
            }
            return red >= 4 && blue >= 4
        }
        // Native frame receipt and SurfaceFlinger presentation finish independently.
        // Wait for the actual displayed pixels, retaining the last capture on failure.
        repeat(15) {
            if (desktop && !desktopVisible(captured)) {
                captured.recycle()
                Thread.sleep(200)
                captured = captureScreen()
            }
        }
        val bitmap = captured
        try {
            val directory = File(context.cacheDir, "rdp-ui").apply { mkdirs() }
            File(directory, "$name.png").outputStream().use {
                assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
            }
            if (desktop) assertTrue("Real RDP corner bitmaps must be visible in the Android surface",
                desktopVisible(bitmap))
        } finally { bitmap.recycle() }
    }
}
