package com.zmide.terma

import android.net.LocalSocket
import android.net.LocalSocketAddress
import androidx.test.platform.app.InstrumentationRegistry
import java.io.EOFException
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.Assert.*
import org.junit.Test

/** Independent SECURITY grants through the production owner, IPC, JNI and real X server. */
class NativeX11AuthorizationTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private suspend fun ready(): NativeX11Session {
        val session = NativeX11Session(context)
        session.start()
        withTimeout(25_000) { session.state.first {
            it.stage == NativeX11Session.Stage.READY || it.stage == NativeX11Session.Stage.FAILED
        } }
        check(session.active()) { session.state.value.toString() }
        NodeX11Authorization.install(session)
        return session
    }
    private fun id(grant: ByteArray) = String(grant, 0, 36, Charsets.US_ASCII)
    private fun read(socket: LocalSocket, count: Int): ByteArray {
        val bytes = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val received = socket.inputStream.read(bytes, offset, count - offset)
            if (received < 0) throw EOFException()
            offset += received
        }
        return bytes
    }
    private fun connect(grant: ByteArray, accepted: Boolean): LocalSocket {
        val length = grant[37].toInt() and 255
        val socket = LocalSocket()
        try {
            socket.connect(LocalSocketAddress(String(grant, 38, length, Charsets.UTF_8),
                LocalSocketAddress.Namespace.FILESYSTEM))
            socket.soTimeout = 3000
            val request = ByteArray(48)
            request[0] = 'l'.code.toByte(); request[2] = 11; request[6] = 18; request[8] = 16
            "MIT-MAGIC-COOKIE-1".toByteArray().copyInto(request, 12)
            grant.copyInto(request, 32, 38 + length)
            try { socket.outputStream.write(request) } finally { request.fill(0) }
            val prefix = read(socket, 8)
            val size = ((prefix[6].toInt() and 255) or ((prefix[7].toInt() and 255) shl 8)) * 4
            check(size in 0..65536)
            read(socket, size)
            assertEquals(if (accepted) 1 else 0, prefix[0].toInt())
            return socket
        } catch (error: Throwable) { socket.close(); throw error }
    }
    @Test fun revocationDisconnectsOnlyItsClientsAndRejectsCookieReplay() = runBlocking {
        val owner = ready()
        val first = NodeX11Authorization.authorize("trusted")
        val second = NodeX11Authorization.authorize("untrusted")
        try {
            assertFalse(first.takeLast(16) == second.takeLast(16))
            connect(first, true).use { closed ->
                connect(second, true).use { kept ->
                    NodeX11Authorization.release(UUID.randomUUID().toString())
                    assertTrue(NodeX11Authorization.active(id(first)))
                    NodeX11Authorization.release(id(first))
                    assertEquals(-1, closed.inputStream.read())
                    assertFalse(NodeX11Authorization.active(id(first)))
                    assertTrue(owner.active())
                    assertTrue(NodeX11Authorization.active(id(second)))
                    connect(first, false).close()
                    kept.outputStream.write(byteArrayOf(43, 0, 1, 0)) // GetInputFocus, sequence 1.
                    val reply = read(kept, 32)
                    assertEquals(1, reply[0].toInt())
                    assertEquals(1, reply[2].toInt())
                    NodeX11Authorization.release(id(second))
                    assertEquals(-1, kept.inputStream.read())
                }
            }
            withTimeout(25_000) { owner.awaitClosed() }
            assertFalse(owner.directory.exists())
        } finally {
            first.fill(0); second.fill(0)
            NodeX11Authorization.remove(owner)
            owner.close(); withTimeout(25_000) { owner.awaitClosed() }
        }
    }
    @Test fun capacityRejectsWithoutRevokingOtherLeasesAndReleasedSlotsAreReusable() = runBlocking {
        val owner = ready()
        val grants = mutableListOf<ByteArray>()
        try {
            repeat(8) { grants.add(NodeX11Authorization.authorize(if (it % 2 == 0) "trusted" else "untrusted")) }
            assertFalse(NodeX11Authorization.available())
            try { NodeX11Authorization.authorize("trusted"); fail("Ninth lease must fail") }
            catch (_: IllegalStateException) { /* Bounded admission does not dispose other owners. */ }
            assertTrue(grants.all { NodeX11Authorization.active(id(it)) })
            NodeX11Authorization.release(id(grants[0]))
            assertTrue(NodeX11Authorization.available())
            grants.add(NodeX11Authorization.authorize("untrusted"))
            assertEquals(9, grants.map { id(it) }.toSet().size)
            assertFalse(NodeX11Authorization.available())
            assertTrue(grants.drop(1).all { NodeX11Authorization.active(id(it)) })
            grants.forEach { NodeX11Authorization.release(id(it)) }
            withTimeout(25_000) { owner.awaitClosed() }
            assertFalse(NodeX11Authorization.available())
        } finally {
            grants.forEach { it.fill(0) }
            NodeX11Authorization.remove(owner)
            owner.close(); withTimeout(25_000) { owner.awaitClosed() }
        }
    }
}
