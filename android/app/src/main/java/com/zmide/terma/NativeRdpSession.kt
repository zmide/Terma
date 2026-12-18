package com.zmide.terma

import android.graphics.Bitmap
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.atomic.AtomicBoolean

/** One foreground desktop. Secrets and certificate consent never survive a connection. */
internal class NativeRdpSession(
    val host: String,
    val port: Int,
    username: String,
    password: ByteArray,
    domain: String = "",
    width: Int = 1280,
    height: Int = 720,
    private val adminSession: Boolean = false,
    val clipboardEnabled: Boolean = true,
    val audioMode: RdpAudioMode = RdpAudioMode.OFF,
    val dynamicDisplay: Boolean = false
) : AutoCloseable {
    enum class Stage { STARTING, CERTIFICATE, CONNECTED, STOPPED, FAILED }
    data class State(val stage: Stage = Stage.STARTING, val fingerprint: String = "", val code: String = "")
    private val mutableState = MutableStateFlow(State())
    val state = mutableState.asStateFlow()
    private val lock = Any()
    private val started = AtomicBoolean(false)
    private val stopping = AtomicBoolean(false)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var handle = 0L
    private var stopFailure = ""
    // The constructor consumes the caller's array. No password is saved in UI state.
    private val secret = password.copyOf().also { password.fill(0) }
    private val user = username.toByteArray(Charsets.UTF_8)
    private val realm = domain.toByteArray(Charsets.UTF_8)
    private val desktopWidth = width
    private val desktopHeight = height

    private fun snapshot(id: Long): State {
        val fields = NativeRdpCore.snapshot(id).split(':')
        val stage = when (fields[0]) {
            "2" -> Stage.CERTIFICATE
            "3" -> Stage.CONNECTED
            "4" -> Stage.STOPPED
            "5" -> Stage.FAILED
            else -> Stage.STARTING
        }
        return State(stage, if (stage == Stage.CERTIFICATE) fields[2] else "",
            if (stage == Stage.FAILED) fields[4] else "")
    }

    fun start() {
        if (!started.compareAndSet(false, true) || stopping.get()) return
        scope.launch {
            var id = 0L
            var failure = ""
            var monitor: Job? = null
            try {
                synchronized(lock) {
                    if (!stopping.get()) {
                        id = NativeRdpCore.create(host.toByteArray(Charsets.UTF_8), port, user, secret, realm,
                            desktopWidth, desktopHeight, adminSession, clipboardEnabled, audioMode.wire, dynamicDisplay)
                        handle = id
                    }
                    secret.fill(0)
                }
                if (id != 0L) {
                    monitor = scope.launch {
                        while (isActive) {
                            synchronized(lock) {
                                if (handle == id && !stopping.get()) {
                                    mutableState.value = snapshot(id)
                                }
                            }
                            delay(50)
                        }
                    }
                    NativeRdpCore.run(id)
                    failure = if (!stopping.get()) snapshot(id).code.ifEmpty { "RDP_CONNECTION" } else ""
                }
            } catch (_: LinkageError) { failure = "RDP_UNAVAILABLE" }
            catch (_: Exception) { failure = "RDP_CONNECTION" }
            finally {
                monitor?.cancelAndJoin()
                synchronized(lock) {
                    secret.fill(0)
                    if (id != 0L) {
                        NativeRdpCore.stop(id)
                        check(NativeRdpCore.release(id)) { "RDP worker retained its session" }
                    }
                    handle = 0
                    // A user's stop wins even if the native worker finished at the same instant.
                    mutableState.value = if (stopFailure.isNotEmpty()) State(Stage.FAILED, code = stopFailure)
                        else if (stopping.get() || failure.isEmpty()) State(Stage.STOPPED)
                        else State(Stage.FAILED, code = failure)
                }
                scope.cancel()
            }
        }
    }

    fun confirm(fingerprint: String, accept: Boolean): Boolean = synchronized(lock) {
        val confirmed = handle != 0L && !stopping.get() && mutableState.value.stage == Stage.CERTIFICATE
            && NativeRdpCore.confirm(handle, fingerprint, accept)
        if (confirmed && !accept) stop()
        confirmed
    }

    fun frameInfo(): LongArray = synchronized(lock) {
        if (handle == 0L || stopping.get()) longArrayOf(0, 0, 0) else NativeRdpCore.frameInfo(handle)
    }
    fun readFrame(bitmap: Bitmap, after: Long): Long = synchronized(lock) {
        if (handle == 0L || stopping.get()) 0 else NativeRdpCore.readFrame(handle, bitmap, after)
    }
    fun input(events: IntArray): Boolean = synchronized(lock) {
        if (handle == 0L || stopping.get() || mutableState.value.stage != Stage.CONNECTED) return false
        val accepted = NativeRdpCore.input(handle, events)
        // A failed transition may be a resize race or capacity failure. Do not leave a remote key held.
        if (!accepted) stop()
        accepted
    }
    fun displayStatus(): Int = synchronized(lock) {
        if (handle == 0L || stopping.get()) 0 else NativeRdpCore.displayStatus(handle)
    }
    fun resize(width: Int, height: Int): Boolean = synchronized(lock) {
        handle != 0L && !stopping.get() && mutableState.value.stage == Stage.CONNECTED
            && NativeRdpCore.resize(handle, width, height)
    }
    fun key(scanCode: Int): Boolean = keys(scanCode)
    fun command(command: RdpKeyCommand): Boolean = keys(*command.scanCodes())

    fun clipboardStatus(): IntArray = synchronized(lock) {
        if (handle == 0L || stopping.get() || mutableState.value.stage != Stage.CONNECTED) IntArray(5)
        else NativeRdpCore.clipboardStatus(handle)
    }
    /** Consumes the caller's array on success or rejection. No implicit OS clipboard reads. */
    fun clipboardSend(text: CharArray): Boolean = try {
        synchronized(lock) {
            handle != 0L && !stopping.get() && mutableState.value.stage == Stage.CONNECTED
                && NativeRdpCore.clipboardSend(handle, text)
        }
    } finally { text.fill('\u0000') }
    fun clipboardRequest(): Boolean = synchronized(lock) {
        handle != 0L && !stopping.get() && mutableState.value.stage == Stage.CONNECTED
            && NativeRdpCore.clipboardRequest(handle)
    }
    fun clipboardTake(): CharArray? = synchronized(lock) {
        if (handle == 0L || stopping.get() || mutableState.value.stage != Stage.CONNECTED) null
        else NativeRdpCore.clipboardTake(handle)
    }
    fun clipboardCancel() = synchronized(lock) {
        if (handle != 0L && !stopping.get()) NativeRdpCore.clipboardCancel(handle)
    }

    /** One queue insertion holds the entire chord, including releases in reverse order. */
    internal fun keys(vararg scanCodes: Int): Boolean {
        if (scanCodes.isEmpty() || scanCodes.size > 3 || scanCodes.distinct().size != scanCodes.size
            || scanCodes.any { it !in 1..0x1ff || (it and 0xff) !in 1..0x7f }) return false
        val events = IntArray(scanCodes.size * 8)
        for (index in scanCodes.indices) {
            events[index * 4] = 4
            events[index * 4 + 1] = scanCodes[index]
            val up = (scanCodes.size * 2 - index - 1) * 4
            events[up] = 5
            events[up + 1] = scanCodes[index]
        }
        return input(events)
    }

    fun text(value: String): Boolean {
        if (remoteTextCodePoints(value) == null) return false
        // Each chunk ends between Unicode code points and fits one native batch.
        var index = 0
        while (index < value.length) {
            var end = minOf(index + 32, value.length)
            if (Character.isHighSurrogate(value[end - 1])) end--
            val events = IntArray((end - index) * 8)
            for (offset in index until end) {
                val target = (offset - index) * 8
                events[target] = 6; events[target + 1] = value[offset].code
                events[target + 4] = 7; events[target + 5] = value[offset].code
            }
            if (!input(events)) return false
            index = end
        }
        return true
    }

    fun stopForAudioFocus() = synchronized(lock) {
        stopFailure = "RDP_AUDIO_FOCUS"
        stop()
    }
    fun stop() {
        stopping.set(true)
        synchronized(lock) {
            secret.fill(0)
            if (handle != 0L) NativeRdpCore.stop(handle)
            else mutableState.value = if (stopFailure.isEmpty()) State(Stage.STOPPED)
                else State(Stage.FAILED, code = stopFailure)
        }
        if (!started.get()) scope.cancel()
    }
    override fun close() = stop()
}
