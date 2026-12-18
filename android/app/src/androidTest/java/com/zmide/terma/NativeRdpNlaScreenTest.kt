package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Exercises production session state after real loopback CredSSP, including native cleanup. */
class NativeRdpNlaScreenTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun connect(peer: RdpProtocolFixture.Peer, password: String) =
        NativeRdpSession("127.0.0.1", peer.port, "fixture", password.toByteArray(),
            "TERMA", 800, 600)

    @Test fun acceptedCredentialsDisplayTheAuthenticatedDesktop() {
        RdpProtocolFixture.Peer(nla = true).use { peer ->
            val session = connect(peer, "password")
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                certificateActionsVisible()
                screenshot("nla-certificate")
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
                assertEquals(1, RdpProtocolFixture.inspect()[8])
                screenshot("nla-desktop", desktop = true)
            } finally { session.close(); finishSession(activity) }
        }
    }

    @Test fun rejectedCredentialsRetainAnActionableFailureAfterCleanup() {
        RdpProtocolFixture.Peer(nla = true).use { peer ->
            val session = connect(peer, "synthetic-wrong")
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
                // The final worker teardown must not replace the authentication error with a generic one.
                Thread.sleep(300)
                assertEquals("RDP_AUTHENTICATION", session.state.value.code)
                val message = node { it.text?.toString() == context.getString(R.string.rdp_authentication_failed) }
                assertTrue(message.isVisibleToUser)
                assertEquals(0, RdpProtocolFixture.inspect()[3])
                assertEquals(0, RdpProtocolFixture.inspect()[8])
                assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
                assertFalse(session.text("must-not-send"))
                screenshot("nla-rejected")
                click(context.getString(R.string.rdp_disconnect))
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
            } finally { session.close(); finishSession(activity) }
        }
    }
}
