package com.zmide.terma

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.UUID

/** USB permission stays owned by Android. This module never opens a device or exposes a Web bridge. */
internal class NativeUsbAccess(
    private val platform: Platform,
    private val elapsed: () -> Long = SystemClock::elapsedRealtime
) : AutoCloseable {
    internal data class Serial(val driver: String, val ports: Int)
    internal data class Endpoint(val identity: String, val vendorId: Int, val productId: Int,
        val interfaces: Int, val label: String, val serial: Serial? = null)
    internal interface Platform : AutoCloseable {
        val supported: Boolean
        fun watch(changed: () -> Unit)
        fun scan(): List<Endpoint>
        fun permitted(endpoint: Endpoint): Boolean
        fun request(endpoint: Endpoint, nonce: String, result: (String) -> Unit)
        fun cancel()
    }
    enum class Event { NONE, ALLOWED, DENIED, DETACHED, TIMED_OUT, FAILED }
    data class Device(val id: String, val label: String, val vendorId: Int, val productId: Int,
        val interfaces: Int, val permitted: Boolean, val serial: Serial? = null)
    data class Snapshot(val supported: Boolean, val devices: List<Device> = emptyList(),
        val pendingId: String? = null, val event: Event = Event.NONE, val failed: Boolean = false)
    private data class Entry(val id: String, val endpoint: Endpoint)
    private data class Request(val entry: Entry, val nonce: String, val since: Long)
    private val mutableState = MutableStateFlow(Snapshot(platform.supported))
    val state = mutableState.asStateFlow()
    private var entries = emptyList<Entry>()
    private var pending: Request? = null
    private var closed = false
    private var watching = false

    init { refresh() }

    @Synchronized
    fun refresh() {
        if (closed) return
        try {
            if (!watching) { platform.watch(::refresh); watching = true }
            val attached = if (platform.supported) platform.scan() else emptyList()
            require(attached.size <= MAX_DEVICES && attached.map { it.identity }.toSet().size == attached.size)
            require(attached.all { it.identity.isNotEmpty() && it.vendorId in 0..65535 &&
                it.productId in 0..65535 && it.interfaces in 0..255 &&
                (it.serial == null || (it.serial.ports in 1..16 &&
                    it.serial.driver.matches(Regex("[A-Za-z0-9]{1,40}")))) })
            entries = attached.map { endpoint ->
                Entry(entries.find { it.endpoint.identity == endpoint.identity }?.id
                    ?: UUID.randomUUID().toString(), endpoint)
            }
            val devices = entries.map { entry -> entry.endpoint.let {
                Device(entry.id, safeLabel(it.label), it.vendorId, it.productId, it.interfaces,
                    platform.permitted(it), it.serial)
            } }
            var event = Event.NONE
            pending?.let { request ->
                val current = devices.find { it.id == request.entry.id }
                val completion = when {
                    current == null -> Event.DETACHED
                    current.permitted -> Event.ALLOWED
                    elapsed() - request.since >= PERMISSION_TIMEOUT_MS -> Event.TIMED_OUT
                    else -> null
                }
                if (completion != null) { finishPending(); event = completion }
            }
            mutableState.value = Snapshot(platform.supported, devices, pending?.entry?.id, event)
        } catch (_: Exception) {
            finishPending()
            mutableState.value = mutableState.value.copy(pendingId = null, event = Event.FAILED, failed = true)
        }
    }

    @Synchronized
    fun authorize(id: String): Boolean {
        if (closed || pending != null) return false
        refresh()
        if (mutableState.value.failed) return false
        val entry = entries.find { it.id == id } ?: return false
        if (mutableState.value.devices.find { it.id == id }?.permitted != false) return false
        val request = Request(entry, UUID.randomUUID().toString(), elapsed())
        pending = request
        mutableState.value = mutableState.value.copy(pendingId = id, event = Event.NONE)
        return try {
            platform.request(entry.endpoint, request.nonce, ::permissionResult)
            true
        } catch (_: Exception) {
            finishPending()
            mutableState.value = mutableState.value.copy(pendingId = null, event = Event.FAILED, failed = true)
            false
        }
    }

    @Synchronized
    private fun permissionResult(nonce: String) {
        if (closed || pending?.nonce != nonce) return
        val id = pending!!.entry.id
        refresh()
        if (pending != null) {
            // A broadcast is only a wake-up signal. Its extras cannot grant access.
            finishPending()
            mutableState.value = mutableState.value.copy(pendingId = null,
                event = if (mutableState.value.devices.any { it.id == id && it.permitted })
                    Event.ALLOWED else Event.DENIED)
        }
    }

    private fun finishPending() { pending = null; platform.cancel() }

    /** App-internal capability lookup, with a fresh framework permission check. */
    @Synchronized
    internal fun resolve(id: String): Endpoint? {
        if (closed) return null
        refresh()
        if (mutableState.value.failed || mutableState.value.devices.none { it.id == id && it.permitted })
            return null
        return entries.find { it.id == id }?.endpoint
    }

    @Synchronized
    override fun close() {
        if (closed) return
        closed = true
        finishPending()
        entries = emptyList()
        platform.close()
        mutableState.value = Snapshot(platform.supported)
    }

    companion object {
        const val MAX_DEVICES = 64
        const val PERMISSION_TIMEOUT_MS = 60_000L
        fun safeLabel(value: String): String = value.filter {
            !it.isISOControl() && Character.getType(it) != Character.FORMAT.toInt()
        }.trim().take(80)
        fun create(context: Context) = NativeUsbAccess(AndroidUsbPlatform(context.applicationContext))
    }
}

