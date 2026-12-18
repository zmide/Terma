package com.zmide.terma

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.PixelFormat
import android.media.ImageReader
import android.os.Binder
import android.os.DeadObjectException
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

/** Real production service and JNI, with only the engine/assets supplied by the signed test APK. */
class NativeX11SessionTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private class Link(val context: Context, type: Class<*>) : AutoCloseable {
        val intent = Intent(context, type)
        private val connected = CountDownLatch(1)
        val died = CountDownLatch(1)
        lateinit var endpoint: IBinder
        private var bound = false
        private val connection = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, service: IBinder) {
                if (connected.count == 0L) return
                endpoint = service
                service.linkToDeath({ died.countDown() }, 0)
                connected.countDown()
            }
            override fun onServiceDisconnected(name: ComponentName) = Unit
        }
        init {
            bound = context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
            check(bound && connected.await(10, TimeUnit.SECONDS))
        }
        fun <T> call(code: Int, descriptor: String = X11SessionService.DESCRIPTOR,
                     write: (Parcel) -> Unit = {}, read: (Parcel) -> T): T {
            val input = Parcel.obtain(); val output = Parcel.obtain()
            try {
                input.writeInterfaceToken(descriptor); write(input)
                check(endpoint.transact(code, input, output, 0))
                output.readException()
                return read(output).also { check(output.dataAvail() == 0) }
            } finally { input.recycle(); output.recycle() }
        }
        override fun close() {
            if (bound) { bound = false; context.unbindService(connection) }
        }
    }
    private fun rejected(action: () -> Unit) {
        try { action(); fail("Malformed IPC must fail") }
        catch (_: IllegalArgumentException) { /* Expected exact framing/validation rejection. */ }
    }
    private fun start(link: Link, id: String, owner: IBinder = Binder()) {
        link.call(X11SessionService.START, write = { it.writeString(id); it.writeStrongBinder(owner) }) {
            assertNotEquals(Process.myPid(), it.readInt())
            assertEquals(Process.myUid(), it.readInt())
            assertArrayEquals(intArrayOf(0, 1280, 1024, 8, 255), it.createIntArray())
        }
    }
    private fun stop(link: Link) {
        if (!link.endpoint.isBinderAlive) return
        try { link.call(X11SessionService.STOP) { Unit } }
        catch (_: DeadObjectException) { /* Dedicated process can exit before the reply arrives. */ }
        check(link.died.await(10, TimeUnit.SECONDS))
    }
    private fun cleanup(id: String) {
        val root = File(context.cacheDir, "x11-$id")
        if (root.exists()) check(root.deleteRecursively())
        check(!root.exists())
    }

    @Test fun actualHostCreatesPrivateSessionAndClosesWithoutKillingNode() {
        val runtime = RuntimeSession.connect(context)
        val id = UUID.randomUUID().toString()
        val link = Link(context, X11SessionFixtureService::class.java)
        val reader = ImageReader.newInstance(640, 512, PixelFormat.RGBX_8888, 3)
        try {
            rejected { link.call(X11SessionService.START, write = {
                it.writeString("../unsafe"); it.writeStrongBinder(Binder())
            }) { Unit } }
            for (dimensions in arrayOf(intArrayOf(639, 480), intArrayOf(640, 479),
                intArrayOf(8193, 480), intArrayOf(8192, 8192), intArrayOf(-1, 1024),
                intArrayOf(Int.MAX_VALUE, Int.MAX_VALUE))) {
                rejected { link.call(X11SessionService.START, write = {
                    it.writeString(id); it.writeStrongBinder(Binder())
                    dimensions.forEach(it::writeInt)
                }) { Unit } }
            }
            rejected { link.call(X11SessionService.START, write = {
                it.writeString(id); it.writeStrongBinder(Binder()); it.writeInt(1280)
            }) { Unit } }
            rejected { link.call(X11SessionService.START, write = {
                it.writeString(id); it.writeStrongBinder(Binder())
                it.writeInt(1280); it.writeInt(1024); it.writeInt(0)
            }) { Unit } }
            start(link, id)
            val socket = File(context.cacheDir, "x11-$id/run/client.sock")
            assertTrue(android.system.OsConstants.S_ISSOCK(android.system.Os.lstat(socket.absolutePath).st_mode))
            rejected { link.call(X11SessionService.INPUT, write = { repeat(6) { _ -> it.writeInt(0) } }) { Unit } }
            rejected { link.call(X11SessionService.GRANT, write = { it.writeInt(2) }) { Unit } }
            link.call(X11SessionService.INPUT, write = {
                for (value in intArrayOf(1, 0, 0, 192, 160)) it.writeInt(value)
            }) { assertEquals(-80, it.readInt()) }
            link.call(X11SessionService.SURFACE, write = { it.writeInt(1); reader.surface.writeToParcel(it, 0) }) {
                assertEquals(0, it.readInt())
            }
            link.call(X11SessionService.GRANT, write = { it.writeInt(0) }) {
                val grant = checkNotNull(it.createByteArray())
                try {
                    assertEquals(0, grant[0].toInt())
                    assertEquals(2 + (grant[1].toInt() and 255) + 20, grant.size)
                } finally { grant.fill(0) }
            }
            link.call(X11SessionService.INPUT, write = {
                for (value in intArrayOf(3, 38, 1, 0, 0)) it.writeInt(value)
            }) { assertEquals(0, it.readInt()) }
            link.call(X11SessionService.SURFACE, write = { it.writeInt(0) }) { assertEquals(0, it.readInt()) }
            stop(link)
            assertSame(runtime, runtime.refresh())
        } finally { stop(link); link.close(); reader.close(); cleanup(id) }
    }

    @Test fun unbindingEndsProcessAndNextSessionGetsFreshProcess() {
        var previous = -1
        repeat(2) {
            val id = UUID.randomUUID().toString()
            val link = Link(context, X11SessionFixtureService::class.java)
            try {
                link.call(X11SessionService.START, write = { it.writeString(id); it.writeStrongBinder(Binder()) }) {
                    val pid = it.readInt()
                    assertNotEquals(previous, pid); previous = pid
                    assertEquals(Process.myUid(), it.readInt())
                    assertArrayEquals(intArrayOf(0, 1280, 1024, 8, 255), it.createIntArray())
                }
                link.call(X11SessionService.GRANT, write = { parcel -> parcel.writeInt(it) }) { parcel ->
                    val grant = checkNotNull(parcel.createByteArray())
                    try { assertEquals(it, grant[0].toInt()) } finally { grant.fill(0) }
                }
                link.close()
                check(link.died.await(10, TimeUnit.SECONDS))
            } finally { stop(link); link.close(); cleanup(id) }
        }
    }

    @Test fun ownerProcessDeathRevokesSession() {
        val id = UUID.randomUUID().toString()
        val owner = Link(context, X11ProcessFixtureService::class.java)
        val link = Link(context, X11SessionFixtureService::class.java)
        try {
            owner.call(X11ProcessFixtureService.LOAD, X11ProcessFixtureService.DESCRIPTOR) {
                assertNotEquals(Process.myPid(), it.readInt()); assertEquals(Process.myUid(), it.readInt())
                assertEquals("", it.readString())
            }
            start(link, id, owner.endpoint)
            try { owner.call(X11ProcessFixtureService.TERMINATE, X11ProcessFixtureService.DESCRIPTOR) { Unit } }
            catch (_: DeadObjectException) { /* The owner's process deliberately exited. */ }
            check(owner.died.await(10, TimeUnit.SECONDS))
            check(link.died.await(10, TimeUnit.SECONDS)) { "Orphan X11 process survived its owner" }
            assertFalse(link.endpoint.isBinderAlive)
        } finally { stop(link); link.close(); owner.close(); cleanup(id) }
    }

    @Test fun missingEngineFailsClosed() {
        val runtime = RuntimeSession.connect(context)
        val id = UUID.randomUUID().toString()
        val link = Link(context, X11MissingEngineFixtureService::class.java)
        try {
            try { start(link, id); fail("Missing engine must remain unavailable") }
            catch (_: IllegalStateException) { /* The explicitly missing library must fail before assets or native startup. */ }
            catch (_: DeadObjectException) { /* Failed dedicated startup terminates its process. */ }
            check(link.died.await(10, TimeUnit.SECONDS))
            assertFalse(File(context.cacheDir, "x11-$id").exists())
            assertSame(runtime, runtime.refresh())
        } finally { link.close(); cleanup(id) }
    }
}
