package com.zmide.terma

import android.content.Intent
import android.graphics.Rect
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*

/** Runs against the production X server and an independently observed SSH client. */
internal class X11ViewportUi : NativeRdpUiTest() {
    private fun desktop(view: View): X11DesktopView? {
        if (view is X11DesktopView) return view
        if (view is ViewGroup) for (i in 0 until view.childCount)
            desktop(view.getChildAt(i))?.let { return it }
        return null
    }
    private fun pixels(view: X11DesktopView, bounds: Rect, acknowledged: Boolean = false): Boolean {
        val snapshot = view.viewport.snapshot() ?: return false
        val bitmap = captureScreen()
        try {
            var checked = 0
            for (fx in listOf(.15f, .35f, .55f, .75f, .85f)) for (fy in listOf(.15f, .35f, .55f, .75f, .85f)) {
                val x = ((bounds.width() * fx - snapshot.left) / snapshot.scale).toInt()
                val y = ((bounds.height() * fy - snapshot.top) / snapshot.scale).toInt()
                if (x !in 8 until (snapshot.width - 8) || y !in 8 until (snapshot.height - 8) ||
                    kotlin.math.abs(x - snapshot.width / 2) < 8 || kotlin.math.abs(y - snapshot.height / 2) < 8) continue
                val color = if (acknowledged) 0xb31ddd else intArrayOf(0xe53935, 0x43a047, 0x1e88e5, 0xfdd835)[
                    (if (y >= snapshot.height / 2) 2 else 0) + (if (x >= snapshot.width / 2) 1 else 0)]
                if (bitmap.getPixel(bounds.left + (bounds.width() * fx).toInt(),
                        bounds.top + (bounds.height() * fy).toInt()) and 0xffffff != color) return false
                checked++
            }
            return checked >= 16
        } finally { bitmap.recycle() }
    }
    private fun chrome() {
        val rectangles = listOf("X11", context.getString(R.string.workspace)).map { label ->
            label to Rect().also { area -> node { it.text?.toString() == label }.getBoundsInScreen(area) }
        }
        val bitmap = captureScreen()
        try {
            for ((label, area) in rectangles) {
                assertTrue(!area.isEmpty && Rect(0, 0, bitmap.width, bitmap.height).contains(area))
                var low = 255; var high = 0
                for (y in area.top until area.bottom) for (x in area.left until area.right) {
                    val pixel = bitmap.getPixel(x, y)
                    val light = (android.graphics.Color.red(pixel) + android.graphics.Color.green(pixel) + android.graphics.Color.blue(pixel)) / 3
                    low = minOf(low, light); high = maxOf(high, light)
                }
                assertTrue("Transformed Surface erased $label at $area: brightness $low..$high", high - low >= 80)
            }
        } finally { bitmap.recycle() }
    }
    fun verify(session: NativeX11Session) = runBlocking {
        val target = File(context.filesDir, "x11-viewport-expected")
        check(!target.exists())
        instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = session }
        val activity = instrumentation.startActivitySync(Intent(context, X11PreviewActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as X11PreviewActivity
        try {
            val bounds = Rect()
            node { it.contentDescription?.toString() == context.getString(R.string.x11_desktop) }.getBoundsInScreen(bounds)
            var found: X11DesktopView? = null
            instrumentation.runOnMainSync { found = desktop(activity.window.decorView) }
            val view = requireNotNull(found)
            eventually { pixels(view, bounds) }
            screenshot("x11-viewport-fit")
            val x = bounds.exactCenterX(); val y = bounds.exactCenterY()
            val span = minOf(bounds.width(), bounds.height()) * .3f
            val down = SystemClock.uptimeMillis()
            val initial = listOf((x - span) to y, (x + span) to y)
            pointers(MotionEvent.ACTION_DOWN, initial.take(1), down)
            pointers(MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), initial, down)
            for (step in 1..12) {
                val distance = span * (1 + step / 24f)
                pointers(MotionEvent.ACTION_MOVE, listOf((x - distance) to y, (x + distance) to y), down)
            }
            val zoomed = requireNotNull(view.viewport.snapshot())
            assertTrue("Actual pinch must zoom: $zoomed", zoomed.zoom > 1.2f && zoomed.zoom <= 1.51f)
            eventually { pixels(view, bounds) }
            screenshot("x11-viewport-zoom")
            val dx = span / 3; val dy = span / 5
            for (step in 1..8) pointers(MotionEvent.ACTION_MOVE,
                listOf((x - span * 1.5f + dx * step / 8) to (y + dy * step / 8),
                    (x + span * 1.5f + dx * step / 8) to (y + dy * step / 8)), down)
            val last = listOf((x - span * 1.5f + dx) to (y + dy), (x + span * 1.5f + dx) to (y + dy))
            pointers(MotionEvent.ACTION_POINTER_UP or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), last, down)
            pointers(MotionEvent.ACTION_UP, last.take(1), down)
            val moved = requireNotNull(view.viewport.snapshot())
            assertTrue("Pan must change the real viewport", moved.left > zoomed.left + 1 && moved.top > zoomed.top + 1)
            eventually { pixels(view, bounds) }
            screenshot("x11-viewport-pan")
            chrome()
            // The independent SSH client rejects any gesture clicks, then checks these exact coordinates.
            val localX = bounds.width() * .42f; val localY = bounds.height() * .46f
            target.writeText("${((localX - moved.left) / moved.scale).toInt()},${((localY - moved.top) / moved.scale).toInt()}")
            touch(bounds.left + localX, bounds.top + localY)
            eventually { pixels(view, bounds, acknowledged = true) }
            screenshot("x11-viewport-ack")
            val plus = node { it.contentDescription?.toString() == context.getString(R.string.rdp_zoom_in) }
            val button = Rect(); plus.getBoundsInScreen(button)
            touch(button.exactCenterX(), button.exactCenterY())
            eventually { requireNotNull(view.viewport.snapshot()).zoom > moved.zoom }
            click(context.getString(R.string.rdp_fit))
            eventually { view.viewport.snapshot()?.zoom == 1f }
            chrome()
            screenshot("x11-viewport-reset")
            assertTrue(session.active())
        } finally {
            if (target.exists()) check(target.delete())
            instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = null; activity.finish() }
            instrumentation.waitForIdleSync()
        }
    }
}
