package com.zmide.terma

import android.graphics.Bitmap
import android.graphics.Color
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Wire bytes are encoded independently by the instrumentation-only loopback peer. */
class NativeRdpDynamicDisplayTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun connection(dynamic: Boolean = true, body: (NativeRdpSession) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(), dynamicDisplay = dynamic)
            try {
                assertFalse(session.resize(800, 600))
                session.start()
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                assertTrue(session.confirm(requireNotNull(InstrumentationRegistry.getArguments().getString("rdpFingerprint")), true))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED && RdpProtocolFixture.inspect()[3] > 0 }
                body(session)
            } finally {
                session.stop()
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
                assertEquals(0, session.displayStatus())
                assertFalse(session.resize(800, 600))
                assertArrayEquals(longArrayOf(0,0,0), session.frameInfo())
            }
        }
    }
    private fun negotiate(session: NativeRdpSession, caps: Int = 3, omitCapabilities: Boolean = false) {
        assertEquals(1, session.displayStatus())
        assertFalse(session.resize(800, 600))
        if (!omitCapabilities) {
            RdpProtocolFixture.displayCommand(1)
            eventually { RdpProtocolFixture.displayInspect()[1] == 1 }
        }
        RdpProtocolFixture.displayCommand(2)
        eventually { RdpProtocolFixture.displayInspect()[2] > 0 }
        RdpProtocolFixture.displayCommand(caps)
    }
    @Test fun fixedModeHasNoDynamicChannelAndCannotQueueResize() = connection(false) { session ->
        assertEquals(0, RdpProtocolFixture.displayInspect()[0])
        assertEquals(0, session.displayStatus())
        assertFalse(session.resize(800, 600))
    }
    @Test fun independentPeerReceivesOnePrimaryMonitorWithBoundedGeometry() = connection { session ->
        negotiate(session)
        eventually { session.displayStatus() == 2 }
        for ((width, height) in listOf(800 to 600, 1920 to 1200, 2560 to 1440, 3840 to 2160, 2160 to 3840, 320 to 200)) {
            assertTrue(session.resize(width, height))
            eventually { RdpProtocolFixture.displayInspect().slice(4..5) == listOf(width, height) }
        }
        assertEquals(6, RdpProtocolFixture.displayInspect()[3])
        assertEquals(0, RdpProtocolFixture.displayInspect()[6])
        for ((width,height) in listOf(319 to 200, 3842 to 1200, 800 to 199, 800 to 3841, 801 to 600,
            3840 to 2161, 2161 to 3840,
            Int.MAX_VALUE to Int.MAX_VALUE)) assertFalse(session.resize(width, height))
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }
    @Test fun fragmentedCapsMissingTransportCapsUnknownPluginAndReopenRemainBounded() = connection { session ->
        negotiate(session, caps = 4, omitCapabilities = true)
        eventually { session.displayStatus() == 2 }
        RdpProtocolFixture.displayCommand(5)
        eventually { RdpProtocolFixture.displayInspect()[7] == 1 }
        assertTrue(session.resize(800, 600))
        eventually { RdpProtocolFixture.displayInspect()[3] == 1 }
        RdpProtocolFixture.displayCommand(6)
        eventually { session.displayStatus() == 1 }
        assertFalse(session.resize(640, 480))
        RdpProtocolFixture.displayCommand(2)
        eventually { RdpProtocolFixture.displayInspect()[2] == 2 }
        RdpProtocolFixture.displayCommand(3)
        eventually { session.displayStatus() == 2 }
        assertTrue(session.resize(800, 600))
        eventually { RdpProtocolFixture.displayInspect()[3] == 2 }
        assertEquals(listOf(800,600), RdpProtocolFixture.displayInspect().slice(4..5))
    }
    @Test fun latestResizeCoalescesWithoutDiscardingKeyTransitions() = connection { session ->
        negotiate(session)
        eventually { session.displayStatus() == 2 }
        for (i in 0..500) assertTrue(session.resize(320 + i * 2, 600))
        assertTrue(session.key(0x1e))
        eventually { RdpProtocolFixture.displayInspect().slice(4..5) == listOf(1320,600) }
        eventually { RdpProtocolFixture.inspect()[4] == 2 }
        assertTrue(RdpProtocolFixture.displayInspect()[3] < 20)
        assertEquals(0, RdpProtocolFixture.displayInspect()[6])
    }
    @Test fun serverAreaLimitRejectsWithoutSendingOrDisconnecting() = connection { session ->
        negotiate(session, caps = 14)
        eventually { session.displayStatus() == 2 }
        assertFalse(session.resize(320, 200))
        assertEquals(0, RdpProtocolFixture.displayInspect()[3])
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }
    @Test fun serverAcknowledgedFourKResizeReplacesFramesAndKeepsTheSessionUsable() = connection { session ->
        negotiate(session)
        eventually { session.displayStatus() == 2 }
        for ((width, height) in listOf(3840 to 2160, 2160 to 3840, 800 to 600)) {
            assertTrue(session.resize(width, height))
            eventually { RdpProtocolFixture.displayInspect().slice(4..5) == listOf(width, height) }
            RdpProtocolFixture.control(16)
            eventually { session.frameInfo().take(2) == listOf(width.toLong(), height.toLong()) }
            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            try {
                eventually {
                    session.readFrame(bitmap, 0)
                    bitmap.getPixel(1, 1) == Color.RED
                        && bitmap.getPixel(width - 2, height - 2) == Color.BLUE
                }
            } finally { bitmap.recycle() }
            eventually { session.displayStatus() == 2 }
        }
        assertFalse(session.resize(3840, 2161))
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }
    @Test fun maliciousDynamicLengthFailsBeforeAllocation() = malformed(10)
    @Test fun zeroCapabilityAreaFailsClosed() = malformed(11)
    @Test fun oversizedCapabilityPayloadFailsClosed() = malformed(12)
    @Test fun compressedPayloadOutsideTheCompiledProfileFailsClosed() = malformed(13)
    private fun malformed(command: Int) = connection { session ->
        assertEquals(1, session.displayStatus())
        RdpProtocolFixture.displayCommand(1)
        eventually { RdpProtocolFixture.displayInspect()[1] == 1 }
        RdpProtocolFixture.displayCommand(2)
        eventually { RdpProtocolFixture.displayInspect()[2] == 1 }
        RdpProtocolFixture.displayCommand(command)
        eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
        assertEquals(0, session.displayStatus())
        assertEquals(0, RdpProtocolFixture.displayInspect()[3])
    }
}
