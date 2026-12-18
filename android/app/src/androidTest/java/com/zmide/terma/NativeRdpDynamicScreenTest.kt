package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Rect
import android.view.accessibility.AccessibilityNodeInfo
import android.view.ViewGroup
import androidx.core.view.WindowInsetsCompat
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Real Compose viewport, IME, DRDYNVC requests, server reactivation and presented pixels. */
class NativeRdpDynamicScreenTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun connected(body: (NativeRdpSession, RdpPreviewActivity) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                width = 800, height = 600, dynamicDisplay = true)
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                certificateActionsVisible()
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED
                    && RdpProtocolFixture.inspect()[3] > 0 }
                body(session, activity)
            } finally { session.close(); finishSession(activity) }
        }
    }
    private fun negotiate(session: NativeRdpSession, caps: Int = 3) {
        RdpProtocolFixture.displayCommand(1)
        eventually { RdpProtocolFixture.displayInspect()[1] == 1 }
        RdpProtocolFixture.displayCommand(2)
        eventually { RdpProtocolFixture.displayInspect()[2] == 1 }
        RdpProtocolFixture.displayCommand(caps)
        eventually { session.displayStatus() == 2 }
    }
    @Test fun acknowledgementWindowAndKeyboardPreservePixelsAndInput() = connected { session, activity ->
        negotiate(session)
        eventually { RdpProtocolFixture.displayInspect()[3] > 0 }
        val first = RdpProtocolFixture.displayInspect().slice(4..5)
        assertEquals(listOf(800L, 600L), session.frameInfo().take(2))
        node { it.text?.toString() == context.getString(R.string.rdp_dynamic_pending, 800, 600) }
        screenshot("dynamic-pending", desktop = true)
        RdpProtocolFixture.control(16)
        eventually { session.frameInfo().take(2) == first.map(Int::toLong) }
        node { it.text?.toString() == context.getString(R.string.rdp_dynamic_active, first[0], first[1]) }
        screenshot("dynamic-applied", desktop = true)
        val originalHeight = activity.resources.displayMetrics.heightPixels
        instrumentation.runOnMainSync {
            activity.window.setLayout(activity.resources.displayMetrics.widthPixels, originalHeight - 220)
        }
        eventually { RdpProtocolFixture.displayInspect().slice(4..5) != first }
        val resized = RdpProtocolFixture.displayInspect().slice(4..5)
        assertEquals("Request alone must not pretend the server resized", first.map(Int::toLong), session.frameInfo().take(2))
        RdpProtocolFixture.control(16)
        eventually { session.frameInfo().take(2) == resized.map(Int::toLong) }
        screenshot("dynamic-window", desktop = true)
        val desktopBounds = Rect()
        node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
            .getBoundsInScreen(desktopBounds)
        touch(desktopBounds.exactCenterX(), desktopBounds.exactCenterY())
        eventually { RdpProtocolFixture.inspect()[6] >= 2 }
        val click = RdpProtocolFixture.events().toList().chunked(4).last { it[0] == 2 }
        assertTrue(kotlin.math.abs(click[2] - resized[0] / 2) <= 2)
        assertTrue(kotlin.math.abs(click[3] - resized[1] / 2) <= 2)
        val rectangle = Rect()
        node { it.isEditable }.getBoundsInScreen(rectangle)
        touch(rectangle.exactCenterX(), rectangle.exactCenterY())
        eventually { visible(activity, WindowInsetsCompat.Type.ime()) }
        node { it.text?.toString() == context.getString(R.string.rdp_dynamic_keyboard, resized[0], resized[1]) }
        val requests = RdpProtocolFixture.displayInspect()[3]
        Thread.sleep(900)
        assertEquals("IME must not change the remote desktop", requests, RdpProtocolFixture.displayInspect()[3])
        assertEquals(resized.map(Int::toLong), session.frameInfo().take(2))
        val keyboardDesktop = Rect()
        node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
            .getBoundsInScreen(keyboardDesktop)
        assertTrue("The short IME window must retain a usable desktop", keyboardDesktop.height() >= 48)
        screenshot("dynamic-keyboard", desktop = true)
        assertTrue(session.key(0x1e))
        eventually { RdpProtocolFixture.inspect()[4] == 2 }
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
        eventually { !visible(activity, WindowInsetsCompat.Type.ime()) }
        val targetOrientation = if (activity.resources.configuration.orientation == Configuration.ORIENTATION_PORTRAIT)
            Configuration.ORIENTATION_LANDSCAPE else Configuration.ORIENTATION_PORTRAIT
        instrumentation.runOnMainSync {
            activity.window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            activity.requestedOrientation = if (targetOrientation == Configuration.ORIENTATION_LANDSCAPE)
                ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        eventually { activity.resources.configuration.orientation == targetOrientation }
        var rotated = listOf<Int>()
        eventually {
            var expected = listOf<Int>()
            instrumentation.runOnMainSync {
                val view = requireNotNull(nativeDesktop(activity.window.decorView))
                expected = listOf(view.width.coerceIn(320,1920) and -2, view.height.coerceIn(200,1200))
            }
            rotated = RdpProtocolFixture.displayInspect().slice(4..5)
            rotated == expected && rotated != resized
        }
        RdpProtocolFixture.control(16)
        eventually { session.frameInfo().take(2) == rotated.map(Int::toLong) }
        screenshot("dynamic-rotated", desktop = true)
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        click(context.getString(R.string.rdp_disconnect))
        eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
        assertEquals(0, session.displayStatus())
    }
    @Test fun absentOrLimitedServerKeepsOriginalDesktopUsable() {
        connected { session, _ ->
            node { it.text?.toString() == context.getString(R.string.rdp_dynamic_waiting, 800, 600) }
            Thread.sleep(600)
            assertEquals(0, RdpProtocolFixture.displayInspect()[3])
            assertEquals(listOf(800L,600L), session.frameInfo().take(2))
            screenshot("dynamic-unsupported", desktop = true)
            negotiate(session, 14)
            node { it.text?.toString() == context.getString(R.string.rdp_dynamic_rejected, 800, 600) }
            assertEquals(0, RdpProtocolFixture.displayInspect()[3])
            assertEquals(listOf(800L,600L), session.frameInfo().take(2))
            screenshot("dynamic-limit", desktop = true)
            assertTrue(session.key(0x1e))
            eventually { RdpProtocolFixture.inspect()[4] == 2 }
            assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        }
    }
}
