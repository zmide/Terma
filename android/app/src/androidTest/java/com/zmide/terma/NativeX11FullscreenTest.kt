package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test

/** Production display and real Android window/IME lifecycle; no synthetic visibility flags. */
class NativeX11FullscreenTest : NativeRdpUiTest() {
    private fun screen(test: (NativeX11Session, X11PreviewActivity) -> Unit) = runBlocking {
        RuntimeSession.connect(context)
        val session = NativeX11Session(context)
        var activity: X11PreviewActivity? = null
        try {
            session.start()
            eventually { session.active() }
            instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = session }
            activity = instrumentation.startActivitySync(Intent(context, X11PreviewActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as X11PreviewActivity
            node { it.contentDescription?.toString() == context.getString(R.string.x11_desktop) }
            test(session, requireNotNull(activity))
        } finally {
            session.close()
            withTimeout(25_000) { session.awaitClosed() }
            instrumentation.runOnMainSync { X11PreviewActivity.suppliedSession = null; activity?.finish() }
            instrumentation.waitForIdleSync()
        }
    }
    private fun bars(activity: X11PreviewActivity, shown: Boolean) {
        if (!shown) acknowledgeImmersiveEducation()
        eventually { visible(activity, WindowInsetsCompat.Type.statusBars()) == shown &&
            visible(activity, WindowInsetsCompat.Type.navigationBars()) == shown }
    }
    private fun fullscreen(activity: X11PreviewActivity) {
        click(context.getString(R.string.rdp_fullscreen))
        node { it.text?.toString() == context.getString(R.string.rdp_exit_fullscreen) }
        bars(activity, false)
    }
    private fun back() {
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
        instrumentation.uiAutomation.waitForIdle(500, 5_000)
    }
    @Test fun panelsImeAndBackPreserveDisplayUntilWorkspaceReturn() = screen { session, activity ->
        bars(activity, true)
        fullscreen(activity)
        screenshot("x11-fullscreen")
        for ((action, close) in listOf(R.string.x11_help to R.string.x11_help_close,
            R.string.rdp_keys to R.string.rdp_keys_close)) {
            click(context.getString(action))
            node { it.text?.toString() == context.getString(close) }
            back()
            eventually { find(refresh = true) { it.text?.toString() == context.getString(close) } == null }
            bars(activity, false)
        }
        val field = node { it.isEditable }
        val area = Rect(); field.getBoundsInScreen(area)
        touch(area.exactCenterX(), area.exactCenterY())
        eventually { visible(activity, WindowInsetsCompat.Type.ime()) }
        assertTrue(node { it.isEditable }.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "ui-test")
        }))
        val send = Rect(); node { it.text?.toString() == context.getString(R.string.rdp_send) }.getBoundsInScreen(send)
        var keyboardTop = 0
        instrumentation.runOnMainSync {
            val decor = activity.window.decorView
            keyboardTop = decor.height - requireNotNull(ViewCompat.getRootWindowInsets(decor))
                .getInsets(WindowInsetsCompat.Type.ime()).bottom
        }
        assertTrue("X11 send action is above the IME", !send.isEmpty && send.bottom <= keyboardTop)
        screenshot("x11-fullscreen-keyboard")
        back()
        eventually { !visible(activity, WindowInsetsCompat.Type.ime()) }
        back()
        bars(activity, true)
        assertTrue(session.active())
        node { it.text?.toString() == context.getString(R.string.rdp_fullscreen) }
        screenshot("x11-fullscreen-windowed")
        fullscreen(activity)
        click(context.getString(R.string.workspace))
        bars(activity, true)
        assertTrue(session.active())
    }
    @Test fun workspaceAndBackgroundDoNotRestoreImmersiveMode() = screen { session, activity ->
        fullscreen(activity)
        click(context.getString(R.string.workspace))
        bars(activity, true)
        click("X11")
        node { it.text?.toString() == context.getString(R.string.rdp_fullscreen) }
        assertTrue(session.active())
        fullscreen(activity)
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
        runBlocking { withTimeout(25_000) { session.awaitClosed() } }
        assertFalse(session.directory.exists())
        context.startActivity(Intent(context, X11PreviewActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        node { it.text?.toString() == context.getString(R.string.x11_stopped) }
        bars(activity, true)
        assertNull(find { it.text?.toString() == context.getString(R.string.rdp_exit_fullscreen) })
        screenshot("x11-fullscreen-background")
    }
    @Test fun stoppingRestoresSystemBarsWithoutAnotherTap() = screen { session, activity ->
        fullscreen(activity)
        session.close()
        runBlocking { withTimeout(25_000) { session.awaitClosed() } }
        node { it.text?.toString() == context.getString(R.string.x11_stopped) }
        bars(activity, true)
        screenshot("x11-fullscreen-stopped")
    }
}
