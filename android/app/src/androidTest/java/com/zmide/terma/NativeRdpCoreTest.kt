package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.BeforeClass
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicReference

/** Real packaged FreeRDP/JNI, with bounded local protocol fixtures. No user profile is opened. */
class NativeRdpCoreTest {
    companion object {
        private lateinit var runtime: RuntimeSession
        @BeforeClass @JvmStatic fun prepareRuntimeEnvironment() {
            // Exercise the real Node/Keystore bootstrap and its private HOME,
            // so every RDP TLS operation shares the process with Node/OpenSSL.
            runtime = RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun create(host: String = "127.0.0.1", port: Int = 3389, width: Int = 800, height: Int = 600): Long {
        val password = "synthetic-only-中文".toByteArray()
        try {
            return NativeRdpCore.create(host.toByteArray(), port, "fixture".toByteArray(),
                password, byteArrayOf(), width, height)
        } finally { password.fill(0) }
    }
    private fun snapshot(id: Long) = NativeRdpCore.snapshot(id).split(":")
    private fun eventually(condition: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(12)
        while (!condition()) {
            assertTrue("Native RDP timed out", System.nanoTime() < until)
            Thread.sleep(20)
        }
    }
    private fun rejected(action: () -> Unit) {
        try { action(); fail("Must reject invalid native input") }
        catch (error: IllegalStateException) {
            assertTrue(error.message?.matches(Regex("RDP_(INVALID|CLOSED|LIMIT|BUSY)")) == true)
            assertFalse(error.message.orEmpty().contains("synthetic"))
        }
    }
    private fun connection(port: Int, test: (Long) -> Unit) {
        val id = create("10.0.2.2", port)
        val failure = AtomicReference<Throwable?>()
        val worker = Thread {
            try { NativeRdpCore.run(id) }
            catch (error: Throwable) { failure.set(error) }
        }
        try {
            worker.start()
            test(id)
        } finally {
            NativeRdpCore.stop(id)
            worker.join(12_000)
            assertFalse("Stopped RDP still owns its worker", worker.isAlive)
            assertNull(failure.get())
            assertTrue(NativeRdpCore.release(id))
        }
    }

    @Test fun rejectsInvalidNativeTargetsAndDimensions() {
        for (host in listOf("", "127.0.0.1/path", "user@host", "host\nheader", "x".repeat(254), "a\u0000b"))
            rejected { create(host) }
        for (port in listOf(0, -1, 65536)) rejected { create(port = port) }
        for (width in listOf(-1, 0, 319, 3841, Int.MAX_VALUE)) rejected { create(width = width) }
        for (height in listOf(0, 199, 3841, Int.MAX_VALUE)) rejected { create(height = height) }
        for ((width, height) in listOf(3840 to 2161, 2161 to 3840, 3840 to 3840))
            rejected { create(width = width, height = height) }
    }
    @Test fun nativeGeometryGateAcceptsFourKOrientationsWithoutAllocatingAFrame() {
        for ((width, height) in listOf(320 to 200, 2560 to 1440, 3840 to 2160, 2160 to 3840)) {
            assertTrue(NativeRdpCore.validDimensions(width, height))
            val id = create(width = width, height = height)
            try { assertArrayEquals(longArrayOf(0, 0, 0), NativeRdpCore.frameInfo(id)) }
            finally { assertTrue(NativeRdpCore.release(id)) }
        }
        for ((width, height) in listOf(3840 to 2161, 2161 to 3840, 3840 to 3840,
            319 to 200, 320 to 199, -1 to -1, Int.MAX_VALUE to Int.MAX_VALUE))
            assertFalse(NativeRdpCore.validDimensions(width, height))
        for (mode in listOf(-1, 3, Int.MAX_VALUE)) rejected {
            NativeRdpCore.create("127.0.0.1".toByteArray(), 3389, byteArrayOf(),
                byteArrayOf(), byteArrayOf(), 800, 600, audioMode = mode)
        }
    }
    @Test fun boundsSessionsAndInvalidatesReleasedHandles() {
        val first = create()
        val second = create()
        try {
            rejected { create() }
            assertTrue(NativeRdpCore.release(first))
            rejected { NativeRdpCore.snapshot(first) }
            val replacement = create()
            try { assertTrue(replacement > second) }
            finally { assertTrue(NativeRdpCore.release(replacement)) }
        } finally {
            assertTrue(NativeRdpCore.release(first))
            assertTrue(NativeRdpCore.release(second))
        }
    }
    @Test fun cancellationBeforeRunDoesNotOpenNetwork() {
        val id = create()
        try {
            NativeRdpCore.stop(id)
            NativeRdpCore.run(id)
            assertEquals(listOf("4", "0", "", "1", ""), snapshot(id))
            rejected { NativeRdpCore.run(id) }
        } finally { assertTrue(NativeRdpCore.release(id)) }
    }
    @Test fun releaseCannotDetachAStartingWorker() {
        repeat(20) {
            val id = create()
            val start = CountDownLatch(1)
            val failure = AtomicReference<Throwable?>()
            val worker = Thread {
                start.await()
                try { NativeRdpCore.run(id) }
                catch (error: IllegalStateException) {
                    if (error.message != "RDP_CLOSED") failure.set(error)
                } catch (error: Throwable) { failure.set(error) }
            }
            try {
                worker.start()
                start.countDown()
                if (!NativeRdpCore.release(id)) NativeRdpCore.stop(id)
                worker.join(12_000)
                assertFalse(worker.isAlive)
                assertNull(failure.get())
            } finally {
                if (worker.isAlive) NativeRdpCore.stop(id)
                worker.join(12_000)
                assertTrue(NativeRdpCore.release(id))
            }
            rejected { NativeRdpCore.snapshot(id) }
        }
    }
    @Test fun validatesPackagedLicenses() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        for (name in listOf("FreeRDP-LICENSE.txt", "FreeRDP-NOTICES.txt", "OpenSSL-LICENSE.txt")) {
            val text = context.assets.open("licenses/$name").bufferedReader().use { it.readText() }
            assertTrue(text.length > 1000)
            assertTrue(text.contains("License") || text.contains("license"))
        }
    }
    @Test fun nodeAndRdpRemainUsableInTheSameProcess() {
        val id = create()
        try {
            NativeRdpCore.stop(id)
            NativeRdpCore.run(id)
            val request = runtime.refresh().request("/api/about")
            try {
                assertEquals(200, request.responseCode)
                val about = JSONObject(request.inputStream.bufferedReader().use { it.readText() })
                val components = about.getJSONArray("third_party_components")
                assertTrue((0 until components.length()).any {
                    components.getJSONObject(it).optString("name") == "FreeRDP / WinPR"
                })
            } finally { request.disconnect() }
        } finally { assertTrue(NativeRdpCore.release(id)) }
    }
    @Test fun protocolCertificateAndCancellationBoundaries() {
        val args = InstrumentationRegistry.getArguments()
        val tls = args.getString("rdpTlsPort")!!.toInt()
        val held = args.getString("rdpHeldPort")!!.toInt()
        val plain = args.getString("rdpPlainPort")!!.toInt()
        val malformed = args.getString("rdpMalformedPort")!!.toInt()
        val expected = args.getString("rdpFingerprint")!!
        assertTrue(expected.matches(Regex("[a-f0-9]{64}")))
        connection(tls) { id ->
            eventually { snapshot(id)[0] == "2" }
            assertEquals(expected, snapshot(id)[2])
            assertFalse(NativeRdpCore.release(id))
            assertFalse(NativeRdpCore.confirm(id, "0".repeat(64), true))
            assertEquals("2", snapshot(id)[0])
            assertTrue(NativeRdpCore.confirm(id, expected, false))
            assertFalse(NativeRdpCore.confirm(id, expected, true))
            eventually { snapshot(id)[3] == "1" }
            assertEquals("5", snapshot(id)[0])
        }
        // A second connection never inherits the rejected or accepted decision of the first.
        connection(tls) { id ->
            eventually { snapshot(id)[0] == "2" }
            assertTrue(NativeRdpCore.confirm(id, expected, true))
            eventually { snapshot(id)[3] == "1" } // Fixture closes after TLS, not a full RDP server.
        }
        connection(tls) { id ->
            eventually { snapshot(id)[0] == "2" }
            NativeRdpCore.stop(id)
            eventually { snapshot(id)[3] == "1" }
            assertEquals("4", snapshot(id)[0])
        }
        connection(held) { id ->
            eventually { snapshot(id)[0] == "1" }
            assertFalse(NativeRdpCore.release(id))
            NativeRdpCore.stop(id)
            eventually { snapshot(id)[3] == "1" }
            assertEquals("4", snapshot(id)[0])
        }
        for (port in listOf(plain, malformed)) connection(port) { id ->
            eventually { snapshot(id)[3] == "1" }
            assertEquals("5", snapshot(id)[0])
            assertEquals("", snapshot(id)[2]) // No fallback to plaintext/password transfer.
        }
    }
}
