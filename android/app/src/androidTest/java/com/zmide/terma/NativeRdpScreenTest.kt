package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Production Miuix screen and native renderer, driven through Android accessibility and touch. */
class NativeRdpScreenTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun session(port: Int): NativeRdpSession = NativeRdpSession("127.0.0.1", port,
        "fixture", byteArrayOf(), width = 800, height = 600)

    @Test fun consumedSecretsClosedSessionsAndUnicodeBoundaries() {
        val secret = byteArrayOf(1, 2, 3)
        val session = NativeRdpSession("127.0.0.1", 3389, "fixture", secret)
        assertArrayEquals(byteArrayOf(0, 0, 0), secret)
        session.close()
        session.start()
        assertEquals(NativeRdpSession.Stage.STOPPED, session.state.value.stage)
        assertFalse(session.text("\u0000"))
        assertFalse(session.text("\ud83d"))
        assertFalse(session.text("\ude00"))
        assertFalse(session.text("x".repeat(257)))
        assertFalse(session.text("中😀"))
        assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
    }
    @Test fun certificateRejectionIsVisibleAndReleasesWorker() {
        RdpProtocolFixture.Peer().use { peer ->
            val session = session(peer.port)
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                certificateActionsVisible()
                screenshot("certificate-reject")
                click(context.getString(R.string.rdp_certificate_reject))
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
                node { it.text?.toString() == context.getString(R.string.rdp_stopped) }
                assertFalse(session.confirm("0".repeat(64), true))
            } finally { session.close(); finishSession(activity) }
        }
    }
    @Test fun certificateTouchTextResizeAndBackgroundStop() {
        RdpProtocolFixture.Peer().use { peer ->
            val session = session(peer.port)
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                val expected = requireNotNull(InstrumentationRegistry.getArguments().getString("rdpFingerprint"))
                assertEquals(expected, session.state.value.fingerprint)
                assertFalse(session.confirm("0".repeat(64), true))
                certificateActionsVisible()
                screenshot("certificate")
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED && RdpProtocolFixture.inspect()[3] > 0 }
                val desktop = node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
                Thread.sleep(300)
                screenshot("desktop", desktop = true)
                val rectangle = Rect()
                desktop.getBoundsInScreen(rectangle)
                touch(rectangle.exactCenterX(), rectangle.exactCenterY())
                click("Enter")
                val field = node { it.isEditable }
                val arguments = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "中😀")
                }
                assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments))
                click(context.getString(R.string.rdp_send))
                eventually {
                    val counts = RdpProtocolFixture.inspect()
                    counts[4] >= 2 && counts[5] == 6 && counts[6] >= 3
                }
                RdpProtocolFixture.control(2)
                eventually { session.frameInfo().take(2) == listOf(640L, 480L) }
                screenshot("resized", desktop = true)
                assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
                assertFalse(session.text("must-not-send"))
                context.startActivity(Intent(context, RdpPreviewActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
                node { it.text?.toString() == context.getString(R.string.rdp_stopped) }
                screenshot("stopped")
                assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
            } finally { session.close(); finishSession(activity) }
        }
    }
    @Test fun fourKFitKeepsBothCornersAndTouchCoordinatesOnScreen() {
        for ((width, height) in listOf(3840 to 2160, 2160 to 3840)) {
            RdpProtocolFixture.Peer().use { peer ->
                val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                    width = width, height = height, clipboardEnabled = false)
                val activity = openSession(session)
                try {
                    eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                    certificateActionsVisible()
                    click(context.getString(R.string.rdp_certificate_accept))
                    eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
                    screenshot(if (width > height) "fourk-landscape" else "fourk-portrait", desktop = true)
                    val bounds = Rect()
                    node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
                        .getBoundsInScreen(bounds)
                    touch(bounds.exactCenterX(), bounds.exactCenterY())
                    eventually { RdpProtocolFixture.inspect()[6] >= 3 }
                    val point = RdpProtocolFixture.events().takeLast(2)
                    assertTrue("Fit touch must use 4K desktop coordinates", kotlin.math.abs(point[0] - width / 2) <= 16
                        && kotlin.math.abs(point[1] - height / 2) <= 16)
                    assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
                    eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
                    assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
                    assertFalse(session.input(intArrayOf(0, 0, 1, 1)))
                } finally { session.close(); finishSession(activity) }
            }
        }
    }
}
