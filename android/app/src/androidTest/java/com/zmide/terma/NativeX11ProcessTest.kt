package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import java.io.File
import java.util.concurrent.atomic.AtomicReference
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.DeadObjectException
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import android.os.SystemClock
import android.graphics.PixelFormat
import android.media.ImageReader
import android.view.Surface
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

/** Real private server, authenticated clients and Android surface pixels. */
class NativeX11ProcessTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val intent get() = Intent(context, X11ProcessFixtureService::class.java)

    private class Bound(private val context: Context, intent: Intent) : AutoCloseable {
        private val connected = CountDownLatch(1)
        private var endpoint: IBinder? = null
        private val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, service: IBinder) {
                endpoint = service
                connected.countDown()
            }
            override fun onServiceDisconnected(name: ComponentName) = Unit
        }
        init { check(context.bindService(intent, connection, Context.BIND_AUTO_CREATE)) }
        fun endpoint(): IBinder {
            check(connected.await(10, TimeUnit.SECONDS)) { "Dedicated process did not bind" }
            return checkNotNull(endpoint)
        }
        override fun close() { context.unbindService(connection) }
    }

    private fun <T> transaction(binder: IBinder, code: Int = X11ProcessFixtureService.LOAD,
                                token: String = X11ProcessFixtureService.DESCRIPTOR,
                                extra: Boolean = false, variant: Int? = null, read: (Parcel) -> T): T {
        val request = Parcel.obtain()
        val reply = Parcel.obtain()
        try {
            request.writeInterfaceToken(token)
            if (extra) request.writeInt(1)
            variant?.let { request.writeInt(it) }
            check(binder.transact(code, request, reply, 0)) { "Unsupported fixture request" }
            reply.readException()
            return read(reply)
        } finally {
            request.recycle()
            reply.recycle()
        }
    }

    private fun load(binder: IBinder): Int = transaction(binder) { reply ->
        val pid = reply.readInt()
        assertNotEquals(Process.myPid(), pid)
        assertEquals(Process.myUid(), reply.readInt())
        assertEquals("", reply.readString())
        assertEquals(0, reply.dataAvail())
        pid
    }

    private fun rejected(action: () -> Unit) {
        try { action(); fail("Malformed IPC must be rejected") }
        catch (_: SecurityException) { /* Wrong interface token. */ }
        catch (_: IllegalArgumentException) { /* Unexpected payload. */ }
    }

    private fun terminate(binder: IBinder) {
        val died = CountDownLatch(1)
        binder.linkToDeath({ died.countDown() }, 0)
        try {
            transaction(binder, code = X11ProcessFixtureService.TERMINATE) { Unit }
            fail("Native exit must close its Binder")
        } catch (_: DeadObjectException) { /* Expected native process exit. */ }
        assertTrue("Dedicated process did not exit", died.await(10, TimeUnit.SECONDS))
        assertFalse(binder.isBinderAlive)
    }

    @Test fun signedKeyboardAssetsCompileInThePrivateProcess() {
        val session = RuntimeSession.connect(context)
        try {
            for (variant in 0..8) {
                Bound(context, intent).use { bound ->
                    val binder = bound.endpoint()
                    load(binder)
                    rejected { transaction(binder, code = X11ProcessFixtureService.COMPILE,
                        variant = -1) { Unit } }
                    transaction(binder, code = X11ProcessFixtureService.COMPILE, variant = variant) { reply ->
                        val result = reply.readInt()
                        val bytes = checkNotNull(reply.createByteArray())
                        assertEquals(0, reply.dataAvail())
                        if (variant == 3 || variant == 7) {
                            assertEquals("Invalid keymap variant: $variant", if (variant == 3) 1 else -25, result)
                            assertTrue(bytes.isEmpty())
                        }
                        else {
                            assertEquals("Keymap compilation failed: $variant", 0, result)
                            assertTrue(bytes.size in 1024..131072)
                            assertArrayEquals(byteArrayOf(15, 109, 107, 120), bytes.copyOf(4))
                        }
                    }
                    terminate(binder)
                    assertSame(session, session.refresh())
                }
            }
        } finally {
            val root = java.io.File(context.cacheDir, "x11-keymap-fixture")
            if (root.exists()) check(root.deleteRecursively())
            context.stopService(intent)
        }
    }

    @Test fun realServerStartsWithoutListenersAndSurvivesRebinding() {
        val session = RuntimeSession.connect(context)
        val root = java.io.File(context.cacheDir, "x11-keymap-fixture")
        var previousPid = 0
        repeat(2) {
            Bound(context, intent).use { bound ->
                val binder = bound.endpoint()
                val pid = load(binder)
                assertNotEquals(previousPid, pid)
                previousPid = pid
                try {
                    rejected { transaction(binder, code = X11ProcessFixtureService.START, extra = true) { Unit } }
                    transaction(binder, code = X11ProcessFixtureService.START) { reply ->
                        assertArrayEquals("Actual screen, XKB range, listeners and network sockets",
                            intArrayOf(0, 1280, 1024, 8, 255, 0, 0), reply.createIntArray())
                        assertEquals(0, reply.dataAvail())
                    }
                    try {
                        transaction(binder, code = X11ProcessFixtureService.START) { Unit }
                        fail("Repeated startup must be rejected")
                    } catch (_: IllegalStateException) { /* One server per process. */ }
                    assertSame(session, session.refresh())
                } finally {
                    if (binder.isBinderAlive) terminate(binder)
                    if (root.exists()) check(root.deleteRecursively())
                }
                assertSame(session, session.refresh())
            }
        }
        context.stopService(intent)
    }

    @Test fun privateUnixTransportRequiresItsRandomCookie() {
        val session = RuntimeSession.connect(context)
        val root = java.io.File(context.cacheDir, "x11-keymap-fixture")
        Bound(context, intent).use { bound ->
            val binder = bound.endpoint()
            load(binder)
            try {
                transaction(binder, code = X11ProcessFixtureService.START_AUTH) { reply ->
                    assertArrayEquals(intArrayOf(0, 1280, 1024, 8, 255, 1, 0), reply.createIntArray())
                    assertEquals(0, reply.dataAvail())
                }
                val authority = java.io.File(root, "run/authority")
                val stat = android.system.Os.lstat(authority.absolutePath)
                assertEquals(384, stat.st_mode and 511)
                assertEquals(Process.myUid(), stat.st_uid)
                rejected { transaction(binder, code = X11ProcessFixtureService.CHECK_AUTH) { Unit } }
                rejected { transaction(binder, code = X11ProcessFixtureService.CHECK_AUTH, variant = 7) { Unit } }
                for (variant in listOf(0, 1, 2, 6, 0, 2)) {
                    transaction(binder, code = X11ProcessFixtureService.CHECK_AUTH, variant = variant) { reply ->
                        assertEquals("Cookie variant $variant", if (variant == 2 || variant == 6) 1 else 0, reply.readInt())
                        assertEquals(0, reply.dataAvail())
                    }
                }
                assertSame(session, session.refresh())
            } finally {
                if (binder.isBinderAlive) terminate(binder)
                if (root.exists()) check(root.deleteRecursively())
            }
            assertSame(session, session.refresh())
        }
        context.stopService(intent)
    }

    @Test fun privateComponentLoadsEngineOnlyInItsOwnProcess() {
        val info = context.packageManager.getServiceInfo(ComponentName(context, X11ProcessFixtureService::class.java), 0)
        assertFalse(info.exported)
        assertEquals("${context.packageName}:x11_preflight", info.processName)
        Bound(context, intent).use { bound ->
            val binder = bound.endpoint()
            val pid = load(binder)
            repeat(3) { assertEquals(pid, load(binder)) }
        }
    }

    private fun surface(binder: IBinder, surface: Surface?, expected: Int = 0) {
        val request = Parcel.obtain()
        val reply = Parcel.obtain()
        try {
            request.writeInterfaceToken(X11ProcessFixtureService.DESCRIPTOR)
            request.writeInt(if (surface == null) 0 else 1)
            surface?.writeToParcel(request, 0)
            assertTrue(binder.transact(X11ProcessFixtureService.SURFACE, request, reply, 0))
            reply.readException()
            assertEquals(expected, reply.readInt())
            assertEquals(0, reply.dataAvail())
        } finally { request.recycle(); reply.recycle() }
    }

    private fun awaitPattern(reader: ImageReader, phase: Int) {
        val deadline = SystemClock.elapsedRealtime() + 8000
        val expected = intArrayOf(0xe53935, 0x43a047, 0x1e88e5, 0xfdd835)
        var frames = 0
        val last = IntArray(4)
        while (SystemClock.elapsedRealtime() < deadline) {
            val image = reader.acquireLatestImage()
            if (image != null) image.use {
                frames++
                val plane = it.planes.single()
                var matched = true
                for (index in 0..3) {
                    val x = (index % 2) * it.width / 2 + it.width / 8
                    val y = (index / 2) * it.height / 2 + it.height / 8
                    val position = y * plane.rowStride + x * plane.pixelStride
                    val pixels = plane.buffer
                    val color = ((pixels.get(position).toInt() and 255) shl 16) or
                        ((pixels.get(position + 1).toInt() and 255) shl 8) or
                        (pixels.get(position + 2).toInt() and 255)
                    last[index] = color
                    if (color != expected[(index + phase) % 4]) matched = false
                }
                if (matched) return
            }
            SystemClock.sleep(20)
        }
        fail("Android Surface missed phase $phase: $frames frames, pixels ${last.joinToString { it.toString(16) }}")
    }

    @Test fun xClientPixelsReachAndroidSurfaceAndSurviveReattachment() {
        val session = RuntimeSession.connect(context)
        val root = java.io.File(context.cacheDir, "x11-keymap-fixture")
        Bound(context, intent).use { bound ->
            val binder = bound.endpoint()
            load(binder)
            try {
                transaction(binder, code = X11ProcessFixtureService.START_AUTH) { reply ->
                    assertArrayEquals(intArrayOf(0, 1280, 1024, 8, 255, 1, 0), reply.createIntArray())
                }
                rejected { transaction(binder, code = X11ProcessFixtureService.SURFACE) { Unit } }
                rejected { transaction(binder, code = X11ProcessFixtureService.SURFACE,
                    variant = 2) { Unit } }
                rejected { transaction(binder, code = X11ProcessFixtureService.SURFACE,
                    variant = 0, extra = true) { Unit } }
                for ((width, height) in listOf(16 to 16, 2052 to 64)) {
                    ImageReader.newInstance(width, height, PixelFormat.RGBX_8888, 2).use { reader ->
                        surface(binder, reader.surface, expected = -61)
                    }
                }
                for ((width, height) in listOf(640 to 512, 1280 to 1024)) {
                    ImageReader.newInstance(width, height, PixelFormat.RGBX_8888, 3).use { reader ->
                        surface(binder, reader.surface)
                        try {
                            for (phase in 0..1) {
                                transaction(binder, code = X11ProcessFixtureService.CHECK_AUTH,
                                    variant = 3 + phase) { reply -> assertEquals(1, reply.readInt()) }
                                awaitPattern(reader, phase)
                            }
                            transaction(binder, code = X11ProcessFixtureService.CHECK_AUTH,
                                variant = 5) { reply ->
                                assertEquals("Native key/mouse events must reach the authenticated X client",
                                    1, reply.readInt())
                                assertEquals(0, reply.dataAvail())
                            }
                        } finally { surface(binder, null) }
                    }
                }
                assertSame(session, session.refresh())
            } finally {
                if (binder.isBinderAlive) terminate(binder)
                if (root.exists()) check(root.deleteRecursively())
            }
        }
        assertSame(session, session.refresh())
        context.stopService(intent)
    }

    private fun awaitWindowPattern(activity: X11PreviewActivity, phase: Int, name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val expected = intArrayOf(0xe53935, 0x43a047, 0x1e88e5, 0xfdd835)
        val deadline = SystemClock.elapsedRealtime() + 8000
        var lastBackground = -1
        while (SystemClock.elapsedRealtime() < deadline) {
            val bounds = IntArray(4)
            var expectedBackground = 0
            instrumentation.runOnMainSync {
                activity.desktop?.let { view ->
                    view.getLocationOnScreen(bounds)
                    bounds[2] = view.width; bounds[3] = view.height
                    expectedBackground = activity.backgroundColor
                }
            }
            val bitmap = instrumentation.uiAutomation.takeScreenshot()
            if (bitmap != null) try {
                val toolbarY = bounds[1] - (24 * context.resources.displayMetrics.density).toInt()
                if (bounds[2] > 0 && toolbarY in 0 until bitmap.height) {
                    lastBackground = bitmap.getPixel(bounds[0] + bounds[2] / 4, toolbarY) and 0xffffff
                }
                if (lastBackground == expectedBackground && bounds[2] > 0 && bounds[3] > 0 && (0..3).all { index ->
                    val x = bounds[0] + (index % 2) * bounds[2] / 2 + bounds[2] / 8
                    val y = bounds[1] + (index / 2) * bounds[3] / 2 + bounds[3] / 8
                    x in 0 until bitmap.width && y in 0 until bitmap.height &&
                        (bitmap.getPixel(x, y) and 0xffffff) == expected[(index + phase) % 4]
                }) {
                    val directory = File(context.cacheDir, "x11-ui").apply { check(isDirectory || mkdir()) }
                    File(directory, "$name.png").outputStream().use {
                        check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
                    }
                    return
                }
            } finally { bitmap.recycle() }
            SystemClock.sleep(50)
        }
        fail("The actual Android window missed phase $phase or Miuix background: ${lastBackground.toString(16)}")
    }

    @Test fun foregroundWindowPresentsPixelsRotatesAndStopsWithoutReplay() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val session = RuntimeSession.connect(context)
        val root = File(context.cacheDir, "x11-keymap-fixture")
        val info = context.packageManager.getActivityInfo(ComponentName(context, X11PreviewActivity::class.java), 0)
        assertFalse(info.exported)
        var previousPid = 0
        repeat(2) { attempt ->
            Bound(context, intent).use { bound ->
                val binder = bound.endpoint()
                val pid = load(binder)
                assertNotEquals(previousPid, pid)
                previousPid = pid
                var activity: X11PreviewActivity? = null
                val attached = CountDownLatch(1)
                val stopped = CountDownLatch(1)
                val failure = AtomicReference<Throwable?>()
                try {
                    transaction(binder, code = X11ProcessFixtureService.START_AUTH) { reply ->
                        assertArrayEquals(intArrayOf(0, 1280, 1024, 8, 255, 1, 0), reply.createIntArray())
                    }
                    instrumentation.runOnMainSync {
                        X11PreviewActivity.supplied = object : X11PreviewActivity.Host {
                            override fun surface(surface: Surface?): Boolean {
                                return try {
                                    surface(binder, surface)
                                    if (surface != null) attached.countDown()
                                    true
                                } catch (error: Throwable) { failure.compareAndSet(null, error); false }
                            }
                            override fun stop() {
                                try { if (binder.isBinderAlive) terminate(binder) }
                                catch (error: Throwable) { failure.compareAndSet(null, error) }
                                finally { stopped.countDown() }
                            }
                        }
                    }
                    activity = instrumentation.startActivitySync(Intent(context, X11PreviewActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as X11PreviewActivity
                    assertTrue("Native window did not attach", attached.await(10, TimeUnit.SECONDS))
                    failure.get()?.let { throw it }
                    for (phase in 0..1) {
                        if (phase == 1) {
                            instrumentation.runOnMainSync {
                                activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
                            }
                            instrumentation.waitForIdleSync()
                            SystemClock.sleep(500)
                        }
                        transaction(binder, code = X11ProcessFixtureService.CHECK_AUTH, variant = 3 + phase) {
                            assertEquals(1, it.readInt())
                        }
                        awaitWindowPattern(activity, phase, "window-$attempt-$phase")
                    }
                    assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
                    assertTrue("Background must close its X server", stopped.await(10, TimeUnit.SECONDS))
                    failure.get()?.let { throw it }
                    assertFalse(binder.isBinderAlive)
                    context.startActivity(Intent(context, X11PreviewActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
                    instrumentation.waitForIdleSync()
                    instrumentation.runOnMainSync { assertTrue(activity.stopped) }
                    assertFalse("Returning must not restart the stopped server", binder.isBinderAlive)
                    assertSame(session, session.refresh())
                } finally {
                    instrumentation.runOnMainSync { X11PreviewActivity.supplied = null; activity?.finish() }
                    instrumentation.waitForIdleSync()
                    if (binder.isBinderAlive) terminate(binder)
                    if (root.exists()) check(root.deleteRecursively())
                }
            }
        }
        context.stopService(intent)
        assertSame(session, session.refresh())
    }

    @Test fun malformedMessagesDoNotBreakThePrivateEndpoint() {
        Bound(context, intent).use { bound ->
            val binder = bound.endpoint()
            rejected { transaction(binder, token = "wrong.interface") { Unit } }
            rejected { transaction(binder, extra = true) { Unit } }
            rejected { transaction(binder, code = X11ProcessFixtureService.COMPILE) { Unit } }
            rejected { transaction(binder, code = X11ProcessFixtureService.COMPILE,
                variant = 0, extra = true) { Unit } }
            load(binder)
        }
    }

    @Test fun nativeExitPreservesAuthenticatedNodeAndAllowsAFreshBinding() {
        val session = RuntimeSession.connect(context)
        val mainPid = Process.myPid()
        var previousPid = 0
        Bound(context, intent).use { bound ->
            val binder = bound.endpoint()
            previousPid = load(binder)
            terminate(binder)
            assertEquals(mainPid, Process.myPid())
            assertSame(session, session.refresh())
        }
        Bound(context, intent).use { bound ->
            assertNotEquals(previousPid, load(bound.endpoint()))
            assertSame(session, session.refresh())
        }
        context.stopService(intent)
    }
}
