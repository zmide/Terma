package com.zmide.terma

import android.view.InputDevice
import android.view.KeyEvent

/** The bundled server uses evdev/us. Reuse the existing Android-to-PC mapping. */
internal class X11HardwareInput(private val send: (Int) -> Boolean) {
    private val held = linkedSetOf<Int>()

    fun key(event: KeyEvent): Boolean {
        if (!event.isFromSource(InputDevice.SOURCE_KEYBOARD) ||
            event.flags and KeyEvent.FLAG_SOFT_KEYBOARD != 0) return false
        val code = RdpHardwareInput.scanCode(event.keyCode)?.let(::xKeyCode) ?: return false
        when (event.action) {
            KeyEvent.ACTION_DOWN -> {
                if (event.isCanceled) { release(); return true }
                // The X server owns auto-repeat. A stale Android repeat cannot re-press a key.
                if (event.repeatCount > 0 || code in held) return true
                if (send(code)) held.add(code) else release()
            }
            KeyEvent.ACTION_UP -> if (held.remove(code)) send(-code)
            else -> return false
        }
        return true
    }

    fun release() {
        for (code in held.toList().asReversed()) send(-code)
        held.clear()
    }

    fun command(scanCodes: IntArray): Boolean {
        val codes = scanCodes.map { xKeyCode(it) ?: return false }
        if (codes.size !in 1..3 || codes.distinct().size != codes.size) return false
        release()
        var result = true
        try {
            for (code in codes) {
                if (!send(code)) { result = false; break }
                held.add(code)
            }
        } finally {
            for (code in held.toList().asReversed()) if (!send(-code)) result = false
            held.clear()
        }
        return result
    }

    companion object {
        /** Extended set-1 scan codes differ from Linux evdev codes; X adds eight. */
        fun xKeyCode(scanCode: Int): Int? {
            val evdev = when (scanCode) {
                in 1..0x58 -> scanCode
                0x11c -> 96
                0x11d -> 97
                0x135 -> 98
                0x138 -> 100
                0x147 -> 102
                0x148 -> 103
                0x149 -> 104
                0x14b -> 105
                0x14d -> 106
                0x14f -> 107
                0x150 -> 108
                0x151 -> 109
                0x152 -> 110
                0x153 -> 111
                0x15b -> 125
                0x15c -> 126
                else -> return null
            }
            return evdev + 8
        }
    }
}
