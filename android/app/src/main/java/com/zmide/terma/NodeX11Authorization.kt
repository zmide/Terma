package com.zmide.terma

import java.util.UUID

/** Internal linked binding. Only an active native session owner may install the host. */
internal object NodeX11Authorization {
    internal interface Host {
        fun authorize(trusted: Boolean): ByteArray
        fun revoke(id: Long)
        fun active(): Boolean
        fun close()
    }
    private var host: Host? = null
    private var exclusiveOwner: String? = null
    private val leases = mutableMapOf<String, Long>()
    @Synchronized fun available() = exclusiveOwner == null && host?.active() == true && leases.size < 8
    @Synchronized internal fun install(value: NativeX11Session, exclusive: String? = null) {
        check(value.active() && host == null && leases.isEmpty())
        require(exclusive == null || UUID.fromString(exclusive).toString() == exclusive)
        host = value
        exclusiveOwner = exclusive
    }
    @Synchronized fun authorize(mode: String): ByteArray {
        require(mode == "trusted" || mode == "untrusted")
        check(available()) { "X11_UNAVAILABLE" }
        return authorizeLease(mode)
    }
    @Synchronized fun authorizeXdmcp(id: String): ByteArray {
        check(exclusiveOwner == id && leases.isEmpty() && host?.active() == true) { "X11_UNAVAILABLE" }
        return authorizeLease("trusted")
    }
    private fun authorizeLease(mode: String): ByteArray {
        val provider = checkNotNull(host)
        val descriptor = provider.authorize(mode == "trusted")
        try {
            check(descriptor.size in 23..128 && descriptor[0] == (if (mode == "trusted") 1 else 0).toByte()
                && descriptor.size == 2 + (descriptor[1].toInt() and 255) + 20)
            val authorization = (0..3).fold(0L) { value, index ->
                value or ((descriptor[descriptor.size - 4 + index].toLong() and 255) shl (index * 8))
            }
            check(authorization != 0L && authorization !in leases.values)
            val id = UUID.randomUUID().toString()
            // Preserve the existing Node descriptor. Native SECURITY IDs never cross into JS.
            val framed = ByteArray(36 + descriptor.size - 4)
            id.toByteArray(Charsets.US_ASCII).copyInto(framed)
            descriptor.copyInto(framed, 36, 0, descriptor.size - 4)
            leases[id] = authorization
            return framed
        } catch (error: Exception) { dispose(); throw error }
        finally { descriptor.fill(0) }
    }
    @Synchronized fun active(id: String) = leases.containsKey(id) && host?.active() == true
    @Synchronized fun release(id: String) {
        val authorization = leases[id] ?: return
        try {
            checkNotNull(host).revoke(authorization)
            leases.remove(id)
            if (leases.isEmpty()) dispose()
        } catch (error: Exception) { dispose(); throw error }
    }
    @Synchronized internal fun remove(value: NativeX11Session) { if (host === value) dispose() }
    @Synchronized fun dispose() {
        val previous = host
        host = null; exclusiveOwner = null; leases.clear()
        previous?.close()
    }
    fun requestXdmcp(source: String) = NodeXdmcpLaunch.request(source)
    fun xdmcpStatus(id: String) = NodeXdmcpLaunch.status(id)
    fun prepareXdmcp(id: String) = NodeXdmcpLaunch.prepare(id)
    fun connectedXdmcp(id: String) = NodeXdmcpLaunch.connected(id)
    fun finishXdmcp(id: String, result: Int) = NodeXdmcpLaunch.finish(id, result)
    fun shutdown() { NodeXdmcpLaunch.dispose(); dispose() }
}
