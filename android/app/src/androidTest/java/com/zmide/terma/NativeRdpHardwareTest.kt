package com.zmide.terma

import android.graphics.Rect
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Android events traverse the production SurfaceView and real TLS RDP input PDUs. Not physical OTG. */
class NativeRdpHardwareTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun key(action: Int, code: Int, repeat: Int = 0, flags: Int = 0) =
        KeyEvent(SystemClock.uptimeMillis(), SystemClock.uptimeMillis(), action, code, repeat,
            0, 0, 0, flags, InputDevice.SOURCE_KEYBOARD)
    private fun injectKey(action: Int, code: Int) {
        assertTrue(instrumentation.uiAutomation.injectInputEvent(key(action, code), true))
    }
    private fun trace() = RdpProtocolFixture.events().toList().chunked(4)
    private fun hasKey(code: Int, released: Boolean, extended: Boolean = false): Boolean =
        trace().any { it[0] == 1 && it[2] == code && (it[1] and 0x8000 != 0) == released
            && (it[1] and 0x100 != 0) == extended }
    private fun hasMouse(flags: Int): Boolean = trace().any { it[0] == 2 && it[1] == flags }
    private fun awaitInput(condition: () -> Boolean) {
        try { eventually(condition) }
        catch (failure: AssertionError) { throw AssertionError("Received RDP input: ${trace()}", failure) }
    }

    @Test fun focusHandoffCancelsHeldKeysWithoutForwardingSystemOrSoftKeys() {
        val sent = mutableListOf<List<Int>>()
        val input = RdpHardwareInput { sent.add(it.toList()); true }
        assertFalse(input.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK)))
        assertFalse(input.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_VOLUME_UP)))
        assertFalse(input.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, flags = KeyEvent.FLAG_SOFT_KEYBOARD)))
        assertTrue(input.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, repeat = 1)))
        assertTrue(sent.isEmpty())
        input.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_RIGHT))
        input.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A))
        input.release()
        input.key(key(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A))
        assertEquals(listOf(listOf(4, 0x11d, 0, 0), listOf(4, 0x1e, 0, 0),
            listOf(5, 0x11d, 0, 0), listOf(5, 0x1e, 0, 0)), sent)
        val refusedCalls = mutableListOf<List<Int>>()
        val refused = RdpHardwareInput { refusedCalls.add(it.toList()); false }
        refused.key(key(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A))
        refused.release()
        assertEquals(listOf(listOf(4, 0x1e, 0, 0)), refusedCalls)
    }

    @Test fun hardwareKeysAndFocusReleaseReachTheProtocolPeer() = withDesktop { _, _, view, _ ->
        injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT)
        injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A)
        injectKey(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A)
        injectKey(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT)
        for (code in listOf(KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_F12, KeyEvent.KEYCODE_NUMPAD_ENTER)) {
            injectKey(KeyEvent.ACTION_DOWN, code); injectKey(KeyEvent.ACTION_UP, code)
        }
        awaitInput { hasKey(0x1e, false) && hasKey(0x1e, true)
            && hasKey(0x1d, true) && hasKey(0x4b, true, true)
            && hasKey(0x58, true) && hasKey(0x1c, true, true) }
        injectKey(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SHIFT_LEFT)
        awaitInput { hasKey(0x2a, false) }
        instrumentation.runOnMainSync { view.clearFocus() }
        awaitInput { hasKey(0x2a, true) }
        screenshot("hardware-keyboard", desktop = true)
    }

    private fun mouse(action: Int, buttonState: Int, bounds: Rect, scroll: Float = 0f) {
        val properties = arrayOf(MotionEvent.PointerProperties().apply {
            id = 0; toolType = MotionEvent.TOOL_TYPE_MOUSE
        })
        val coordinates = arrayOf(MotionEvent.PointerCoords().apply {
            x = bounds.exactCenterX(); y = bounds.exactCenterY()
            setAxisValue(MotionEvent.AXIS_VSCROLL, scroll)
        })
        val event = MotionEvent.obtain(SystemClock.uptimeMillis(), SystemClock.uptimeMillis(),
            action, 1, properties, coordinates, 0, buttonState, 1f, 1f, 0, 0,
            InputDevice.SOURCE_MOUSE, 0)
        try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
        finally { event.recycle() }
    }
    private fun mouseButtonOnView(view: RdpDesktopView, action: Int, buttonState: Int, bounds: Rect) {
        val location = IntArray(2)
        instrumentation.runOnMainSync { view.getLocationOnScreen(location) }
        val properties = arrayOf(MotionEvent.PointerProperties().apply {
            id = 0; toolType = MotionEvent.TOOL_TYPE_MOUSE
        })
        val coordinates = arrayOf(MotionEvent.PointerCoords().apply {
            x = bounds.exactCenterX() - location[0]; y = bounds.exactCenterY() - location[1]
        })
        val event = MotionEvent.obtain(SystemClock.uptimeMillis(), SystemClock.uptimeMillis(),
            action, 1, properties, coordinates, 0, buttonState, 1f, 1f, 0, 0,
            InputDevice.SOURCE_MOUSE, 0)
        try { instrumentation.runOnMainSync { assertTrue(view.dispatchTouchEvent(event)) } }
        finally { event.recycle() }
    }

    @Test fun mouseButtonsWheelAndFocusReleaseReachTheProtocolPeer() = withDesktop { _, _, view, bounds ->
        for (button in listOf(MotionEvent.BUTTON_SECONDARY, MotionEvent.BUTTON_TERTIARY)) {
            mouse(MotionEvent.ACTION_DOWN, button, bounds)
            mouse(MotionEvent.ACTION_UP, 0, bounds)
        }
        // A mouse returns to hovering after its last button is released.
        mouse(MotionEvent.ACTION_HOVER_MOVE, 0, bounds)
        mouse(MotionEvent.ACTION_SCROLL, 0, bounds, 1f)
        mouse(MotionEvent.ACTION_SCROLL, 0, bounds, -1f)
        awaitInput { hasMouse(0xa000) && hasMouse(0x2000) && hasMouse(0xc000) && hasMouse(0x4000)
            && hasMouse(0x278) && hasMouse(0x388) }
        for (flags in listOf(0x278, 0x388))
            assertEquals("A wheel event must not be forwarded twice", 1,
                trace().count { it[0] == 2 && it[1] == flags })
        mouseButtonOnView(view, MotionEvent.ACTION_BUTTON_PRESS, MotionEvent.BUTTON_PRIMARY, bounds)
        awaitInput { trace().count { it[0] == 2 && it[1] == 0x9000 } >= 2 }
        instrumentation.runOnMainSync { view.clearFocus() }
        awaitInput { trace().count { it[0] == 2 && it[1] == 0x1000 } >= 2 }
        assertTrue(trace().filter { it[0] == 2 }.all { it[2] in 0..799 && it[3] in 0..599 })
        screenshot("hardware-mouse", desktop = true)
    }
}
