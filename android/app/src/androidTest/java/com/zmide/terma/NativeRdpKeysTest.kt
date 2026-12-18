package com.zmide.terma

import android.graphics.Rect
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Uses the shared production SurfaceView host and the real TLS input PDU fixture. */
class NativeRdpKeysTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun keys() = RdpProtocolFixture.events().toList().chunked(4)
        .filter { it[0] == 1 }.map { listOf(it[2], if (it[1] and 0x8000 != 0) 1 else 0,
            if (it[1] and 0x100 != 0) 1 else 0) }
    private fun expected(codes: List<Int>) = (codes.map { it to false } + codes.reversed().map { it to true })
        .map { (code, up) -> listOf(code and 0xff, if (up) 1 else 0, if (code and 0x100 != 0) 1 else 0) }

    @Test fun invalidOrClosedChordsDoNotEnqueueAnyInput() {
        var closed: NativeRdpSession? = null
        withDesktop { session, _, _, _ ->
            closed = session
            val before = keys()
            for (invalid in listOf(intArrayOf(), intArrayOf(0), intArrayOf(0x80), intArrayOf(0x100),
                intArrayOf(0x200), intArrayOf(-1), intArrayOf(1, 1), intArrayOf(1, 2, 3, 4)))
                assertFalse(session.keys(*invalid))
            assertEquals(before, keys())
            assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
            assertTrue(session.command(RdpKeyCommand.F1))
            eventually { keys().size == before.size + 2 }
        }
        assertFalse(requireNotNull(closed).command(RdpKeyCommand.CTRL_ALT_DELETE))
    }

    @Test fun everyPresetReachesPeerWithOrderedModifierReleases() = withDesktop { _, _, view, _ ->
        val received = mutableListOf<List<Int>>()
        received.addAll(keys())
        for (command in RdpKeyCommand.entries) {
            assertTrue(view.command(command))
            received.addAll(expected(command.scanCodes().toList()))
        }
        eventually { keys().size >= received.size }
        assertEquals(received, keys())
        // Explicit independent protocol expectations prevent a shared mapping bug hiding in the test.
        assertEquals(listOf(listOf(0x1d, 0, 0), listOf(0x38, 0, 0), listOf(0x53, 0, 1),
            listOf(0x53, 1, 1), listOf(0x38, 1, 0), listOf(0x1d, 1, 0)),
            expected(RdpKeyCommand.CTRL_ALT_DELETE.scanCodes().toList()))
        assertEquals(0x57, RdpKeyCommand.F11.scanCodes().single())
        assertEquals(0x58, RdpKeyCommand.F12.scanCodes().single())
        assertEquals(0x149, RdpKeyCommand.PAGE_UP.scanCodes().single())
    }

    @Test fun keyPanelIsReachableReleasesHeldKeysAndKeepsViewport() = withDesktop { _, activity, view, _ ->
        instrumentation.runOnMainSync {
            view.zoomBy(2f)
            val key = KeyEvent(SystemClock.uptimeMillis(), SystemClock.uptimeMillis(),
                KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SHIFT_LEFT, 0, 0, 0, 0, 0, InputDevice.SOURCE_KEYBOARD)
            assertTrue(view.dispatchKeyEvent(key))
        }
        eventually { keys().contains(listOf(0x2a, 0, 0)) }
        click(context.getString(R.string.rdp_keys))
        eventually { keys().contains(listOf(0x2a, 1, 0)) }
        node { it.text?.toString() == context.getString(R.string.rdp_keys_hint) && it.isVisibleToUser }
        val before = keys().toMutableList()
        val mouseCount = RdpProtocolFixture.events().toList().chunked(4).count { it[0] == 2 }
        screenshot("keys-panel")
        for (command in listOf(RdpKeyCommand.CTRL_ALT_DELETE, RdpKeyCommand.CTRL_V, RdpKeyCommand.F12)) {
            val target = try { scrollTo { it.text?.toString() == command.label } }
            catch (error: AssertionError) {
                screenshot("keys-unreachable-${command.name}")
                throw AssertionError("RDP key is not reachable: ${command.label}", error)
            }
            val bounds = Rect()
            val window = Rect()
            target.getBoundsInScreen(bounds)
            requireNotNull(instrumentation.uiAutomation.rootInActiveWindow).getBoundsInScreen(window)
            assertTrue("Key must be fully inside the window", window.contains(bounds))
            touch(bounds.exactCenterX(), bounds.exactCenterY())
            before.addAll(expected(command.scanCodes().toList()))
            eventually { keys().size >= before.size }
            assertEquals(before, keys())
        }
        screenshot("keys-bottom")
        click(context.getString(R.string.rdp_keys_close))
        eventually { find { it.text?.toString() == context.getString(R.string.rdp_keys_hint) } == null }
        assertEquals("Opening a local panel must preserve zoom", 2f, view.viewport.snapshot()?.zoom)
        assertSame(view, nativeDesktop(activity.window.decorView))
        assertEquals("Panel taps must not click the remote desktop", mouseCount,
            RdpProtocolFixture.events().toList().chunked(4).count { it[0] == 2 })
        screenshot("keys-closed")
        click(context.getString(R.string.rdp_keys))
        node { it.text?.toString() == context.getString(R.string.rdp_keys_hint) && it.isVisibleToUser }
        instrumentation.uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK)
        eventually { find { it.text?.toString() == context.getString(R.string.rdp_keys_hint) } == null }
    }
}