/** Framework metadata, descriptor-only driver detection and explicit permission requests; no device IO. */
private class AndroidUsbPlatform(private val context: Context) : NativeUsbAccess.Platform {
    private val manager = context.getSystemService(UsbManager::class.java)
    override val supported = context.packageManager.hasSystemFeature(PackageManager.FEATURE_USB_HOST)
    private var watchReceiver: BroadcastReceiver? = null
    private var permissionReceiver: BroadcastReceiver? = null
    private var permissionIntent: PendingIntent? = null

    override fun watch(changed: () -> Unit) {
        check(watchReceiver == null)
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) { changed() }
        }
        register(receiver, IntentFilter().apply {
            addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
        })
        watchReceiver = receiver
    }

    override fun scan(): List<NativeUsbAccess.Endpoint> =
        manager.deviceList.values.map(AndroidUsbSerialDriver::describe).sortedBy { it.identity }

    private fun current(endpoint: NativeUsbAccess.Endpoint): UsbDevice? =
        AndroidUsbSerialDriver.current(manager, endpoint)

    override fun permitted(endpoint: NativeUsbAccess.Endpoint) =
        current(endpoint)?.let(manager::hasPermission) == true

    override fun request(endpoint: NativeUsbAccess.Endpoint, nonce: String, result: (String) -> Unit) {
        check(permissionReceiver == null)
        val device = current(endpoint) ?: error("USB device detached")
        val action = "${context.packageName}.USB_PERMISSION.$nonce"
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (intent.action == action) result(nonce)
            }
        }
        register(receiver, IntentFilter(action))
        permissionReceiver = receiver
        val intent = PendingIntent.getBroadcast(context, 0, Intent(action).setPackage(context.packageName),
            PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        permissionIntent = intent
        manager.requestPermission(device, intent)
    }

    private fun register(receiver: BroadcastReceiver, filter: IntentFilter) {
        ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun cancel() {
        permissionIntent?.cancel()
        permissionIntent = null
        permissionReceiver?.let { context.unregisterReceiver(it) }
        permissionReceiver = null
    }

    override fun close() {
        cancel()
        watchReceiver?.let { context.unregisterReceiver(it) }
        watchReceiver = null
    }
}
