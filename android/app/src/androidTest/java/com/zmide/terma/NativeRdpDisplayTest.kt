package com.zmide.terma

import android.graphics.Bitmap
import android.graphics.Color
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.BeforeClass
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Real client/peer TLS, bitmap updates and RDP input PDUs; no user desktop is accessed. */
class NativeRdpDisplayTest {
    companion object {
        @BeforeClass @JvmStatic fun prepareRuntime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun eventually(condition: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
        while (!condition()) {
            assertTrue("RDP display condition timed out", System.nanoTime() < until)
            Thread.sleep(20)
        }
    }
    private fun rejected(action: () -> Unit) {
        try { action(); fail("Invalid RDP request must fail") }
        catch (error: IllegalStateException) { assertEquals("RDP_INVALID", error.message) }
    }
    private fun create(port: Int = 3389): Long = NativeRdpCore.create("127.0.0.1".toByteArray(), port,
        "fixture".toByteArray(), byteArrayOf(), byteArrayOf(), 800, 600)

    @Test fun bufferCapacityMovementAndResizePreserveTransitions() {
        assertEquals(0, RdpProtocolFixture.checkBuffers())
    }
    @Test fun noFrameOrInputBeforeConnectionAndNativeRequestsAreBounded() {
        val id = create()
        val bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
        val incompatible = Bitmap.createBitmap(800, 600, Bitmap.Config.RGB_565)
        val immutable = requireNotNull(bitmap.copy(Bitmap.Config.ARGB_8888, false))
        try {
            assertArrayEquals(longArrayOf(0, 0, 0), NativeRdpCore.frameInfo(id))
            assertEquals(0L, NativeRdpCore.readFrame(id, bitmap, 0))
            assertFalse(NativeRdpCore.input(id, intArrayOf(0, 0, 1, 1)))
            for (batch in listOf(intArrayOf(), intArrayOf(1), IntArray(260),
                intArrayOf(99, 0, 0, 0), intArrayOf(0, 0, -1, 0), intArrayOf(3, 121, 0, 0),
                intArrayOf(4, 0, 0, 0), intArrayOf(6, 65536, 0, 0))) rejected { NativeRdpCore.input(id, batch) }
            rejected { NativeRdpCore.readFrame(id, incompatible, 0) }
            rejected { NativeRdpCore.readFrame(id, immutable, 0) }
            rejected { NativeRdpCore.readFrame(id, bitmap, -1) }
        } finally {
            NativeRdpCore.release(id)
            bitmap.recycle(); incompatible.recycle(); immutable.recycle()
        }
    }
    @Test fun fullTlsFrameInputResizeAndStop() {
        RdpProtocolFixture.Peer().use { peer ->
            val id = create(peer.port)
            val failure = AtomicReference<Throwable?>()
            val worker = Thread {
                try { NativeRdpCore.run(id) } catch (error: Throwable) { failure.set(error) }
            }
            var bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
            try {
                worker.start()
                eventually { NativeRdpCore.snapshot(id).startsWith("2:") }
                val hash = InstrumentationRegistry.getArguments().getString("rdpFingerprint")!!
                assertTrue(NativeRdpCore.confirm(id, hash, true))
                eventually { NativeRdpCore.snapshot(id).startsWith("3:") }
                var frame = 0L
                eventually {
                    val updated = NativeRdpCore.readFrame(id, bitmap, frame)
                    if (updated > 0) frame = updated
                    bitmap.getPixel(1, 1) == Color.RED && bitmap.getPixel(798, 598) == Color.BLUE
                }
                assertEquals(0L, NativeRdpCore.readFrame(id, bitmap, frame))
                assertEquals(Color.BLACK, bitmap.getPixel(400, 300))
                assertFalse(NativeRdpCore.input(id, intArrayOf(0, 0, 800, 600)))
                assertTrue(NativeRdpCore.input(id, intArrayOf(
                    0, 0, 50, 50, 1, 1, 50, 50, 2, 1, 50, 50, 3, -120, 50, 50,
                    4, 0x1d, 0, 0, 4, 0x1e, 0, 0, 5, 0x1e, 0, 0, 5, 0x1d, 0, 0,
                    6, 0x4e2d, 0, 0, 7, 0x4e2d, 0, 0, 6, 0xd83d, 0, 0, 7, 0xd83d, 0, 0,
                    6, 0xde00, 0, 0, 7, 0xde00, 0, 0)))
                eventually {
                    val stats = RdpProtocolFixture.inspect()
                    stats[4] == 4 && stats[5] == 6 && stats[6] == 4 && stats[7] == 0xde00
                }
                RdpProtocolFixture.control(2)
                eventually { NativeRdpCore.frameInfo(id).take(2) == listOf(640L, 480L) }
                assertEquals(-1L, NativeRdpCore.readFrame(id, bitmap, 0))
                bitmap.recycle()
                bitmap = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888)
                eventually {
                    NativeRdpCore.readFrame(id, bitmap, 0)
                    bitmap.getPixel(1, 1) == Color.RED && bitmap.getPixel(638, 478) == Color.BLUE
                }
                NativeRdpCore.stop(id)
                worker.join(12000)
                assertFalse(worker.isAlive)
                assertTrue(NativeRdpCore.snapshot(id).startsWith("4:"))
                assertEquals(listOf(0L, 0L), NativeRdpCore.frameInfo(id).take(2))
                assertEquals(0L, NativeRdpCore.readFrame(id, bitmap, 0))
                assertFalse(NativeRdpCore.input(id, intArrayOf(0, 0, 1, 1)))
            } finally {
                NativeRdpCore.stop(id)
                worker.join(12000)
                assertFalse(worker.isAlive)
                assertNull(failure.get())
                assertTrue(NativeRdpCore.release(id))
                bitmap.recycle()
            }
        }
    }
}
