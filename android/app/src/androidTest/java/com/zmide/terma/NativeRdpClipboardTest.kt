package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Independent CLIPRDR wire peer. Synthetic text only; never reads the phone clipboard. */
class NativeRdpClipboardTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun withCore(test: (NativeRdpSession) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(), width = 800, height = 600)
            try {
                session.start()
                eventually {
                    check(session.state.value.stage != NativeRdpSession.Stage.FAILED) { session.state.value.code }
                    session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE
                }
                val fingerprint = InstrumentationRegistry.getArguments().getString("rdpFingerprint")!!
                assertTrue(session.confirm(fingerprint, true))
                eventually {
                    check(session.state.value.stage != NativeRdpSession.Stage.FAILED) {
                        "RDP activation failed: ${session.state.value.code}, peer=${RdpProtocolFixture.inspect().toList()}"
                    }
                    session.state.value.stage == NativeRdpSession.Stage.CONNECTED
                }
                RdpProtocolFixture.clipboardCommand(1)
                eventually {
                    check(session.state.value.stage != NativeRdpSession.Stage.FAILED) {
                        "RDP channel failed: ${RdpProtocolFixture.clipboardInspect().toList()}"
                    }
                    session.clipboardStatus().take(2) == listOf(1, 1)
                }
                eventually { RdpProtocolFixture.clipboardInspect()[2] == 1 }
                test(session)
            } finally {
                session.stop()
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
            }
        }
    }
    private fun send(session: NativeRdpSession, value: String) {
        val text = value.toCharArray()
        assertTrue(session.clipboardSend(text))
        assertTrue(text.all { it == '\u0000' })
    }
    private fun received(expected: String, count: Int) {
        eventually { RdpProtocolFixture.clipboardInspect()[4] == count }
        assertEquals(1, RdpProtocolFixture.clipboardInspect()[5])
        assertArrayEquals((expected + "\u0000").toByteArray(Charsets.UTF_16LE), RdpProtocolFixture.clipboardBytes())
    }
    @Test fun disconnectedAndMalformedTextCannotBeOffered() {
        val session = NativeRdpSession("127.0.0.1", 3389, "fixture", byteArrayOf())
        try {
            assertArrayEquals(IntArray(5), session.clipboardStatus())
            assertFalse(session.clipboardRequest())
            assertNull(session.clipboardTake())
            val text = "not shared".toCharArray()
            assertFalse(session.clipboardSend(text))
            assertTrue(text.all { it == '\u0000' })
        } finally { session.close() }
        withCore { connected ->
            for (invalid in listOf(charArrayOf('\u0000'), charArrayOf('\ud800'), charArrayOf('\udc00'), CharArray(32768) { 'a' })) {
                assertFalse(connected.clipboardSend(invalid))
                assertTrue(invalid.all { it == '\u0000' })
            }
            assertEquals(0, RdpProtocolFixture.clipboardInspect()[3])
        }
    }
    @Test fun unicodeOfferIsExplicitSingleUseAndNeverServesHtml() = withCore { session ->
        val value = "Terma 中文 😀\r\nsecond line"
        val before = RdpProtocolFixture.clipboardInspect()[1]
        send(session, value)
        eventually { RdpProtocolFixture.clipboardInspect()[1] > before }
        RdpProtocolFixture.clipboardCommand(4)
        eventually { RdpProtocolFixture.clipboardInspect()[4] == 1 }
        assertEquals(2, RdpProtocolFixture.clipboardInspect()[5])
        assertTrue(RdpProtocolFixture.clipboardBytes().isEmpty())
        RdpProtocolFixture.clipboardCommand(2)
        received(value, 2)
        RdpProtocolFixture.clipboardCommand(2)
        eventually { RdpProtocolFixture.clipboardInspect()[4] == 3 }
        assertEquals(2, RdpProtocolFixture.clipboardInspect()[5])
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }
    @Test fun maximumUnicodePayloadSurvivesRealChannelFragmentation() = withCore { session ->
        val value = "中".repeat(32765) + "😀"
        val before = RdpProtocolFixture.clipboardInspect()[1]
        send(session, value)
        eventually { RdpProtocolFixture.clipboardInspect()[1] > before }
        RdpProtocolFixture.clipboardCommand(2)
        received(value, 1)
        assertTrue(session.clipboardRequest())
        eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
        RdpProtocolFixture.clipboardCommand(3, value.toCharArray())
        eventually { session.clipboardStatus()[3] == 1 }
        val result = requireNotNull(session.clipboardTake())
        try { assertEquals(value, String(result)) } finally { result.fill('\u0000') }
        assertNull(session.clipboardTake())
    }
    @Test fun incomingTextRequiresManualRequestAndIsTakenOnlyOnce() = withCore { session ->
        assertEquals(0, RdpProtocolFixture.clipboardInspect()[3])
        RdpProtocolFixture.clipboardCommand(3, "unsolicited".toCharArray())
        Thread.sleep(200)
        assertNull(session.clipboardTake())
        assertTrue(session.clipboardRequest())
        assertFalse(session.clipboardRequest())
        eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
        val expected = "Remote 中文 😀"
        RdpProtocolFixture.clipboardCommand(3, expected.toCharArray())
        eventually { session.clipboardStatus()[3] == 1 }
        val result = requireNotNull(session.clipboardTake())
        try { assertEquals(expected, String(result)) } finally { result.fill('\u0000') }
        assertNull(session.clipboardTake())
        RdpProtocolFixture.clipboardCommand(6)
        eventually { session.clipboardStatus()[1] == 0 }
        assertFalse(session.clipboardRequest())
    }
    @Test fun emptyTextIsValidAndUnconsumedBuffersExpire() = withCore { session ->
        send(session, "")
        RdpProtocolFixture.clipboardCommand(2)
        received("", 1)
        send(session, "expires without being requested")
        assertTrue(session.clipboardRequest())
        eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
        RdpProtocolFixture.clipboardCommand(3, "expires without being copied".toCharArray())
        eventually { session.clipboardStatus()[3] == 1 }
        // Exercise the real privacy deadline, rather than changing production time.
        Thread.sleep(31_000)
        assertEquals(0, session.clipboardStatus()[3])
        assertNull(session.clipboardTake())
        RdpProtocolFixture.clipboardCommand(2)
        eventually { RdpProtocolFixture.clipboardInspect()[4] == 2 }
        assertEquals(2, RdpProtocolFixture.clipboardInspect()[5])
        assertTrue(RdpProtocolFixture.clipboardBytes().isEmpty())
    }
    @Test fun cancelledRequestRejectsLateResponseAndSessionDoesNotInheritIt() {
        withCore { session ->
            assertTrue(session.clipboardRequest())
            eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
            session.clipboardCancel()
            assertEquals(1, session.clipboardStatus()[4])
            RdpProtocolFixture.clipboardCommand(3, "late text".toCharArray())
            Thread.sleep(200)
            assertNull(session.clipboardTake())
            assertFalse(session.clipboardRequest())
            assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        }
        withCore { session ->
            assertEquals(0, session.clipboardStatus()[4])
            assertNull(session.clipboardTake())
            assertTrue(session.clipboardRequest())
        }
    }
    @Test fun timeoutDisablesReceiveAndMalformedUtf16NeverBecomesText() {
        withCore { session ->
            assertTrue(session.clipboardRequest())
            eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
            eventually { session.clipboardStatus()[4] == 1 }
            assertFalse(session.clipboardRequest())
            RdpProtocolFixture.clipboardCommand(3, "late".toCharArray())
            Thread.sleep(200)
            assertNull(session.clipboardTake())
        }
        withCore { session ->
            assertTrue(session.clipboardRequest())
            eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
            RdpProtocolFixture.clipboardCommand(3, charArrayOf('\ud800'))
            eventually { session.clipboardStatus()[4] == 1 }
            assertNull(session.clipboardTake())
        }
    }
    @Test fun oversizedAndUnnegotiatedFileMessagesStopInsteadOfAccumulating() {
        for (command in listOf(5, 7)) withCore { session ->
            RdpProtocolFixture.clipboardCommand(command)
            eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
            assertArrayEquals(IntArray(5), session.clipboardStatus())
            assertNull(session.clipboardTake())
        }
    }
}
