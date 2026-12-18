package com.zmide.terma

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** App-internal serial sessions; no Web bridge, permission request or arbitrary device path. */
internal class NativeUsbSerial(
    private val access: NativeUsbAccess,
    private val driver: Driver,
    private val ownsAccess: Boolean = false
) : AutoCloseable {
    enum class Parity { NONE, ODD, EVEN, MARK, SPACE }
    enum class Flow { NONE, RTS_CTS, XON_XOFF }
    data class Options(val baud: Int = 115200, val dataBits: Int = 8, val stopBits: Int = 1,
        val parity: Parity = Parity.NONE, val flow: Flow = Flow.NONE) {
        init { require(baud in 1..4_000_000 && dataBits in 5..8 && stopBits in 1..2) { "USB_SERIAL_INVALID" } }
    }
    interface Port : AutoCloseable {
        fun read(buffer: ByteArray, timeout: Int): Int
        /** A timeout may represent a partial write. It must never be retried automatically. */
        fun write(buffer: ByteArray, timeout: Int)
    }
    interface Driver { fun open(endpoint: NativeUsbAccess.Endpoint, portIndex: Int, options: Options): Port }
    private data class Session(val deviceId: String, val index: Int, val channel: UsbSerialChannel)
    private val sessions = mutableMapOf<Int, Session>()
    private val nextId = AtomicInteger()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val opening = ThreadPoolExecutor(MAX_SESSIONS, MAX_SESSIONS, 0, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue(MAX_SESSIONS),
        { task -> Thread(task, "terma-usb-open").apply { isDaemon = true } },
        ThreadPoolExecutor.AbortPolicy())
    private var closed = false

    init {
        scope.launch {
            access.state.collect {
                val invalid = synchronized(this@NativeUsbSerial) {
                    // A collector may have waited behind a new open; inspect the latest
                    // snapshot rather than closing it with an older queued notification.
                    val snapshot = access.state.value
                    sessions.values.filter { session ->
                        snapshot.failed || snapshot.devices.none { it.id == session.deviceId && it.permitted }
                    }.map { it.channel }
                }
                invalid.forEach { it.fail(UsbSerialChannel.Failure.ACCESS) }
            }
        }
    }

    /** Returns immediately; USB control operations run on a bounded worker pool. */
    @Synchronized
    fun open(deviceId: String, index: Int, options: Options): Int {
        check(!closed && sessions.size < MAX_SESSIONS && nextId.get() < Int.MAX_VALUE) { "USB_SERIAL_LIMIT" }
        val endpoint = access.resolve(deviceId) ?: error("USB_SERIAL_ACCESS")
        require(index >= 0 && index < (endpoint.serial?.ports ?: 0)) { "USB_SERIAL_INVALID" }
        check(sessions.values.none { it.deviceId == deviceId && it.index == index }) { "USB_SERIAL_BUSY" }
        val channel = UsbSerialChannel()
        val id = nextId.incrementAndGet()
        sessions[id] = Session(deviceId, index, channel)
        try {
            opening.execute {
                var port: Port? = null
                try {
                    if (access.resolve(deviceId) != endpoint || channel.state != UsbSerialChannel.State.OPENING)
                        return@execute channel.fail(UsbSerialChannel.Failure.ACCESS)
                    port = driver.open(endpoint, index, options)
                    if (access.resolve(deviceId) != endpoint) {
                        channel.fail(UsbSerialChannel.Failure.ACCESS)
                    } else {
                        channel.attach(port)
                        port = null // Channel now owns even a rejected/late result.
                    }
                } catch (_: Exception) {
                    channel.fail(UsbSerialChannel.Failure.IO)
                } finally {
                    port?.let {
                        try { it.close() } catch (_: Exception) { channel.fail(UsbSerialChannel.Failure.IO) }
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            sessions.remove(id)
            channel.close()
            error("USB_SERIAL_LIMIT")
        }
        return id
    }

    @Synchronized
    fun channel(id: Int): UsbSerialChannel = sessions[id]?.channel ?: error("USB_SERIAL_NOT_FOUND")

    fun close(id: Int) {
        val session = synchronized(this) { sessions.remove(id) }
        session?.channel?.close()
    }

    override fun close() {
        val channels = synchronized(this) {
            if (closed) return
            closed = true
            sessions.values.map { it.channel }.also { sessions.clear() }
        }
        scope.cancel()
        opening.shutdownNow()
        channels.forEach { it.close() }
        if (ownsAccess) access.close()
    }

    companion object {
        const val MAX_SESSIONS = 4
        fun create(context: Context) = NativeUsbSerial(NativeUsbAccess.create(context),
            AndroidUsbSerialDriver(context), ownsAccess = true)
    }
}
