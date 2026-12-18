package com.zmide.terma

import android.content.Intent
import android.graphics.Bitmap
import android.os.SystemClock
import androidx.activity.compose.setContent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Synthetic device states exercise the production UI, not Android's hardware permission dialog. */
class UsbDevicesUiTest {
    @Test fun explicitAuthorizationStatesRemainReachableAndDoNotAutoRequest() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val owner = InstrumentationRegistry.getArguments().getString("usbFixtureId").orEmpty()
        require(owner.matches(Regex("[a-f0-9-]{36}")))
        val output = File(context.cacheDir, "usb-ui-$owner")
        check(output.mkdir())
        val platform = NativeUsbAccessTest.Platform().apply {
            attached = listOf(NativeUsbAccess.Endpoint("synthetic:1", 0x1234, 0xabcd, 1,
                "Fixture USB", NativeUsbAccess.Serial("FTDI", 2)))
        }
        val access = NativeUsbAccess(platform)
        val ui = NativeUiDriver(instrumentation)
        val closed = CountDownLatch(1)
        val activity = instrumentation.startActivitySync(
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        fun text(resource: Int) = ui.waitText(activity.getString(resource))
        fun capture(name: String) {
            SystemClock.sleep(250)
            val image = instrumentation.uiAutomation.takeScreenshot() ?: error("Screenshot unavailable")
            try { File(output, "$name.png").outputStream().use { check(image.compress(Bitmap.CompressFormat.PNG, 100, it)) } }
            finally { image.recycle() }
        }
        try {
            instrumentation.runOnMainSync {
                activity.setContent {
                    MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                        // Reserve the space used by the production application's header.
                        Box(Modifier.fillMaxSize().safeDrawingPadding().padding(top = 45.dp)) {
                            UsbDevicesScreen(closed::countDown, access)
                        }
                    }
                }
            }
            ui.assertVisible(text(R.string.usb_permission_authorize))
            ui.assertVisible(ui.waitText(activity.getString(R.string.usb_serial_recognized, "FTDI", 2)))
            assertEquals(0, platform.requests)
            capture("available")
            val recognized = platform.attached
            instrumentation.runOnMainSync {
                platform.attached = recognized.map { it.copy(serial = null) }; platform.changed()
            }
            ui.assertVisible(text(R.string.usb_serial_unrecognized))
            capture("unrecognized")
            instrumentation.runOnMainSync { platform.attached = recognized; platform.changed() }
            ui.tap(text(R.string.usb_permission_authorize))
            ui.tap(text(R.string.usb_permission_wait))
            assertEquals("A disabled request must not request twice", 1, platform.requests)
            capture("pending")
            instrumentation.runOnMainSync { platform.callback(platform.nonce) }
            ui.assertVisible(text(R.string.usb_permission_denied))
            capture("denied")
            ui.tap(text(R.string.usb_permission_authorize))
            text(R.string.usb_permission_wait)
            assertEquals(2, platform.requests)
            instrumentation.runOnMainSync { platform.allowed = true; platform.callback(platform.nonce) }
            ui.assertVisible(text(R.string.usb_permission_allowed))
            assertNull(access.state.value.pendingId)
            assertTrue(access.state.value.devices.single().permitted)
            capture("authorized")
            instrumentation.runOnMainSync {
                platform.allowed = false
                platform.attached = emptyList()
                platform.changed()
            }
            ui.assertVisible(text(R.string.usb_devices_empty))
            capture("detached")
            instrumentation.runOnMainSync { platform.failScan = true; platform.changed() }
            ui.assertVisible(text(R.string.usb_devices_failed))
            capture("failed")
            instrumentation.runOnMainSync { platform.failScan = false }
            ui.tap(text(R.string.folder_refresh))
            ui.assertVisible(text(R.string.usb_devices_empty))
            assertFalse(access.state.value.failed)
            ui.tap(text(R.string.folder_up))
            assertTrue(closed.await(3, TimeUnit.SECONDS))
        } finally {
            instrumentation.runOnMainSync { activity.finish(); access.close() }
        }
    }
}
