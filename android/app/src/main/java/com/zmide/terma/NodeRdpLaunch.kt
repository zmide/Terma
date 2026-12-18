package com.zmide.terma

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicReference

/** Private linked-binding target. No Intent, exported component or WebView bridge. */
internal object NodeRdpLaunch {
    private var owner: Any? = null
    private var foreground = false
    private var workspace = false
    private val mutableRequest = MutableStateFlow<Launch?>(null)
    val current = mutableRequest.asStateFlow()

    class Launch internal constructor(
        val host: String, val port: Int, val username: String, val domain: String,
        val width: Int, val height: Int, val adminSession: Boolean, val clipboard: Boolean,
        val audio: RdpAudioMode, val fullscreen: Boolean, val dynamicDisplay: Boolean, private var secret: ByteArray,
        private val deadline: Long
    ) : AutoCloseable {
        val hasSavedPassword = secret.isNotEmpty()
        private val mutableClosed = MutableStateFlow(false)
        val closed = mutableClosed.asStateFlow()
        private var session: NativeRdpSession? = null

        fun connect(user: String, realm: String, password: ByteArray): NativeRdpSession = synchronized(NodeRdpLaunch) {
            try {
                check(mutableRequest.value === this && foreground && !closed.value && session == null
                    && SystemClock.elapsedRealtime() < deadline) { "RDP_CLOSED" }
                require(validText(user, 1024) && validText(realm, 253) && validSecret(password)) { "RDP_INVALID" }
                require(!hasSavedPassword || (user == username && realm == domain)) { "RDP_INVALID" }
                val bytes = if (hasSavedPassword) secret else password
                NativeRdpSession(host, port, user, bytes, realm, width, height, adminSession, clipboard, audio, dynamicDisplay).also {
                    session = it
                    secret.fill(0); secret = ByteArray(0)
                }
            } finally { password.fill(0) }
        }
        internal fun expire() = synchronized(NodeRdpLaunch) {
            if (session == null) close()
        }
        override fun close(): Unit = synchronized(NodeRdpLaunch) {
            secret.fill(0); secret = ByteArray(0)
            mutableClosed.value = true
            session?.stop()
        }
    }

    @Synchronized fun foreground(activity: Any, active: Boolean) {
        if (active) {
            if (owner !== activity) { clear() }
            owner = activity
            foreground = true
        } else if (owner === activity) {
            foreground = false; workspace = false
            mutableRequest.value?.close()
        }
    }
    @Synchronized fun workspace(activity: Any, available: Boolean) {
        if (owner === activity) workspace = available
    }
    @Synchronized fun dismiss(launch: Launch) {
        launch.close()
        if (mutableRequest.value === launch) { mutableRequest.value = null; NativeRemoteLaunchOwnership.release(launch) }
    }
    @Synchronized fun detach(activity: Any) {
        if (owner !== activity) return
        dispose()
        owner = null
    }
    @Synchronized fun dispose() {
        foreground = false; workspace = false
        clear()
    }
    private fun clear() {
        mutableRequest.value?.let { it.close(); NativeRemoteLaunchOwnership.release(it) }
        mutableRequest.value = null
    }

    /** Stable numeric outcome only. The caller's secret is consumed even on rejection. */
    @Synchronized fun request(source: String, password: ByteArray): Int {
        try {
            if (!foreground || !workspace) return 2
            if (mutableRequest.value != null) return 1
            require(source.length <= 4096 && validSecret(password))
            val value = JSONObject(source)
            require(value.keys().asSequence().toSet() == setOf("host", "port", "username", "domain", "width", "height",
                "adminSession", "clipboard", "audio", "fullscreen", "dynamicDisplay"))
            fun text(key: String): String = (value.get(key) as? String) ?: error("RDP_INVALID")
            fun integer(key: String): Int = (value.get(key) as? Int) ?: error("RDP_INVALID")
            fun boolean(key: String): Boolean = (value.get(key) as? Boolean) ?: error("RDP_INVALID")
            val host = text("host")
            val user = text("username")
            val domain = text("domain")
            val port = integer("port")
            val width = integer("width")
            val height = integer("height")
            val adminSession = boolean("adminSession")
            val clipboard = boolean("clipboard")
            val audio = RdpAudioMode.parse(text("audio"))
            val fullscreen = boolean("fullscreen")
            val dynamicDisplay = boolean("dynamicDisplay")
            require(validText(host, 253) && host.isNotEmpty()
                && host.none { it.isWhitespace() || it in "/\\?#@[]" }
                && validText(user, 1024) && validText(domain, 253)
                && port in 1..65535 && NativeRdpCore.validDimensions(width, height)
                && !(fullscreen && dynamicDisplay))
            val launch = Launch(host, port, user, domain, width, height, adminSession, clipboard, audio, fullscreen, dynamicDisplay, password.copyOf(),
                SystemClock.elapsedRealtime() + 60_000)
            if (!NativeRemoteLaunchOwnership.acquire(launch)) { launch.close(); return 1 }
            mutableRequest.value = launch
            Handler(Looper.getMainLooper()).postDelayed({ launch.expire() }, 60_000)
            return 0
        } catch (_: Exception) { return 3 }
        finally { password.fill(0) }
    }

    private fun validText(value: String, maxBytes: Int) =
        value.toByteArray(Charsets.UTF_8).size <= maxBytes && value.none { it == '\u0000' || it == '\r' || it == '\n' }
    private fun validSecret(value: ByteArray) = value.size <= 8192 && value.none { it == 0.toByte() }
}

/** RDP and XDMCP share one native confirmation surface; acquire before publishing either request. */
internal object NativeRemoteLaunchOwnership {
    private val owner = AtomicReference<Any?>()
    fun acquire(value: Any) = owner.compareAndSet(null, value)
    fun release(value: Any) { owner.compareAndSet(value, null) }
}
