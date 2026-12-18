package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo
import android.view.WindowInsets
import androidx.core.view.WindowInsetsCompat
import androidx.test.filters.SdkSuppress
import androidx.test.runner.lifecycle.ActivityLifecycleCallback
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID
import java.util.Collections

/** Real MainActivity, saved profile API, private Node binding, native confirmation and RDP peer. */
@SdkSuppress(minSdkVersion = 34)
class NativeRdpLaunchScreenTest : NativeRdpUiTest() {
    @Test fun savedProfileConfirmationDesktopAndBackgroundCancellation() {
        val api = RdpTestApi(RuntimeSession.connect(context))
        val lifecycle = Collections.synchronizedList(mutableListOf<String>())
        val observer = ActivityLifecycleCallback { activity, stage ->
            if (activity is MainActivity) lifecycle.add(stage.name)
        }
        instrumentation.runOnMainSync { ActivityLifecycleMonitorRegistry.getInstance().addLifecycleCallback(observer) }
        val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        val profile = JSONObject().put("name", "RDP UI " + UUID.randomUUID()).put("protocol", "rdp")
            .put("host", "127.0.0.1").put("username", "fixture").put("password", "synthetic-rdp-secret")
            .put("options", JSONObject().put("width", 800).put("height", 600)
                .put("admin_session", true).put("clipboard", false).put("display_mode", "fullscreen"))
        val created = api.call("/api/remote-profiles", "POST", profile)
        assertEquals(201, created.first)
        val path = "/api/remote-profiles/${created.second.getInt("id")}"
        fun open(): NodeRdpLaunch.Launch {
            try {
                eventually {
                    val response = api.call("$path/launch", "POST", JSONObject())
                    if (response.first == 409) {
                        assertEquals("android_rdp_foreground", response.second.optString("error_code"))
                        false
                    } else {
                        assertEquals(200, response.first)
                        true
                    }
                }
            } catch (failure: AssertionError) {
                screenshot("launch-workspace-failed")
                throw AssertionError("Workspace unavailable: lifecycle=$lifecycle runtime=" +
                    RuntimeService.state.value.javaClass.simpleName, failure)
            }
            node { it.text?.toString() == context.getString(R.string.rdp_open) }
            for (label in intArrayOf(R.string.rdp_cancel, R.string.rdp_connect)) {
                val bounds = Rect()
                node { it.text?.toString() == context.getString(label) && it.isVisibleToUser }.getBoundsInScreen(bounds)
                val window = Rect()
                requireNotNull(instrumentation.uiAutomation.rootInActiveWindow).getBoundsInScreen(window)
                assertTrue("Launch action must be fully visible", !bounds.isEmpty && window.contains(bounds))
            }
            val launch = requireNotNull(NodeRdpLaunch.current.value)
            node { it.text?.toString() == context.getString(if (launch.dynamicDisplay)
                R.string.rdp_launch_dynamic_resolution else R.string.rdp_launch_resolution, 800, 600) }
            node { it.text?.toString() == context.getString(if (launch.fullscreen)
                R.string.rdp_start_fullscreen else R.string.rdp_start_windowed) }
            node { it.text?.toString() == context.getString(if (launch.adminSession)
                R.string.rdp_admin_session else R.string.rdp_standard_session) }
            node { it.text?.toString() == context.getString(if (launch.clipboard)
                R.string.rdp_manual_clipboard else R.string.rdp_disabled_clipboard) }
            node { it.text?.toString() == context.getString(when (launch.audio) {
                RdpAudioMode.LOCAL -> R.string.rdp_audio_local
                RdpAudioMode.REMOTE -> R.string.rdp_audio_remote
                RdpAudioMode.OFF -> R.string.rdp_audio_off
            }) }
            return launch
        }
        try {
            RdpProtocolFixture.Peer().use { peer ->
                assertEquals(200, api.call(path, "PUT", JSONObject().put("port", peer.port)).first)
                val launch = open()
                assertFalse(launch.hasSavedPassword)
                assertTrue(launch.adminSession)
                assertFalse(launch.clipboard)
                assertTrue(launch.fullscreen)
                assertFalse(launch.dynamicDisplay)
                screenshot("launch-options")
                val password = scrollTo { it.isEditable && it.isPassword }
                screenshot("launch-password")
                val passwordBounds = Rect()
                password.getBoundsInScreen(passwordBounds)
                touch(passwordBounds.exactCenterX(), passwordBounds.exactCenterY())
                eventually { activity.window.decorView.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true }
                val arguments = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "synthetic-input")
                }
                // Opening the IME scrolls the form and replaces its accessibility nodes.
                val focusedPassword = node { it.isEditable && it.isPassword && it.isFocused }
                assertTrue(focusedPassword.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments))
                eventually {
                    val fieldBounds = Rect()
                    find { it.isEditable && it.isPassword }?.getBoundsInScreen(fieldBounds)
                    val connectBounds = Rect()
                    find { it.text?.toString() == context.getString(R.string.rdp_connect) }
                        ?.getBoundsInScreen(connectBounds)
                    val cancelBounds = Rect()
                    find { it.text?.toString() == context.getString(R.string.rdp_cancel) }
                        ?.getBoundsInScreen(cancelBounds)
                    !fieldBounds.isEmpty && !connectBounds.isEmpty && !cancelBounds.isEmpty
                        && fieldBounds.top >= cancelBounds.bottom && fieldBounds.bottom <= connectBounds.top
                }
                screenshot("launch-keyboard")
                click(context.getString(R.string.rdp_connect))
                try { certificateActionsVisible() }
                catch (failure: AssertionError) { screenshot("launch-before-certificate-failed"); throw failure }
                screenshot("launch-certificate")
                eventually { visible(activity, WindowInsetsCompat.Type.statusBars())
                    && visible(activity, WindowInsetsCompat.Type.navigationBars()) }
                click(context.getString(R.string.rdp_certificate_accept))
                try { eventually { RdpProtocolFixture.inspect()[3] > 0 } }
                catch (failure: AssertionError) {
                    screenshot("launch-connect-failed")
                    println("RDP launch lifecycle=$lifecycle closed=${launch.closed.value}")
                    throw failure
                }
                node { it.contentDescription?.toString() == context.getString(R.string.rdp_desktop) }
                if (launch.fullscreen) acknowledgeImmersiveEducation()
                val settings = RdpProtocolFixture.inspect()
                assertEquals(listOf(1, 0, 800, 600), settings.drop(10))
                assertNull(find(refresh = true) { it.text?.toString() == context.getString(R.string.rdp_clipboard) })
                screenshot("launch-desktop", desktop = true)
                eventually { !visible(activity, WindowInsetsCompat.Type.statusBars())
                    && !visible(activity, WindowInsetsCompat.Type.navigationBars()) }
                click(context.getString(R.string.rdp_disconnect))
                eventually { NodeRdpLaunch.current.value == null }
            }
            assertEquals(200, api.call(path, "PUT", JSONObject().put("options",
                JSONObject().put("allow_password_transfer", true).put("width", 800).put("height", 600))).first)
            val saved = open()
            assertTrue(saved.hasSavedPassword)
            assertFalse(saved.fullscreen)
            assertTrue(saved.dynamicDisplay)
            screenshot("launch-standard-options")
            scrollTo { it.text?.toString() == context.getString(R.string.rdp_saved_password) }
            assertNull(find { it.isPassword })
            screenshot("launch-saved")
            assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
            eventually { saved.closed.value }
            assertEquals(409, api.call("$path/launch", "POST", JSONObject()).first)
            context.startActivity(Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
            scrollTo { it.text?.toString() == context.getString(R.string.rdp_launch_expired) }
            screenshot("launch-expired")
            val connect = node { it.text?.toString() == context.getString(R.string.rdp_connect) }
            assertTrue("The connect action must be disabled, including its containing button",
                generateSequence(connect) { it.parent }.any { !it.isEnabled })
            val disabledBounds = Rect()
            connect.getBoundsInScreen(disabledBounds)
            touch(disabledBounds.exactCenterX(), disabledBounds.exactCenterY())
            assertSame(saved, NodeRdpLaunch.current.value)
            assertTrue(saved.closed.value)
            click(context.getString(R.string.rdp_cancel))
            eventually { NodeRdpLaunch.current.value == null }
        } finally {
            NodeRdpLaunch.current.value?.let(NodeRdpLaunch::dismiss)
            assertEquals(200, api.call(path, "DELETE").first)
            instrumentation.runOnMainSync { activity.finish() }
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync { ActivityLifecycleMonitorRegistry.getInstance().removeLifecycleCallback(observer) }
        }
    }
}
