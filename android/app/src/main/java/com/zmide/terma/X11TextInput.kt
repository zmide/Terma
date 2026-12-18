package com.zmide.terma

/** Printable composed text only; control commands continue through the existing key panel. */
internal class X11TextInput(private val send: (Int) -> Boolean) {
    fun text(value: String): Boolean {
        val points = remoteTextCodePoints(value) ?: return false
        if (points.any { it < 32 || it in 0x7f..0x9f }) return false
        for (point in points) if (!send(point)) return false
        return true
    }
}
