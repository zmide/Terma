package com.zmide.terma

import android.graphics.PixelFormat
import android.media.ImageReader
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.Assert.*
import org.junit.Test

/** Actual APK Node -> SSH2 -> production session owner -> private native server -> pixels. */
class NativeX11SshTest {
    @Test fun embeddedSshUsesNativeAuthorizationAndDraws() = runBlocking<Unit> {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val arguments = InstrumentationRegistry.getArguments()
        val mode = arguments.getString("x11Mode") ?: "untrusted"
        require(mode == "trusted" || mode == "untrusted")
        require(arguments.getString("x11Engine") == "production")
        val viewportCheck = arguments.getString("x11Viewport") == "true"
        val inputCheck = arguments.getString("x11Input") == "true"
        val ready = File(context.filesDir, "x11-ssh-ready")
        val geometry = X11Geometry(arguments.getString("x11Width")?.toInt() ?: 1280,
            arguments.getString("x11Height")?.toInt() ?: 1024)
        val session = NativeX11Session(context, geometry = geometry)
        val reader = ImageReader.newInstance(640, 512, PixelFormat.RGBX_8888, 3)
        var failure: Throwable? = null
        try {
            check(!ready.exists())
            val runtime = RuntimeSession.connect(context)
            session.start()
            val state = withTimeout(25_000) { session.state.first {
                it.stage == NativeX11Session.Stage.READY || it.stage == NativeX11Session.Stage.FAILED
            } }
            assertEquals(state.code, NativeX11Session.Stage.READY, state.stage)
            if (inputCheck) assertEquals(-80, session.input(1, 0, 0, 192, 160))
            assertEquals(0, session.surface(reader.surface))
            NodeX11Authorization.install(session)
            assertTrue(NodeX11Authorization.available())
            ready.writeText(mode)
            assertTrue("SSH-forwarded X clients did not reach the Android Surface: $mode; ${session.state.value}",
                awaitPixels(reader, intArrayOf(0xe53935, 0x43a047, 0x1e88e5, 0xfdd835)))
            if (viewportCheck) X11ViewportUi().verify(session)
            if (inputCheck) {
                fun input(values: IntArray) = session.input(values[0], values[1], values[2], values[3], values[4])
                for (invalid in arrayOf(intArrayOf(0, 0, 0, 0, 0), intArrayOf(1, 0, 0, -1, 0),
                    intArrayOf(1, 0, 0, geometry.width, 0), intArrayOf(1, 0, 0, 0, geometry.height), intArrayOf(2, 4, 1, 0, 0),
                    intArrayOf(3, 7, 1, 0, 0), intArrayOf(3, 256, 1, 0, 0), intArrayOf(3, 38, 2, 0, 0),
                    intArrayOf(3, 38, 1, 1, 0), intArrayOf(4, 0, 0, 0, 0),
                    intArrayOf(4, 1, 0, 0, 120), intArrayOf(4, 0, 1, 0, 120),
                    intArrayOf(4, 0, 0, 961, 0), intArrayOf(4, 0, 0, 0, -961),
                    intArrayOf(4, 0, 0, Int.MIN_VALUE, Int.MAX_VALUE), intArrayOf(5, 0, 0, 0, 0),
                    intArrayOf(5, 31, 0, 0, 0), intArrayOf(5, 0x7f, 0, 0, 0), intArrayOf(5, 0x9f, 0, 0, 0),
                    intArrayOf(5, 0xd800, 0, 0, 0), intArrayOf(5, 0xdfff, 0, 0, 0),
                    intArrayOf(5, 0x110000, 0, 0, 0), intArrayOf(5, 0x61, 1, 0, 0),
                    intArrayOf(5, 0x61, 0, 1, 0), intArrayOf(5, Int.MAX_VALUE, 0, 0, 0))) assertEquals(-82, input(invalid))
                for (values in arrayOf(intArrayOf(1, 0, 0, 192, 160), intArrayOf(2, 2, 1, 0, 0),
                    intArrayOf(3, 39, 1, 0, 0))) assertEquals(0, input(values))
                assertEquals(0, session.surface(null))
                assertEquals(-80, session.input(1, 0, 0, 192, 160))
                assertEquals(0, session.surface(reader.surface))
                for (values in arrayOf(intArrayOf(1, 0, 0, 192, 160), intArrayOf(2, 1, 1, 0, 0),
                    intArrayOf(2, 1, 0, 0, 0), intArrayOf(3, 38, 1, 0, 0), intArrayOf(3, 38, 0, 0, 0)))
                    assertEquals(0, input(values))
                for ((x, y) in listOf(0 to -120, 0 to 120, -120 to 0, 120 to 0))
                    assertEquals(0, session.input(4, 0, 0, x, y))
                assertTrue(X11TextInput { session.input(5, it, 0) == 0 }.text("a中🙂"))
                assertTrue("Native input did not receive the SSH client's pixel acknowledgment",
                    awaitPixels(reader, IntArray(4) { 0xb31ddd }))
            }
            assertSame(runtime, runtime.refresh())
            NodeX11Authorization.dispose()
            withTimeout(25_000) { session.awaitClosed() }
            assertFalse(NodeX11Authorization.available())
            assertEquals(NativeX11Session.Stage.STOPPED, session.state.value.stage)
            assertFalse(session.directory.exists())
            assertSame(runtime, runtime.refresh())
        } catch (error: Throwable) { failure = error }
        finally {
            suspend fun cleanup(action: suspend () -> Unit) {
                try { action() }
                catch (error: Throwable) {
                    if (failure == null) failure = error else failure!!.addSuppressed(error)
                }
            }
            cleanup { NodeX11Authorization.dispose() }
            cleanup { session.close(); withTimeout(25_000) { session.awaitClosed() } }
            cleanup { reader.close() }
            cleanup { if (ready.exists()) check(ready.delete()) }
        }
        failure?.let { throw it }
    }
    private fun awaitPixels(reader: ImageReader, expected: IntArray): Boolean {
        val deadline = SystemClock.elapsedRealtime() + 90_000
        var painted = false
        while (!painted && SystemClock.elapsedRealtime() < deadline) {
            val image = reader.acquireLatestImage()
            if (image != null) try {
                val plane = image.planes[0]
                painted = (0..3).all { index ->
                    val x = (index % 2) * image.width / 2 + image.width / 8
                    val y = (index / 2) * image.height / 2 + image.height / 8
                    val offset = y * plane.rowStride + x * plane.pixelStride
                    val data = plane.buffer
                    val pixel = ((data.get(offset).toInt() and 255) shl 16) or
                        ((data.get(offset + 1).toInt() and 255) shl 8) or (data.get(offset + 2).toInt() and 255)
                    pixel == expected[index]
                }
            } finally { image.close() }
            if (!painted) SystemClock.sleep(50)
        }
        return painted
    }

}
