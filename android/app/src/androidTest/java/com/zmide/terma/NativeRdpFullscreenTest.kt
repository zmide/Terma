package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.os.Build
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test

/** Actual system bars, IME and native desktop pixels; no remote resize claims. */
class NativeRdpFullscreenTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    @Suppress("DEPRECATION")
    private fun behavior(activity: RdpPreviewActivity): Int =
        if (Build.VERSION.SDK_INT < 30) when {
            activity.window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY != 0 -> 2
            activity.window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_IMMERSIVE != 0 -> 1
            else -> 0
        } else WindowCompat.getInsetsController(activity.window, activity.window.decorView).systemBarsBehavior
    private fun bars(activity: RdpPreviewActivity, shown: Boolean) {
        if (!shown) acknowledgeImmersiveEducation()
        try {
            eventually {
                visible(activity, WindowInsetsCompat.Type.statusBars()) == shown
                    && visible(activity, WindowInsetsCompat.Type.navigationBars()) == shown
            }
        } catch (failure: AssertionError) {
            screenshot("fullscreen-bars-failed")
            throw AssertionError("System bars expected=$shown; status=" +
                "${visible(activity, WindowInsetsCompat.Type.statusBars())}; navigation=" +
                "${visible(activity, WindowInsetsCompat.Type.navigationBars())}; " +
                "flags=${activity.window.decorView.systemUiVisibility}; window=${activity.window.attributes.flags}", failure)
        }
    }
    private fun back() = assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
    private fun connected(fullscreen: Boolean = false,
        test: (NativeRdpSession, RdpPreviewActivity) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                width = 800, height = 600)
            val activity = openSession(session, fullscreen)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                bars(activity, true)
                certificateActionsVisible()
                screenshot("fullscreen-certificate")
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED
                    && RdpProtocolFixture.inspect()[3] > 0 }
                bars(activity, !fullscreen)
                test(session, activity)
            } finally { session.close(); finishSession(activity) }
        }
    }
    @Test fun connectedFullscreenKeepsPanelsKeyboardAndBackPriority() = connected(true) { session, activity ->
        screenshot("fullscreen-desktop", desktop = true)
        val header = Rect()
        val actionBounds = Rect()
        var cutoutTop = 0
        var tolerance = 0
        instrumentation.runOnMainSync {
            cutoutTop = ViewCompat.getRootWindowInsets(activity.window.decorView)
                ?.getInsets(WindowInsetsCompat.Type.displayCutout())?.top ?: 0
            // The title has 12dp vertical padding; another 4dp allows rounding.
            // A retained 24dp status inset still fails this check.
            tolerance = (16 * activity.resources.displayMetrics.density).toInt()
        }
        try {
            eventually {
                header.setEmpty()
                find(refresh = true) { it.text?.toString() == "RDP" }?.getBoundsInScreen(header)
                // Actions may flow below the title for large accessibility fonts.
                var action = find(refresh = true) {
                    it.text?.toString() == context.getString(R.string.rdp_exit_fullscreen)
                }
                while (action != null && !action.isClickable) action = action.parent
                actionBounds.setEmpty()
                action?.getBoundsInScreen(actionBounds)
                !header.isEmpty && header.top <= cutoutTop + tolerance &&
                    !actionBounds.isEmpty && !Rect.intersects(header, actionBounds)
            }
        } catch (failure: AssertionError) {
            throw AssertionError("Fullscreen header=$header; cutout=$cutoutTop; tolerance=$tolerance", failure)
        }
        click(context.getString(R.string.rdp_keys))
        node { it.text?.toString() == context.getString(R.string.rdp_keys_close) }
        back()
        eventually { find(refresh = true) { it.text?.toString() == context.getString(R.string.rdp_keys_close) } == null }
        node { it.text?.toString() == context.getString(R.string.rdp_exit_fullscreen) }
        bars(activity, false)
        click(context.getString(R.string.rdp_clipboard))
        node { it.text?.toString() == context.getString(R.string.rdp_clipboard_close) }
        back()
        eventually { find(refresh = true) { it.text?.toString() == context.getString(R.string.rdp_clipboard_close) } == null }
        bars(activity, false)
        val rectangle = Rect()
        node { it.isEditable }.getBoundsInScreen(rectangle)
        touch(rectangle.exactCenterX(), rectangle.exactCenterY())
        eventually { visible(activity, WindowInsetsCompat.Type.ime()) }
        val field = node { it.isEditable && it.isFocused }
        assertTrue(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "ui-test")
        }))
        val send = Rect()
        node { it.text?.toString() == context.getString(R.string.rdp_send) }.getBoundsInScreen(send)
        var keyboardTop = 0
        var keyboardSafeTop = 0
        instrumentation.runOnMainSync {
            val decor = activity.window.decorView
            val insets = requireNotNull(ViewCompat.getRootWindowInsets(decor))
            keyboardTop = decor.height - insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            keyboardSafeTop = insets.getInsets(WindowInsetsCompat.Type.statusBars() or
                WindowInsetsCompat.Type.displayCutout()).top
        }
        val keyboardHeader = Rect()
        eventually {
            keyboardHeader.setEmpty()
            find(refresh = true) { it.text?.toString() == "RDP" }?.getBoundsInScreen(keyboardHeader)
            !keyboardHeader.isEmpty && keyboardHeader.top >= keyboardSafeTop
        }
        assertTrue("Send must remain reachable above the IME", !send.isEmpty && send.bottom <= keyboardTop)
        screenshot("fullscreen-keyboard", desktop = true)
        click(context.getString(R.string.rdp_send))
        eventually { RdpProtocolFixture.inspect()[5] >= 14 }
        // Exercise the user's Back sequence. A programmatic hide can report
        // invisible before the IME releases its system Back callback.
        back()
        eventually { !visible(activity, WindowInsetsCompat.Type.ime()) }
        instrumentation.waitForIdleSync()
        instrumentation.uiAutomation.waitForIdle(500, 5_000)
        node { it.text?.toString() == context.getString(R.string.rdp_exit_fullscreen) }
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        back()
        bars(activity, true)
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
        assertFalse(activity.isFinishing)
        screenshot("fullscreen-windowed", desktop = true)
        click(context.getString(R.string.rdp_fullscreen))
        bars(activity, false)
        click(context.getString(R.string.rdp_exit_fullscreen))
        bars(activity, true)
        assertEquals(listOf(800L, 600L), session.frameInfo().take(2))
    }
    @Test fun backgroundRestoresBarsAndNeverReentersFullscreen() = connected { session, activity ->
        click(context.getString(R.string.rdp_fullscreen))
        bars(activity, false)
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
        eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
        context.startActivity(Intent(context, RdpPreviewActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        node { it.text?.toString() == context.getString(R.string.rdp_stopped) }
        bars(activity, true)
        assertNull(find { it.text?.toString() == context.getString(R.string.rdp_exit_fullscreen) })
        screenshot("fullscreen-background")
    }
    @Test fun remoteDisconnectRestoresBarsWithoutUserAction() = connected(true) { session, activity ->
        RdpProtocolFixture.control(0)
        eventually { session.state.value.stage in setOf(NativeRdpSession.Stage.FAILED, NativeRdpSession.Stage.STOPPED) }
        bars(activity, true)
        assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
        screenshot("fullscreen-disconnected")
    }
    @Test fun windowScopeRestoresOriginalVisibilityAndBehaviorOnce() = connected { _, activity ->
        instrumentation.runOnMainSync {
            WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                .hide(WindowInsetsCompat.Type.statusBars())
        }
        try { eventually { !visible(activity, WindowInsetsCompat.Type.statusBars()) } }
        catch (failure: AssertionError) {
            screenshot("fullscreen-status-failed")
            throw AssertionError("Status hide: flags=${activity.window.decorView.systemUiVisibility}; " +
                "window=${activity.window.attributes.flags}", failure)
        }
        assertTrue(visible(activity, WindowInsetsCompat.Type.navigationBars()))
        var scope: ImmersiveWindow? = null
        var savedBehavior = 0
        instrumentation.runOnMainSync {
            savedBehavior = behavior(activity)
            scope = ImmersiveWindow(activity.window)
            assertEquals(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE, behavior(activity))
        }
        bars(activity, false)
        instrumentation.runOnMainSync { requireNotNull(scope).close(); requireNotNull(scope).close() }
        eventually { visible(activity, WindowInsetsCompat.Type.navigationBars())
            && !visible(activity, WindowInsetsCompat.Type.statusBars()) }
        instrumentation.runOnMainSync {
            val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            assertEquals(savedBehavior, behavior(activity))
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
        bars(activity, true)
    }
}
