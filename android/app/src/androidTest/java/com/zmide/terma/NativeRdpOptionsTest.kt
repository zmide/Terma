package com.zmide.terma

import android.graphics.Bitmap
import android.graphics.Color
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Inspect settings decoded by the independent peer, not a client-side settings snapshot. */
class NativeRdpOptionsTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun connect(admin: Boolean, clipboard: Boolean, width: Int, height: Int,
        test: (NativeRdpSession) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                width = width, height = height, adminSession = admin, clipboardEnabled = clipboard)
            try {
                session.start()
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                assertTrue(session.confirm(requireNotNull(InstrumentationRegistry.getArguments()
                    .getString("rdpFingerprint")), true))
                eventually {
                    check(session.state.value.stage != NativeRdpSession.Stage.FAILED) { session.state.value.code }
                    session.state.value.stage == NativeRdpSession.Stage.CONNECTED
                        && RdpProtocolFixture.inspect()[3] > 0
                }
                assertEquals(listOf(if (admin) 1 else 0, if (clipboard) 1 else 0, width, height),
                    RdpProtocolFixture.inspect().drop(10))
                assertEquals(clipboard, session.clipboardEnabled)
                test(session)
            } finally {
                session.stop()
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
            }
        }
    }
    @Test fun disabledClipboardHasNoNegotiatedChannelOrTransferEvenWithAdminRequest() =
        connect(true, false, 320, 200) { session ->
            assertArrayEquals(IntArray(5), session.clipboardStatus())
            assertFalse(session.clipboardRequest())
            val text = "synthetic private text".toCharArray()
            assertFalse(session.clipboardSend(text))
            assertTrue(text.all { it == '\u0000' })
            assertNull(session.clipboardTake())
            session.clipboardCancel()
            assertArrayEquals(IntArray(6), RdpProtocolFixture.clipboardInspect())
            assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        }

    @Test fun standardSessionStillNegotiatesManualTextWithoutAutomaticRequest() =
        connect(false, true, 1920, 1200) { session ->
            RdpProtocolFixture.clipboardCommand(1)
            eventually { session.clipboardStatus().take(2) == listOf(1, 1) }
            assertEquals(0, RdpProtocolFixture.clipboardInspect()[3])
            assertNull(session.clipboardTake())
            assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        }

    @Test fun fixedHighResolutionFramesPreserveCornersInputBoundsAndRelease() {
        for ((width, height) in listOf(2560 to 1440, 3840 to 2160, 2160 to 3840)) {
            connect(false, false, width, height) { session ->
                val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                try {
                    eventually {
                        session.readFrame(bitmap, 0)
                        bitmap.getPixel(1, 1) == Color.RED
                            && bitmap.getPixel(width - 2, height - 2) == Color.BLUE
                    }
                    assertEquals(listOf(width.toLong(), height.toLong()), session.frameInfo().take(2))
                    assertTrue(session.input(intArrayOf(0, 0, width - 1, height - 1)))
                    eventually { RdpProtocolFixture.inspect()[6] == 1 }
                    assertEquals(listOf(width - 1, height - 1), RdpProtocolFixture.events().takeLast(2))
                    // Invalid input deliberately stops the production session to avoid held keys.
                    assertFalse(session.input(intArrayOf(0, 0, width, height)))
                    eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
                    assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
                } finally { bitmap.recycle() }
            }
        }
    }
}
