package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.After
import org.junit.BeforeClass
import org.junit.Test

/** Production Miuix panel, Android clipboard and independent loopback wire peer. */
class NativeRdpClipboardScreenTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private val clipboard get() = context.getSystemService(ClipboardManager::class.java)
    private fun setPhone(clip: ClipData) = instrumentation.runOnMainSync { clipboard.setPrimaryClip(clip) }
    @After fun clearSyntheticClipboard() {
        instrumentation.runOnMainSync {
            if (Build.VERSION.SDK_INT >= 28) clipboard.clearPrimaryClip()
            else clipboard.setPrimaryClip(ClipData.newPlainText("Cleared synthetic test", ""))
        }
    }
    private fun preparePhone(text: String) {
        setPhone(ClipData.newPlainText("Synthetic test", text))
        if (Build.VERSION.SDK_INT >= 33) {
            // SystemUI creates this window asynchronously; accessibility may omit
            // its title. Observe WindowManager, including a quiet creation interval.
            Thread.sleep(1000)
            eventually {
                ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation
                    .executeShellCommand("dumpsys window windows")).bufferedReader().use {
                    !it.readText().contains("ClipboardOverlay}")
                }
            }
        }
    }
    private fun phone(): String? {
        var value: String? = null
        instrumentation.runOnMainSync { value = clipboard.primaryClip?.getItemAt(0)?.text?.toString() }
        return value
    }
    private fun ready(session: NativeRdpSession) {
        RdpProtocolFixture.clipboardCommand(1)
        eventually { session.clipboardStatus().take(2) == listOf(1, 1) }
        eventually { RdpProtocolFixture.clipboardInspect()[2] == 1 }
    }
    private fun action(label: Int) {
        val bounds = Rect()
        scrollTo { it.text?.toString() == context.getString(label) && it.isEnabled }.getBoundsInScreen(bounds)
        val window = Rect()
        requireNotNull(instrumentation.uiAutomation.rootInActiveWindow).getBoundsInScreen(window)
        assertTrue("Clipboard action must be fully inside the window", !bounds.isEmpty && window.contains(bounds))
        touch(bounds.exactCenterX(), bounds.exactCenterY())
    }
    private fun panel() {
        click(context.getString(R.string.rdp_clipboard))
        try {
            eventually { find(refresh = true) {
                it.text?.toString() == context.getString(R.string.rdp_clipboard_hint) && it.isVisibleToUser
            } != null }
        } catch (failure: AssertionError) { screenshot("clipboard-open-failed"); throw failure }
    }
    private fun closePanel() {
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
        eventually { find { it.text?.toString() == context.getString(R.string.rdp_clipboard_close) } == null }
    }
    private fun received(value: String) {
        eventually { RdpProtocolFixture.clipboardInspect()[4] == 1 }
        assertArrayEquals((value + "\u0000").toByteArray(Charsets.UTF_16LE), RdpProtocolFixture.clipboardBytes())
    }

    @Test fun manualPreviewsRequireSeparateTransferActionsAndKeepViewport() {
        preparePhone("Phone 中文 😀")
        withDesktop { session, activity, view, _ ->
            ready(session)
            instrumentation.runOnMainSync { view.zoomBy(2f) }
            val mouseBefore = RdpProtocolFixture.events().toList().chunked(4).count { it[0] == 2 }
            panel()
            assertEquals(0, RdpProtocolFixture.clipboardInspect()[3])
            val before = RdpProtocolFixture.clipboardInspect()[1]
            action(R.string.rdp_clipboard_read)
            try {
                eventually { find(refresh = true) { it.text?.toString() == "Phone 中文 😀" } != null }
            } catch (failure: AssertionError) { screenshot("clipboard-read-failed"); throw failure }
            assertEquals("Reading must not offer text", before, RdpProtocolFixture.clipboardInspect()[1])
            screenshot("clipboard-phone")
            action(R.string.rdp_clipboard_offer)
            eventually { RdpProtocolFixture.clipboardInspect()[1] > before }
            RdpProtocolFixture.clipboardCommand(2)
            received("Phone 中文 😀")
            action(R.string.rdp_clipboard_request)
            eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
            RdpProtocolFixture.clipboardCommand(3, "Remote 中文 😀\r\nSecond line".toCharArray())
            eventually { session.clipboardStatus()[2] == 0 }
            // The incoming preview can be below the fold; accessibility normalizes
            // line endings even though the transfer keeps the exact text.
            scrollTo { it.text?.toString()?.replace("\r\n", "\n") == "Remote 中文 😀\nSecond line" }
            assertEquals("Receiving must not replace the phone clipboard", "Phone 中文 😀", phone())
            screenshot("clipboard-remote")
            action(R.string.rdp_clipboard_copy)
            eventually { phone() == "Remote 中文 😀\r\nSecond line" }
            instrumentation.runOnMainSync {
                assertTrue(clipboard.primaryClip!!.description.extras!!.getBoolean("android.content.extra.IS_SENSITIVE"))
            }
            click(context.getString(R.string.rdp_clipboard_close))
            eventually { find { it.text?.toString() == context.getString(R.string.rdp_clipboard_close) } == null }
            assertEquals(2f, view.viewport.snapshot()?.zoom)
            assertSame(view, nativeDesktop(activity.window.decorView))
            assertEquals(mouseBefore, RdpProtocolFixture.events().toList().chunked(4).count { it[0] == 2 })
            assertEquals("Closing must not erase explicitly copied Android text", "Remote 中文 😀\r\nSecond line", phone())
            screenshot("clipboard-closed")
        }
    }

    @Test fun unsafeAndroidItemsAreRejectedAndPreviewsReallyExpire() = withDesktop { session, _, _, _ ->
        ready(session)
        val state = RdpClipboardState(context, session)
        fun onMain(block: () -> Unit) = instrumentation.runOnMainSync(block)
        onMain { state.update() }
        for (clip in listOf(ClipData.newRawUri("URI", Uri.parse("content://invalid.test/private")),
            ClipData.newPlainText("Long", "a".repeat(32768)),
            ClipData.newPlainText("Multiple", "one").apply { addItem(ClipData.Item("two")) })) {
            setPhone(clip)
            onMain { state.readPhone() }
            assertNull(state.phone)
            assertEquals(R.string.rdp_clipboard_invalid, state.message)
        }
        setPhone(ClipData.newPlainText("Invalid", "\u0000"))
        onMain { state.readPhone(); state.send() }
        assertEquals(R.string.rdp_clipboard_invalid, state.message)
        setPhone(ClipData.newPlainText("Expires", "private preview"))
        onMain { state.readPhone(); state.request() }
        eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
        RdpProtocolFixture.clipboardCommand(3, "private remote".toCharArray())
        eventually { session.clipboardStatus()[3] == 1 }
        onMain { state.update() }
        assertEquals("private remote", state.remote)
        Thread.sleep(31_000)
        onMain { state.update(); state.copyToPhone(); state.send() }
        assertNull(state.phone)
        assertNull(state.remote)
        assertEquals("private preview", phone())
        assertEquals(0, RdpProtocolFixture.clipboardInspect()[4])
        onMain { state.clear() }
    }

    @Test fun closingPendingReceiveRejectsLateTextWithoutChangingAndroidClipboard() {
        preparePhone("keep phone")
        withDesktop { session, _, _, _ ->
            ready(session)
            panel()
            action(R.string.rdp_clipboard_request)
            eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
            closePanel()
            eventually { session.clipboardStatus()[4] == 1 }
            RdpProtocolFixture.clipboardCommand(3, "late text".toCharArray())
            Thread.sleep(200)
            assertNull(session.clipboardTake())
            click(context.getString(R.string.rdp_clipboard))
            node { it.text?.toString() == context.getString(R.string.rdp_clipboard_receive_disabled) }
            screenshot("clipboard-cancelled")
            assertEquals("keep phone", phone())
            closePanel()
        }
    }

    @Test fun backgroundStopsExchangeAndReturningDoesNotRestorePreviews() {
        preparePhone("keep after background")
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(), width = 800, height = 600)
            val activity = openSession(session)
            try {
                eventually { session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE }
                click(context.getString(R.string.rdp_certificate_accept))
                eventually { session.state.value.stage == NativeRdpSession.Stage.CONNECTED }
                ready(session)
                panel()
                action(R.string.rdp_clipboard_read)
                try {
                    eventually { find(refresh = true) { it.text?.toString() == "keep after background" } != null }
                } catch (failure: AssertionError) { screenshot("clipboard-background-read-failed"); throw failure }
                action(R.string.rdp_clipboard_request)
                eventually { RdpProtocolFixture.clipboardInspect()[3] == 1 }
                assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
                eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
                assertNull(session.clipboardTake())
                assertFalse(session.clipboardRequest())
                context.startActivity(Intent(context, RdpPreviewActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
                node { it.text?.toString() == context.getString(R.string.rdp_stopped) }
                assertNull(find { it.contentDescription?.toString() == context.getString(R.string.rdp_clipboard_phone_preview) })
                assertEquals("keep after background", phone())
                screenshot("clipboard-background")
            } finally { session.close(); finishSession(activity) }
        }
    }
}
