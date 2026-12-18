package com.zmide.terma

import org.junit.Assert.assertTrue
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** A loopback-only HTTP peer for native network boundary tests. */
internal class HttpFixture(private val serve: (Socket) -> Unit) : java.io.Closeable {
    private val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
    private val sockets = CopyOnWriteArrayList<Socket>()
    private val errors = CopyOnWriteArrayList<Throwable>()
    val requests = AtomicInteger()
    private val accept = thread(isDaemon = true) {
        try {
            while (!server.isClosed) {
                val socket = server.accept()
                sockets.add(socket)
                thread(isDaemon = true) {
                    try { socket.use { it.soTimeout = 10000; requests.incrementAndGet(); serve(it) } }
                    catch (error: Throwable) { if (!server.isClosed) errors.add(error) }
                }
            }
        } catch (error: java.io.IOException) { if (!server.isClosed) errors.add(error) }
    }
    fun session() = RuntimeSession("http://127.0.0.1:${server.localPort}", "fixture-cookie")
    fun source() = NativeDownloads.Source(session().origin + "/file", session())
    fun assertHealthy() { assertTrue(errors.toString(), errors.isEmpty()) }
    override fun close() {
        server.close()
        sockets.forEach { it.close() }
        accept.join(1000)
    }

    data class Request(val method: String, val uri: android.net.Uri, val headers: Map<String, String>, val body: ByteArray)
    companion object {
        fun readRequest(socket: Socket, limit: Int = 1024 * 1024): Request {
            val input = socket.getInputStream()
            fun line(): String {
                val result = StringBuilder()
                while (true) {
                    val char = input.read()
                    check(char >= 0 && result.length < 10000)
                    if (char == 10) return result.toString().removeSuffix("\r")
                    result.append(char.toChar())
                }
            }
            val first = line().split(' ')
            val headers = mutableMapOf<String, String>()
            while (true) {
                val header = line()
                if (header.isEmpty()) break
                check(headers.size < 100)
                headers[header.substringBefore(':').lowercase()] = header.substringAfter(':').trim()
            }
            val body = java.io.ByteArrayOutputStream()
            fun read(count: Int) {
                require(count >= 0 && body.size() + count <= limit)
                repeat(count) { body.write(input.read().also { check(it >= 0) }) }
            }
            if (headers["transfer-encoding"] == "chunked") {
                while (true) {
                    val size = line().substringBefore(';').toInt(16)
                    if (size == 0) { check(line().isEmpty()); break }
                    read(size); check(line().isEmpty())
                }
            } else read(headers["content-length"]?.toInt() ?: 0)
            return Request(first[0], android.net.Uri.parse(first[1]), headers, body.toByteArray())
        }
    }
}
