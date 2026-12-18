package com.zmide.terma

import org.junit.Assert.*
import org.junit.Test

class X11TextInputTest {
    @Test fun printableScalarsKeepSupplementaryCharactersWhole() {
        val sent = mutableListOf<Int>()
        assertTrue(X11TextInput { sent.add(it); true }.text("a中🙂"))
        assertEquals(listOf(0x61, 0x4e2d, 0x1f642), sent)
    }
    @Test fun rejectsEntireMalformedOrControlDraftBeforeSending() {
        val sent = mutableListOf<Int>()
        val input = X11TextInput { sent.add(it); true }
        for (text in listOf("", "a\u0000", "a\ud800", "\udc00", "\ud800x", "a\n", "a\t", "\u007f", "\u0085", "x".repeat(257)))
            assertFalse(input.text(text))
        assertTrue(sent.isEmpty())
    }
    @Test fun boundsCountUtf16UnitsAndAllowUnicodeEdges() {
        var count = 0
        val input = X11TextInput { count++; true }
        assertTrue(input.text("🙂".repeat(128)))
        assertEquals(128, count)
        assertFalse(input.text("🙂".repeat(128) + "a"))
        assertTrue(input.text(" \u00a0" + String(Character.toChars(0x10ffff))))
        assertEquals(131, count)
    }
    @Test fun partialSendStopsImmediatelyWithoutAutomaticRetry() {
        val sent = mutableListOf<Int>()
        assertFalse(X11TextInput { sent.add(it); sent.size < 2 }.text("abc"))
        assertEquals(listOf(97, 98), sent)
        assertNull(remoteTextCodePoints("\ud800"))
        // RDP's existing control-key text policy remains unchanged.
        assertArrayEquals(intArrayOf(10, 0x1f642), remoteTextCodePoints("\n🙂"))
    }
}
