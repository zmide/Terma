package com.zmide.terma

import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicReference

/** Full protocol peer, packaged in androidTest only, bound to emulator loopback. */
internal object RdpProtocolFixture {
    init {
        val context = InstrumentationRegistry.getInstrumentation().context
        System.load(File(context.applicationInfo.nativeLibraryDir, "libterma-rdp-fixture.so").absolutePath)
    }
    private external fun serve(descriptor: Int, certificate: String, privateKey: String, sam: String?)
    external fun control(command: Int)
    external fun inspect(): IntArray
    external fun events(): IntArray
    external fun checkBuffers(): Int
    external fun checkCursor(): Int
    external fun checkCursorInversion(): Int
    external fun clipboardCommand(command: Int, text: CharArray? = null)
    external fun clipboardInspect(): IntArray
    external fun clipboardBytes(): ByteArray
    external fun displayCommand(command: Int)
    external fun displayInspect(): IntArray
    external fun audioCommand(command: Int)
    external fun audioInspect(): IntArray

    class Peer(nla: Boolean = false) : AutoCloseable {
        private val context = InstrumentationRegistry.getInstrumentation().targetContext
        // Public synthetic NT hash for "password", never a user's credential.
        // NLA mode disables the anonymous TLS fallback and authenticates through WinPR SAM.
        private val sam = if (nla) File.createTempFile("rdp-fixture-", ".sam", context.cacheDir).apply {
            setReadable(false, false); setWritable(false, false)
            check(setReadable(true, true) && setWritable(true, true))
            writeText("fixture:TERMA::8846f7eaee8fb117ad06bdd830b7586c:\n")
        } else null
        // Native launch tests enter credentials and capture the IME before connecting.
        // Keep this bounded listener alive through those UI steps on slower emulators.
        private val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).apply { soTimeout = 60000 }
        val port: Int get() = server.localPort
        private val socket = AtomicReference<Socket?>()
        private val failure = AtomicReference<Throwable?>()
        private val worker = Thread {
            try {
                val accepted = server.accept()
                socket.set(accepted)
                val descriptor = ParcelFileDescriptor.fromSocket(accepted).detachFd()
                serve(descriptor, File(context.cacheDir, "rdp-fixture-cert.pem").absolutePath,
                    File(context.cacheDir, "rdp-fixture-key.pem").absolutePath, sam?.absolutePath)
            } catch (error: Throwable) {
                if (!server.isClosed) failure.set(error)
            } finally { socket.getAndSet(null)?.close() }
        }.apply { name = "rdp-test-peer"; start() }

        override fun close() {
            control(0)
            server.close()
            socket.get()?.close()
            worker.join(10000)
            check(!worker.isAlive) { "RDP fixture worker did not stop" }
            check(sam == null || sam.delete()) { "RDP fixture SAM was not removed" }
            failure.get()?.let { throw AssertionError("RDP fixture failed", it) }
            check(inspect()[2] == 0) { "RDP fixture initialization failed" }
        }
    }
}
