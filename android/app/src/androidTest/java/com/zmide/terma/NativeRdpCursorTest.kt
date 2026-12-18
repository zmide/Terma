package com.zmide.terma

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Real loopback pointer PDUs and production SurfaceView, without a user's desktop. */
class NativeRdpCursorTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun connect(peer: RdpProtocolFixture.Peer): NativeRdpSession {
        val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(), width = 800, height = 600)
        session.start()
        eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
        assertTrue(session.confirm(session.state.value.fingerprint, true))
        eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
        return session
    }
    private fun read(session: NativeRdpSession, bitmap: Bitmap, expected: () -> Boolean) {
        eventually { session.readFrame(bitmap, 0); expected() }
    }
    private fun command(value: Int) {
        RdpProtocolFixture.control(value)
        eventually { RdpProtocolFixture.inspect()[9] == value }
    }
    @Test fun cursorMemoryHotspotsAlphaAndClippingAreBounded() {
        assertEquals(0, RdpProtocolFixture.checkCursor())
        assertEquals("Per-format padded masks, inversion and transparency", 0, RdpProtocolFixture.checkCursorInversion())
    }
    @Test fun truncatedPointerMaskClosesSessionAndClearsPixels() {
        RdpProtocolFixture.Peer().use { peer ->
            val session = connect(peer)
            val bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
            try {
                read(session, bitmap) { bitmap.getPixel(1, 1) == Color.RED }
                command(9)
                eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
                assertEquals(listOf(0L, 0L), session.frameInfo().take(2))
                assertEquals(0L, session.readFrame(bitmap, 0))
            } finally { session.close(); bitmap.recycle() }
        }
    }
    @Test fun nativeCursorUpdatesCacheHideMoveAndZoomWithoutGhosts() {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(), width = 800, height = 600)
            val activity = openSession(session)
            val bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
                read(session, bitmap) { bitmap.getPixel(1, 1) == Color.RED }
                var view: RdpDesktopView? = null
                eventually {
                    instrumentation.runOnMainSync { view = nativeDesktop(activity.window.decorView) }
                    view != null
                }
                val desktop = requireNotNull(view)
                eventually { desktop.viewport.snapshot() != null }
                fun pixel(x: Int, y: Int, color: Int) = read(session, bitmap) { bitmap.getPixel(x, y) == color }
                fun move(x: Int, y: Int) {
                    assertTrue(session.input(intArrayOf(0, 0, x, y)))
                    eventually { RdpProtocolFixture.events().toList().chunked(4).any { it == listOf(2, 0x800, x, y) } }
                }
                fun displayed(x: Int, y: Int, color: Int) {
                    val bounds = Rect()
                    node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }.getBoundsInScreen(bounds)
                    eventually {
                        val transform = desktop.viewport.snapshot() ?: return@eventually false
                        val screen = instrumentation.uiAutomation.takeScreenshot() ?: return@eventually false
                        try {
                            val px = (bounds.left + transform.left + x * transform.scale).toInt()
                            val py = (bounds.top + transform.top + y * transform.scale).toInt()
                            px in 0 until screen.width && py in 0 until screen.height && screen.getPixel(px, py) == color
                        } finally { screen.recycle() }
                    }
                }
                command(3)
                pixel(205, 105, Color.GREEN)
                assertEquals("Transparent hotspot corner preserves the desktop", Color.WHITE, bitmap.getPixel(197, 95))
                assertEquals("Straight alpha is composited once", Color.rgb(127, 255, 127), bitmap.getPixel(213, 111))
                displayed(205, 105, Color.GREEN)
                screenshot("cursor-custom")
                move(450, 200)
                pixel(455, 205, Color.GREEN)
                assertEquals("Old pointer pixels must never enter the primary desktop", Color.WHITE, bitmap.getPixel(205, 105))
                screenshot("cursor-moved")
                command(4)
                pixel(455, 205, Color.WHITE)
                move(300, 180)
                pixel(305, 185, Color.WHITE)
                screenshot("cursor-hidden")
                command(6)
                pixel(305, 185, Color.GREEN)
                screenshot("cursor-cached")
                command(5)
                pixel(300, 180, Color.BLACK)
                screenshot("cursor-default")
                command(10)
                pixel(305, 185, Color.CYAN)
                displayed(310, 190, Color.CYAN)
                screenshot("cursor-large")
                move(400, 300)
                instrumentation.runOnMainSync { desktop.zoomBy(2f) }
                eventually { desktop.viewport.snapshot()?.zoom == 2f }
                displayed(410, 310, Color.CYAN)
                screenshot("cursor-zoom")
                instrumentation.runOnMainSync { desktop.fit() }
                command(12)
                pixel(400, 300, Color.WHITE)
                screenshot("cursor-mono")
                command(11)
                pixel(408, 308, Color.RED)
                displayed(408, 308, Color.RED)
                screenshot("cursor-color")
                command(7) // Hotspot clipping at the desktop edge.
                pixel(8, 8, Color.RED)
                command(4)
                pixel(8, 8, Color.RED) // Original red corner, after hiding the cursor.
                command(13)
                move(200, 100)
                pixel(205, 105, Color.BLACK) // Invert white.
                displayed(205, 105, Color.BLACK)
                screenshot("cursor-invert")
                move(8, 8)
                pixel(12, 12, Color.CYAN) // Invert red.
                assertEquals("Old inversion never alters the primary frame", Color.WHITE, bitmap.getPixel(205, 105))
                move(390, 290)
                pixel(395, 295, Color.WHITE) // Invert black.
                move(775, 575)
                pixel(780, 580, Color.YELLOW) // Invert blue.
                command(15) // Classic color pointer encodes the same inversion.
                pixel(780, 580, Color.YELLOW)
                command(5)
                pixel(780, 580, Color.BLUE)
                command(14) // Cached monochrome inversion survives a shape switch.
                pixel(780, 580, Color.YELLOW)
                move(390, 290)
                pixel(395, 295, Color.WHITE)
                instrumentation.runOnMainSync { desktop.zoomBy(2f) }
                eventually { desktop.viewport.snapshot()?.zoom == 2f }
                displayed(395, 295, Color.WHITE)
                screenshot("cursor-invert-zoom")
                command(4)
                pixel(395, 295, Color.BLACK)
                assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
            } finally { session.close(); finishSession(activity); bitmap.recycle() }
        }
    }
}
