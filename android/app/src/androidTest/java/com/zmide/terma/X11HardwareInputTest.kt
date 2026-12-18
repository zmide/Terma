package com.zmide.terma

import android.view.InputDevice
import android.view.KeyEvent
import org.junit.Assert.*
import org.junit.Test

class X11HardwareInputTest {
    private fun event(action: Int, key: Int, repeat: Int = 0, flags: Int = 0,
        source: Int = InputDevice.SOURCE_KEYBOARD) =
        KeyEvent(1, 2, action, key, repeat, 0, 0, 0, flags, source)

    @Test fun extendedKeysUseEvdevAndEveryCommandMaps() {
        assertEquals(38, X11HardwareInput.xKeyCode(RdpHardwareInput.scanCode(KeyEvent.KEYCODE_A)!!))
        assertEquals(105, X11HardwareInput.xKeyCode(0x11d))
        assertEquals(114, X11HardwareInput.xKeyCode(0x14d))
        assertEquals(133, X11HardwareInput.xKeyCode(0x15b))
        for (command in RdpKeyCommand.entries) for (code in command.scanCodes())
            assertTrue(X11HardwareInput.xKeyCode(code) in 8..255)
        assertNull(X11HardwareInput.xKeyCode(-1))
        assertNull(X11HardwareInput.xKeyCode(0x1000))
    }
    @Test fun matchedPhysicalKeysReleaseInReverseOrder() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); true }
        assertTrue(input.key(event(0, KeyEvent.KEYCODE_SHIFT_LEFT)))
        assertTrue(input.key(event(0, KeyEvent.KEYCODE_A)))
        input.release(); input.release()
        assertEquals(listOf(50, 38, -38, -50), sent)
        input.key(event(1, KeyEvent.KEYCODE_A))
        assertEquals(4, sent.size)
    }
    @Test fun repeatCannotRepressOrDuplicateServerAutorepeat() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); true }
        input.key(event(0, KeyEvent.KEYCODE_A, repeat = 1))
        assertTrue(sent.isEmpty())
        input.key(event(0, KeyEvent.KEYCODE_A)); input.key(event(0, KeyEvent.KEYCODE_A))
        input.key(event(0, KeyEvent.KEYCODE_A, repeat = 2)); input.key(event(1, KeyEvent.KEYCODE_A))
        assertEquals(listOf(38, -38), sent)
    }
    @Test fun systemSoftAndNonKeyboardEventsRemainLocal() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); true }
        for (key in listOf(KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_HOME, KeyEvent.KEYCODE_VOLUME_UP))
            assertFalse(input.key(event(0, key)))
        assertFalse(input.key(event(0, KeyEvent.KEYCODE_A, flags = KeyEvent.FLAG_SOFT_KEYBOARD)))
        assertFalse(input.key(event(0, KeyEvent.KEYCODE_A, source = InputDevice.SOURCE_TOUCHSCREEN)))
        assertFalse(input.key(event(KeyEvent.ACTION_MULTIPLE, KeyEvent.KEYCODE_A)))
        assertTrue(sent.isEmpty())
    }
    @Test fun cancelledPressReleasesEarlierModifiers() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); true }
        input.key(event(0, KeyEvent.KEYCODE_CTRL_LEFT))
        input.key(event(0, KeyEvent.KEYCODE_A, flags = KeyEvent.FLAG_CANCELED))
        assertEquals(listOf(37, -37), sent)
    }
    @Test fun explicitCommandDoesNotInheritHeldKeys() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); true }
        input.key(event(0, KeyEvent.KEYCODE_SHIFT_LEFT))
        assertTrue(input.command(RdpKeyCommand.CTRL_C.scanCodes()))
        assertEquals(listOf(50, -50, 37, 54, -54, -37), sent)
        input.release()
        assertEquals(6, sent.size)
    }
    @Test fun partialFailureReleasesAllAcceptedKeys() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); it != 54 }
        assertFalse(input.command(RdpKeyCommand.CTRL_C.scanCodes()))
        assertEquals(listOf(37, 54, -37), sent)
        input.release()
        assertEquals(3, sent.size)
    }
    @Test fun invalidOrUnboundedCommandsHaveNoSideEffects() {
        val sent = mutableListOf<Int>()
        val input = X11HardwareInput { sent.add(it); true }
        for (codes in listOf(intArrayOf(), intArrayOf(0x1e, 0x1e), intArrayOf(0x1000),
            intArrayOf(0x1d, 0x2a, 0x38, 0x1e))) assertFalse(input.command(codes))
        assertTrue(sent.isEmpty())
    }
}
