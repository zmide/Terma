package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test

/** Production X11 Miuix screen; reuses the existing native remote-screen accessibility harness. */
class NativeX11ScreenTest : NativeRdpUiTest() {
    private fun open(session: NativeX11Session): X11PreviewActivity {
        instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = session }
        return instrumentation.startActivitySync(Intent(context, X11PreviewActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as X11PreviewActivity
    }
    private fun draft(value: String) {
        val field = node { it.isEditable }
        assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        }))
        eventually { find(refresh = true) { it.isEditable }?.text?.toString() == value }
    }
    private fun emptyDraft() = eventually { find(refresh = true) { it.isEditable }?.text?.isEmpty() == true }
    private fun contained(label: Int) {
        val action = node { it.text?.toString() == context.getString(label) && it.isVisibleToUser }
        val bounds = Rect(); val window = Rect()
        action.getBoundsInScreen(bounds)
        requireNotNull(instrumentation.uiAutomation.rootInActiveWindow).getBoundsInScreen(window)
        assertTrue("X11 text action must be fully visible", !bounds.isEmpty && window.contains(bounds))
    }
    @Test fun unicodeSendScreenReturnAndBackgroundDiscardDraft() = runBlocking {
        val session = NativeX11Session(context)
        var activity: X11PreviewActivity? = null
        try {
            session.start()
            eventually { session.active() }
            activity = open(session)
            node { it.contentDescription?.toString() == context.getString(R.string.x11_desktop) }
            draft("a中🙂")
            contained(R.string.rdp_send)
            screenshot("x11-text-draft")
            click(context.getString(R.string.rdp_send))
            emptyDraft()
            assertNull(find { it.text?.toString() == context.getString(R.string.rdp_input_rejected) })
            draft("discard-on-workspace")
            click(context.getString(R.string.workspace))
            click("X11")
            emptyDraft()
            draft("discard-on-background")
            assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
            withTimeout(25_000) { session.awaitClosed() }
            assertFalse(session.active())
            assertFalse(session.directory.exists())
        } finally {
            session.close()
            withTimeout(25_000) { session.awaitClosed() }
            instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = null; activity?.finish() }
        }
    }
    @Test fun keyboardKeepsSendReachableAndDoesNotTransmitDraftOnHelpOrKeys() = runBlocking {
        val session = NativeX11Session(context)
        var activity: X11PreviewActivity? = null
        try {
            session.start()
            eventually { session.active() }
            activity = open(session)
            val field = node { it.isEditable }
            val area = Rect(); field.getBoundsInScreen(area)
            touch(area.exactCenterX(), area.exactCenterY())
            eventually { visible(requireNotNull(activity), WindowInsetsCompat.Type.ime()) }
            draft("中".repeat(256))
            contained(R.string.rdp_send)
            screenshot("x11-text-long-keyboard")
            draft("中🙂")
            screenshot("x11-text-keyboard")
            contained(R.string.rdp_send)
            val desktop = node { it.contentDescription?.toString() == context.getString(R.string.x11_desktop) }
            val desktopBounds = Rect(); desktop.getBoundsInScreen(desktopBounds)
            assertTrue("X11 desktop remains visible above the IME", !desktopBounds.isEmpty && desktop.isVisibleToUser)
            click(context.getString(R.string.rdp_send))
            emptyDraft()
            instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
            eventually { !visible(requireNotNull(activity), WindowInsetsCompat.Type.ime()) }
            draft("keep-until-explicit-send")
            click(context.getString(R.string.x11_help))
            node { it.text?.toString() == context.getString(R.string.x11_help_close) }
            screenshot("x11-text-help")
            click(context.getString(R.string.x11_help_close))
            eventually { find(refresh = true) { it.isEditable }?.text?.toString() == "keep-until-explicit-send" }
            click(context.getString(R.string.rdp_keys))
            node { it.text?.toString() == context.getString(R.string.rdp_keys_close) }
            screenshot("x11-text-keys")
            click(context.getString(R.string.rdp_keys_close))
            click(context.getString(R.string.x11_stop))
            withTimeout(25_000) { session.awaitClosed() }
            assertFalse(session.active())
        } finally {
            session.close()
            withTimeout(25_000) { session.awaitClosed() }
            instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = null; activity?.finish() }
        }
    }
}
