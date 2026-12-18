package com.zmide.terma

import android.view.KeyEvent

/** Explicit on-screen commands use the same authoritative mapping as physical keys. */
internal enum class RdpKeyCommand(val label: String, private vararg val keys: Int) {
    CTRL_ALT_DELETE("Ctrl+Alt+Del", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_ALT_LEFT, KeyEvent.KEYCODE_FORWARD_DEL),
    ALT_TAB("Alt+Tab", KeyEvent.KEYCODE_ALT_LEFT, KeyEvent.KEYCODE_TAB),
    CTRL_ESC("Ctrl+Esc", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_ESCAPE),
    CTRL_A("Ctrl+A", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_A),
    CTRL_C("Ctrl+C", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_C),
    CTRL_V("Ctrl+V", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_V),
    CTRL_X("Ctrl+X", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_X),
    CTRL_Z("Ctrl+Z", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_Z),
    CTRL_SHIFT_ESC("Ctrl+Shift+Esc", KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_SHIFT_LEFT, KeyEvent.KEYCODE_ESCAPE),
    HOME("Home", KeyEvent.KEYCODE_MOVE_HOME),
    END("End", KeyEvent.KEYCODE_MOVE_END),
    INSERT("Insert", KeyEvent.KEYCODE_INSERT),
    DELETE("Delete", KeyEvent.KEYCODE_FORWARD_DEL),
    PAGE_UP("PageUp", KeyEvent.KEYCODE_PAGE_UP),
    PAGE_DOWN("PageDown", KeyEvent.KEYCODE_PAGE_DOWN),
    F1("F1", KeyEvent.KEYCODE_F1), F2("F2", KeyEvent.KEYCODE_F2),
    F3("F3", KeyEvent.KEYCODE_F3), F4("F4", KeyEvent.KEYCODE_F4),
    F5("F5", KeyEvent.KEYCODE_F5), F6("F6", KeyEvent.KEYCODE_F6),
    F7("F7", KeyEvent.KEYCODE_F7), F8("F8", KeyEvent.KEYCODE_F8),
    F9("F9", KeyEvent.KEYCODE_F9), F10("F10", KeyEvent.KEYCODE_F10),
    F11("F11", KeyEvent.KEYCODE_F11), F12("F12", KeyEvent.KEYCODE_F12);

    fun scanCodes(): IntArray = keys.map { requireNotNull(RdpHardwareInput.scanCode(it)) }.toIntArray()
}
