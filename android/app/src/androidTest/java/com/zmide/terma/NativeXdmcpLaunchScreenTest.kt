package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test

/** Real MainActivity native consent and touch, using an internal request rather than an HTTP launch. */
class NativeXdmcpLaunchScreenTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private fun capture(name: String, required: Rect? = null) {
        SystemClock.sleep(350)
        fun visible(bitmap: Bitmap): Boolean {
            val area = required ?: Rect(0, bitmap.height / 8, bitmap.width, bitmap.height * 7 / 8)
            var low = 765
            var high = 0
            for (y in maxOf(0, area.top) until minOf(bitmap.height, area.bottom) step 2)
                for (x in maxOf(0, area.left) until minOf(bitmap.width, area.right) step 2) {
                    val pixel = bitmap.getPixel(x, y)
                    val light = Color.red(pixel) + Color.green(pixel) + Color.blue(pixel)
                    low = minOf(low, light); high = maxOf(high, light)
                    if (high - low > 150) return true
                }
            return false
        }
        var bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        val deadline = SystemClock.elapsedRealtime() + 8_000
        while (!visible(bitmap) && SystemClock.elapsedRealtime() < deadline) {
            bitmap.recycle(); SystemClock.sleep(150)
            bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        }
        try {
            val directory = File(context.cacheDir, "xdmcp-ui")
            check(directory.isDirectory || directory.mkdir())
            File(directory, "$name.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
            assertTrue("Native content was not actually drawn: $name", visible(bitmap))
        } finally { bitmap.recycle() }
    }
    @Test fun confirmationCancellationAndBackgroundDoNotCreateDisplay() {
        val activity = instrumentation.startActivitySync(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        val ui = NativeUiDriver(instrumentation)
        val metadata = """{"profileId":1,"name":"XDMCP 确认 / long connection name","host":"test.example.invalid","port":177,"sshId":2,"sshName":"SSH test / 远程连接","sshHost":"test.example.invalid","sshPort":22,"username":"fixture","width":1280,"height":1024,"windowMode":"resizable"}"""
        fun open(): NodeXdmcpLaunch.Launch {
            var id = ""
            val deadline = SystemClock.elapsedRealtime() + 30_000
            while (!id.matches(Regex("[0-9a-f-]{36}")) && SystemClock.elapsedRealtime() < deadline) {
                id = NodeXdmcpLaunch.request(metadata)
                if (!id.matches(Regex("[0-9a-f-]{36}"))) SystemClock.sleep(100)
            }
            assertTrue(id, id.matches(Regex("[0-9a-f-]{36}")))
            ui.waitText(context.getString(R.string.xdmcp_open))
            ui.assertVisible(ui.waitTextAction(context.getString(R.string.rdp_cancel)))
            val launch = requireNotNull(NodeXdmcpLaunch.current.value)
            ui.assertVisible(ui.waitText(launch.target.name))
            ui.assertVisible(ui.waitText(context.getString(R.string.xdmcp_target, launch.target.host, launch.target.port)))
            capture("details")
            val list = ui.waitForScrollableOrRoot()
            ui.assertVisible(ui.revealTextAction(context.getString(R.string.rdp_connect), list))
            return launch
        }
        try {
            val first = open()
            capture("confirm")
            assertNull(first.display.value)
            ui.tap(ui.waitTextAction(context.getString(R.string.rdp_connect)))
            val deadline = SystemClock.elapsedRealtime() + 10_000
            while (first.phase() != NodeXdmcpLaunch.Phase.AUTHENTICATING &&
                SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(100)
            assertEquals(NodeXdmcpLaunch.Phase.AUTHENTICATING, first.phase())
            val authentication = ui.waitText(context.getString(R.string.xdmcp_authenticating))
            capture("authentication-workspace", Rect().also(authentication::getBoundsInScreen))
            assertNull(first.display.value)
            ui.tap(ui.waitTextAction(context.getString(R.string.rdp_cancel)))
            assertNull(NodeXdmcpLaunch.current.value)
            val second = open()
            assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
            val background = SystemClock.elapsedRealtime() + 10_000
            while (second.phase() != NodeXdmcpLaunch.Phase.CLOSED &&
                SystemClock.elapsedRealtime() < background) SystemClock.sleep(100)
            assertEquals(NodeXdmcpLaunch.Result.BACKGROUND, second.state.value.result)
            context.startActivity(Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
            ui.waitText(context.getString(R.string.xdmcp_background))
            capture("background")
            assertNull(second.display.value)
            ui.tap(ui.waitTextAction(context.getString(R.string.rdp_cancel)))
            assertNull(NodeXdmcpLaunch.current.value)
        } finally {
            NodeXdmcpLaunch.current.value?.let(NodeXdmcpLaunch::dismiss)
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
