package com.zmide.terma

import android.graphics.Bitmap
import android.graphics.Color
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.BeforeClass
import org.junit.Test
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** CredSSP/NTLM against an instrumentation-only peer, not Windows/AD certification. */
class NativeRdpNlaTest {
    companion object {
        @BeforeClass @JvmStatic fun prepareRuntime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun eventually(condition: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
        while (!condition()) {
            assertTrue("RDP NLA condition timed out", System.nanoTime() < until)
            Thread.sleep(20)
        }
    }
    private fun connection(user: String = "fixture", password: String = "password",
        test: (Long) -> Unit) {
        RdpProtocolFixture.Peer(nla = true).use { peer ->
            val secret = password.toByteArray()
            val id = try {
                NativeRdpCore.create("127.0.0.1".toByteArray(), peer.port, user.toByteArray(),
                    secret, "TERMA".toByteArray(), 800, 600)
            } finally { secret.fill(0) }
            val failure = AtomicReference<Throwable?>()
            val worker = Thread {
                try { NativeRdpCore.run(id) } catch (error: Throwable) { failure.set(error) }
            }
            try {
                worker.start()
                eventually { NativeRdpCore.snapshot(id).startsWith("2:") }
                assertEquals(0, RdpProtocolFixture.inspect()[3])
                test(id)
            } finally {
                NativeRdpCore.stop(id)
                worker.join(12000)
                assertFalse("NLA worker did not stop", worker.isAlive)
                assertNull(failure.get())
                assertTrue(NativeRdpCore.release(id))
            }
        }
    }
    private fun accept(id: Long) {
        val fingerprint = InstrumentationRegistry.getArguments().getString("rdpFingerprint")!!
        assertTrue(NativeRdpCore.confirm(id, fingerprint, true))
    }
    @Test fun validCredentialsAuthenticateBeforeDesktopAndInput() = connection { id ->
        accept(id)
        eventually { NativeRdpCore.snapshot(id).startsWith("3:") }
        val bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
        try {
            eventually {
                NativeRdpCore.readFrame(id, bitmap, 0)
                bitmap.getPixel(1, 1) == Color.RED && bitmap.getPixel(798, 598) == Color.BLUE
            }
            assertEquals(1, RdpProtocolFixture.inspect()[8])
            assertTrue(NativeRdpCore.input(id, intArrayOf(6, 0x4e2d, 0, 0, 7, 0x4e2d, 0, 0)))
            eventually { RdpProtocolFixture.inspect()[5] == 2 }
        } finally { bitmap.recycle() }
    }
    private fun rejectedCredentials(user: String, password: String) = connection(user, password) { id ->
        accept(id)
        eventually { NativeRdpCore.snapshot(id).startsWith("5:") }
        val snapshot = NativeRdpCore.snapshot(id)
        assertFalse(snapshot.contains(password))
        assertFalse(snapshot.contains(user))
        assertEquals("RDP_AUTHENTICATION", snapshot.split(':')[4])
        assertEquals(0, RdpProtocolFixture.inspect()[3])
        assertEquals(0, RdpProtocolFixture.inspect()[8])
        assertEquals(listOf(0L, 0L), NativeRdpCore.frameInfo(id).take(2))
        assertFalse(NativeRdpCore.input(id, intArrayOf(6, 0x4e2d, 0, 0)))
    }
    @Test fun wrongPasswordCannotFallBackToAnonymousTls() =
        rejectedCredentials("fixture", "synthetic-wrong")
    @Test fun unknownAccountCannotOpenDesktop() =
        rejectedCredentials("unknown-fixture", "password")
    @Test fun rejectedCertificateNeverAuthenticates() = connection { id ->
        val fingerprint = InstrumentationRegistry.getArguments().getString("rdpFingerprint")!!
        assertTrue(NativeRdpCore.confirm(id, fingerprint, false))
        eventually { NativeRdpCore.snapshot(id).startsWith("5:") }
        assertEquals(0, RdpProtocolFixture.inspect()[3])
        assertEquals(0, RdpProtocolFixture.inspect()[8])
    }
    @Test fun stoppingDuringCertificateConsentDoesNotSendCredentials() = connection { id ->
        NativeRdpCore.stop(id)
        eventually { NativeRdpCore.snapshot(id).startsWith("4:") }
        assertEquals(0, RdpProtocolFixture.inspect()[3])
        assertEquals(0, RdpProtocolFixture.inspect()[8])
    }
}
