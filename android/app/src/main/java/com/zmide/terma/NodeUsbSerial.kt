package com.zmide.terma

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Private Node binding target, never registered with WebView. No permission request API. */
internal class NodeUsbSerial(
    private val access: NativeUsbAccess,
    private val serial: NativeUsbSerial
) {
    // Closing entries retain their capacity until the driver actually returns.
    private val owned = mutableMapOf<Int, Boolean>()
    private var disposed = false
    private val closing = ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue(5), { task -> Thread(task, "terma-usb-close").apply { isDaemon = true } },
        ThreadPoolExecutor.AbortPolicy())

    @Synchronized
    fun request(source: String): String = try {
        require(source.length <= 8192)
        val value = JSONObject(source)
        val result = when (value.getString("action")) {
            "list" -> {
                check(!disposed) { "USB_SERIAL_CLOSED" }
                access.refresh()
                val snapshot = access.state.value
                check(!snapshot.failed) { "USB_SERIAL_ACCESS" }
                val ports = JSONArray()
                for (device in snapshot.devices) {
                    val description = device.serial ?: continue
                    for (index in 0 until description.ports) ports.put(JSONObject()
                        .put("path", "usb:${device.id}:$index").put("manufacturer", description.driver)
                        .put("friendlyName", "${device.label} · ${index + 1}")
                        .put("vendorId", device.vendorId.toString(16).padStart(4, '0'))
                        .put("productId", device.productId.toString(16).padStart(4, '0'))
                        .put("permitted", device.permitted))
                }
                JSONObject().put("ports", ports)
            }
            "open" -> {
                check(!disposed && owned.size < NativeUsbSerial.MAX_SESSIONS) { "USB_SERIAL_LIMIT" }
                val device = value.getString("device")
                require(device.matches(Regex("[a-f0-9-]{36}")))
                val options = NativeUsbSerial.Options(integer(value, "baud"), integer(value, "data"),
                    integer(value, "stop"),
                    NativeUsbSerial.Parity.entries.getOrNull(integer(value, "parity")) ?: error("USB_SERIAL_INVALID"),
                    NativeUsbSerial.Flow.entries.getOrNull(integer(value, "flow")) ?: error("USB_SERIAL_INVALID"))
                val id = serial.open(device, integer(value, "port"), options)
                owned[id] = false
                JSONObject().put("id", id)
            }
            "status" -> {
                val channel = channel(integer(value, "id"))
                JSONObject().put("state", channel.state.name)
                    .put("failure", channel.failure?.let { "USB_SERIAL_${it.name}" } ?: "")
            }
            "close" -> { close(integer(value, "id")); JSONObject() }
            "dispose" -> { dispose(); JSONObject() }
            else -> error("USB_SERIAL_INVALID")
        }
        result.toString()
    } catch (error: Exception) {
        val code = error.message?.takeIf { it.matches(Regex(
            "USB_SERIAL_(INVALID|ACCESS|BUSY|LIMIT|NOT_FOUND|CLOSED|IO|OVERFLOW)")) } ?: "USB_SERIAL_INVALID"
        JSONObject().put("error", code).toString()
    }

    private fun integer(value: JSONObject, key: String): Int {
        val number = value.get(key)
        require(number is Int) { "USB_SERIAL_INVALID" }
        return number
    }

    @Synchronized private fun channel(id: Int): UsbSerialChannel {
        check(!disposed && owned[id] == false) { "USB_SERIAL_NOT_FOUND" }
        return serial.channel(id)
    }
    fun read(id: Int): ByteArray = channel(id).read()
    fun write(id: Int, bytes: ByteArray) = channel(id).write(bytes)

    @Synchronized private fun close(id: Int) {
        if (owned[id] != false) return
        owned[id] = true
        closing.execute {
            try { serial.close(id) }
            finally { synchronized(this) { owned.remove(id) } }
        }
    }

    @Synchronized private fun dispose() {
        if (disposed) return
        disposed = true
        owned.keys.toList().forEach(::close)
        closing.execute { try { serial.close() } finally { access.close() } }
        closing.shutdown()
    }

    companion object {
        @JvmStatic fun create(context: Context): NodeUsbSerial {
            val access = NativeUsbAccess.create(context.applicationContext)
            return NodeUsbSerial(access, NativeUsbSerial(access, AndroidUsbSerialDriver(context.applicationContext)))
        }
    }
}
