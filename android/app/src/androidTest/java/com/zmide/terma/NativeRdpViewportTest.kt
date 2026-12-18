package com.zmide.terma

import android.graphics.Rect
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Real multi-pointer events, rendered frames and TLS input PDUs; not physical touch hardware. */
class NativeRdpViewportTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    @Test fun transformsAreBoundedAndResizeDoesNotReuseOldDesktopCoordinates() {
        val viewport = RdpViewport()
        assertFalse(viewport.transform(2f, 0f, 0f))
        assertNull(viewport.layout(0, 100, 800, 600))
        val fit = requireNotNull(viewport.layout(400, 400, 800, 600))
        assertEquals(.5f, fit.scale, .0001f)
        assertEquals(50f, fit.top, .0001f)
        assertFalse(viewport.transform(Float.NaN, 1f, 1f))
        assertFalse(viewport.transform(2f, Float.POSITIVE_INFINITY, 1f))
        assertFalse(viewport.transform(2f, 1f, 1f, Float.NaN, 0f))
        assertFalse(viewport.transform(0f, 1f, 1f))
        assertEquals(fit, viewport.snapshot())
        viewport.transform(4f, 200f, 200f)
        repeat(5) { viewport.transform(4f, 200f, 200f) }
        assertEquals(4f, requireNotNull(viewport.snapshot()).zoom, 0f)
        viewport.transform(1f, 200f, 200f, Float.MAX_VALUE, -Float.MAX_VALUE)
        val moved = requireNotNull(viewport.snapshot())
        assertTrue(moved.left <= 0 && moved.left >= moved.canvasWidth - moved.width * moved.scale)
        assertTrue(moved.top <= 0 && moved.top >= moved.canvasHeight - moved.height * moved.scale)
        val resized = requireNotNull(viewport.layout(500, 200, 800, 600))
        assertEquals(4f, resized.zoom, 0f)
        val newDesktop = requireNotNull(viewport.layout(500, 200, 640, 480))
        assertEquals(1f, newDesktop.zoom, 0f)
        viewport.transform(2f, 250f, 100f)
        viewport.reset()
        assertEquals(newDesktop, viewport.snapshot())
        viewport.clear()
        assertNull(viewport.snapshot())
    }

    private fun connected(test: (NativeRdpSession, RdpDesktopView, Rect) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                width = 800, height = 600)
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
                screenshot("viewport-ready", desktop = true)
                chromeVisible()
                var view: RdpDesktopView? = null
                instrumentation.runOnMainSync { view = nativeDesktop(activity.window.decorView) }
                assertNotNull(view)
                eventually { requireNotNull(view).viewport.snapshot() != null }
                val bounds = Rect()
                node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
                    .getBoundsInScreen(bounds)
                test(session, requireNotNull(view), bounds)
            } finally { session.close(); finishSession(activity) }
        }
    }

    /** A SurfaceView hole can erase Compose pixels while accessibility still finds the text. */
    private fun chromeVisible() {
        val rectangles = listOf("RDP", context.getString(R.string.rdp_zoom_percent, 100)).map { label ->
            Rect().also { bounds -> node { it.text?.toString() == label }.getBoundsInScreen(bounds) }
        }
        val bitmap = captureScreen()
        try {
            for (bounds in rectangles) {
                assertTrue("RDP chrome must be on screen", !bounds.isEmpty
                    && Rect(0, 0, bitmap.width, bitmap.height).contains(bounds))
                var darkest = 255
                var lightest = 0
                for (y in bounds.top until bounds.bottom) for (x in bounds.left until bounds.right) {
                    val pixel = bitmap.getPixel(x, y)
                    val brightness = (android.graphics.Color.red(pixel) + android.graphics.Color.green(pixel)
                        + android.graphics.Color.blue(pixel)) / 3
                    darkest = minOf(darkest, brightness)
                    lightest = maxOf(lightest, brightness)
                }
                assertTrue("RDP title and zoom text must have visible contrast: $bounds, $darkest..$lightest",
                    lightest - darkest >= 80)
            }
        } finally { bitmap.recycle() }
    }

    @Test fun pinchAndPanStayLocalThenTapUsesTransformedCoordinates() = connected { session, view, bounds ->
        val x = bounds.exactCenterX()
        val y = bounds.exactCenterY()
        // Start above Android's minimum scaling span, and keep both fingers inside
        // the surface throughout the gesture, including on the narrow phone matrix.
        val span = minOf(bounds.width(), bounds.height()) * .3f
        val at = SystemClock.uptimeMillis()
        val initial = listOf((x - span) to y, (x + span) to y)
        val before = RdpProtocolFixture.events().size
        pointers(MotionEvent.ACTION_DOWN, initial.take(1), at)
        pointers(MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), initial, at)
        for (step in 1..12) {
            val distance = span * (1 + step / 24f)
            pointers(MotionEvent.ACTION_MOVE, listOf((x - distance) to y, (x + distance) to y), at)
        }
        val enlarged = requireNotNull(view.viewport.snapshot())
        screenshot("viewport-zoom")
        // The platform discards its initial span slop before scaling begins.
        assertTrue("Pinch must enlarge the real view: $bounds, $enlarged, input=${RdpProtocolFixture.events().toList()}",
            enlarged.zoom > 1.2f && enlarged.zoom <= 1.51f)
        // Wide tablets fit by height, so only the vertical axis may overflow.
        val horizontal = enlarged.width * enlarged.scale > enlarged.canvasWidth + 1
        val panX = if (horizontal) span / 10 else 0f
        val panY = if (horizontal) 0f else span / 10
        for (step in 1..8) pointers(MotionEvent.ACTION_MOVE,
            listOf((x - span * 1.5f + step * panX / 8) to (y + step * panY / 8),
                (x + span * 1.5f + step * panX / 8) to (y + step * panY / 8)), at)
        pointers(MotionEvent.ACTION_POINTER_UP or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT),
            listOf((x - span * 1.5f + panX) to (y + panY), (x + span * 1.5f + panX) to (y + panY)), at)
        pointers(MotionEvent.ACTION_UP, listOf((x - span * 1.5f + panX) to (y + panY)), at)
        Thread.sleep(150)
        assertEquals("Two-finger gestures must not send remote clicks or movement", before, RdpProtocolFixture.events().size)
        val moved = requireNotNull(view.viewport.snapshot())
        assertTrue("Two-finger motion must pan on the overflowing axis: $enlarged -> $moved",
            if (horizontal) moved.left > enlarged.left + 1 else moved.top > enlarged.top + 1)
        screenshot("viewport-pan")
        val localX = bounds.width() * .42f
        val localY = bounds.height() * .5f
        val expectedX = ((localX - moved.left) / moved.scale).toInt()
        val expectedY = ((localY - moved.top) / moved.scale).toInt()
        touch(bounds.left + localX, bounds.top + localY)
        eventually {
            val mouse = RdpProtocolFixture.events().toList().chunked(4).filter { it[0] == 2 }
            mouse.any { it[1] == 0x9000 } && mouse.any { it[1] == 0x1000 }
        }
        val mouse = RdpProtocolFixture.events().toList().chunked(4).filter { it[0] == 2 }
        assertEquals(1, mouse.count { it[1] == 0x9000 })
        assertEquals(1, mouse.count { it[1] == 0x1000 })
        assertTrue(mouse.all { kotlin.math.abs(it[2] - expectedX) <= 2 && kotlin.math.abs(it[3] - expectedY) <= 2 })
        assertTrue(mouse.all { it[2] in 0..799 && it[3] in 0..599 })
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }

    @Test fun zoomControlsFitAndServerResizeKeepAUsableDesktop() = connected { _, view, _ ->
        val zoomIn = node { it.contentDescription?.toString() == context.getString(R.string.rdp_zoom_in) }
        val bounds = Rect()
        zoomIn.getBoundsInScreen(bounds)
        touch(bounds.exactCenterX(), bounds.exactCenterY())
        eventually { (view.viewport.snapshot()?.zoom ?: 1f) > 1f }
        screenshot("viewport-controls")
        click(context.getString(R.string.rdp_fit))
        eventually { view.viewport.snapshot()?.zoom == 1f }
        screenshot("viewport-fit", desktop = true)
        instrumentation.runOnMainSync { view.zoomBy(2f) }
        RdpProtocolFixture.control(2)
        eventually { view.viewport.snapshot()?.let { it.width == 640 && it.height == 480 && it.zoom == 1f } == true }
        screenshot("viewport-resized", desktop = true)
    }
}
