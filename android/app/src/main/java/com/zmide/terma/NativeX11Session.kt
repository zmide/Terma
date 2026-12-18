package com.zmide.terma

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Binder
import android.os.DeadObjectException
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import android.view.Surface
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.selects.select

/** Owns one disposable native process and its private cache, without loading native code here. */
internal class NativeX11Session(
    context: Context,
    private val serviceType: Class<out X11SessionService> = X11SessionService::class.java,
    val geometry: X11Geometry = X11Geometry()
) : NodeX11Authorization.Host, AutoCloseable {
    companion object {
        private val ownership = AtomicReference<NativeX11Session?>()
        internal fun idle() = ownership.get() == null
    }
    enum class Stage { STARTING, READY, STOPPING, STOPPED, FAILED }
    data class State(val stage: Stage = Stage.STARTING, val code: String = "")
    private val context = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val started = AtomicBoolean()
    private val stopping = AtomicBoolean()
    private val connected = CompletableDeferred<IBinder>()
    private val disconnected = CompletableDeferred<Unit>()
    private val died = CompletableDeferred<Unit>()
    private val stopRequested = CompletableDeferred<Unit>()
    private val closed = CompletableDeferred<Unit>()
    private val owner = Binder()
    private val id = UUID.randomUUID().toString()
    internal val directory = File(context.cacheDir, "x11-$id")
    @Volatile private var endpoint: IBinder? = null
    private val mutableState = MutableStateFlow(State())
    val state = mutableState.asStateFlow()
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, service: IBinder) {
            if (connected.isCompleted) return // Never replay START on Android's automatic rebind.
            endpoint = service
            try {
                service.linkToDeath({ died.complete(Unit) }, 0)
                connected.complete(service)
            } catch (error: Exception) {
                connected.completeExceptionally(error)
                if (error is DeadObjectException || !service.isBinderAlive) died.complete(Unit)
            }
        }
        override fun onServiceDisconnected(name: ComponentName) { disconnected.complete(Unit) }
        override fun onBindingDied(name: ComponentName) {
            connected.completeExceptionally(IllegalStateException("X11_BINDING"))
            disconnected.complete(Unit)
        }
        override fun onNullBinding(name: ComponentName) {
            connected.completeExceptionally(IllegalStateException("X11_BINDING"))
            disconnected.complete(Unit)
        }
    }

    private fun <T> call(code: Int, write: (Parcel) -> Unit = {}, read: (Parcel) -> T): T {
        val input = Parcel.obtain(); val output = Parcel.obtain()
        try {
            input.writeInterfaceToken(X11SessionService.DESCRIPTOR); write(input)
            check(checkNotNull(endpoint).transact(code, input, output, 0))
            output.readException()
            return read(output).also { check(output.dataAvail() == 0) }
        } finally { input.recycle(); output.recycle() }
    }

    fun start() {
        if (!started.compareAndSet(false, true)) return
        scope.launch {
            var bound = false
            var requested = false
            var failure = ""
            var nativeDead = true
            try {
                check(!directory.exists())
                if (!stopping.get()) {
                    if (!ownership.compareAndSet(null, this@NativeX11Session)) {
                        failure = "X11_BUSY"
                        error(failure)
                    }
                    bound = withContext(Dispatchers.Main) {
                        context.bindService(Intent(context, serviceType), connection, Context.BIND_AUTO_CREATE)
                    }
                    check(bound)
                    withTimeout(15_000) { connected.await() }
                    nativeDead = false
                    if (!stopping.get()) {
                        requested = true
                        call(X11SessionService.START, {
                            it.writeString(id); it.writeStrongBinder(owner)
                            it.writeInt(geometry.width); it.writeInt(geometry.height)
                        }) {
                            check(it.readInt() != Process.myPid() && it.readInt() == Process.myUid())
                            check(it.createIntArray().contentEquals(geometry.metadata()))
                        }
                        if (!stopping.get()) {
                            if (died.isCompleted || disconnected.isCompleted) failure = "X11_CONNECTION"
                            else {
                                mutableState.value = State(Stage.READY)
                                select<Unit> {
                                    stopRequested.onAwait { }
                                    died.onAwait { failure = "X11_CONNECTION" }
                                    disconnected.onAwait { failure = "X11_CONNECTION" }
                                }
                            }
                        }
                    }
                }
            } catch (_: Exception) { if (!stopping.get() && failure.isEmpty()) failure = "X11_STARTUP" }
            finally {
                mutableState.value = State(Stage.STOPPING)
                if (endpoint?.isBinderAlive == true && requested) {
                    try { call(X11SessionService.STOP) { Unit } }
                    catch (_: DeadObjectException) { /* Native exit can beat its synchronous reply. */ }
                    catch (_: Exception) {
                        // A failed START may already have queued process exit. Only confirmed
                        // death below permits cleanup; a rejected STOP is not proof of failure.
                        if (endpoint?.isBinderAlive == false) died.complete(Unit)
                    }
                }
                if (bound) {
                    try { withContext(Dispatchers.Main) { context.unbindService(connection) } }
                    catch (_: Exception) { failure = "X11_CLEANUP" }
                }
                if (endpoint != null) {
                    nativeDead = !checkNotNull(endpoint).isBinderAlive ||
                        withTimeoutOrNull(10_000) { died.await(); true } == true
                }
                if (requested) {
                    if (nativeDead) {
                        try { X11KeyboardAssets.remove(context, directory) }
                        catch (_: Exception) { failure = "X11_CLEANUP" }
                    } else failure = "X11_CLEANUP"
                }
                if (nativeDead) ownership.compareAndSet(this@NativeX11Session, null)
                mutableState.value = if (failure.isEmpty()) State(Stage.STOPPED) else State(Stage.FAILED, failure)
                closed.complete(Unit)
                if (nativeDead) { endpoint = null; scope.cancel() }
                else scope.launch {
                    // Keep ownership while exit is unconfirmed. A late real Binder death
                    // permits cleanup and a fresh session without restarting the app.
                    died.await()
                    try { if (requested) X11KeyboardAssets.remove(context, directory) }
                    catch (_: Exception) { mutableState.value = State(Stage.FAILED, "X11_CLEANUP") }
                    finally {
                        ownership.compareAndSet(this@NativeX11Session, null)
                        endpoint = null
                        scope.cancel()
                    }
                }
            }
        }
    }

    override fun active() = state.value.stage == Stage.READY && !stopping.get() &&
        !disconnected.isCompleted && !died.isCompleted && endpoint?.isBinderAlive == true
    override fun authorize(trusted: Boolean): ByteArray {
        check(active()) { "X11_UNAVAILABLE" }
        return try {
            call(X11SessionService.GRANT, { it.writeInt(if (trusted) 1 else 0) }) {
                val bytes = checkNotNull(it.createByteArray())
                try {
                    check(bytes.size in 23..128 && bytes[0] == (if (trusted) 1 else 0).toByte() &&
                        bytes.size == 22 + (bytes[1].toInt() and 255))
                    check(String(bytes, 2, bytes[1].toInt() and 255, Charsets.UTF_8) ==
                        File(directory, "run/client.sock").absolutePath)
                    bytes
                } catch (error: Exception) { bytes.fill(0); throw error }
            }
        } catch (error: Exception) { close(); throw error }
    }
    override fun revoke(id: Long) {
        check(active() && id in 1..0xffffffffL)
        try { check(call(X11SessionService.REVOKE, { it.writeLong(id) }) { it.readInt() } == 0) }
        catch (error: Exception) { close(); throw error }
    }
    fun surface(surface: Surface?): Int {
        check(active())
        return call(X11SessionService.SURFACE, {
            it.writeInt(if (surface == null) 0 else 1); surface?.writeToParcel(it, 0)
        }) { it.readInt() }
    }
    fun input(type: Int, code: Int, value: Int, x: Int = 0, y: Int = 0): Int {
        check(active())
        return call(X11SessionService.INPUT, {
            for (number in intArrayOf(type, code, value, x, y)) it.writeInt(number)
        }) { it.readInt() }
    }
    override fun close() {
        stopping.set(true)
        stopRequested.complete(Unit)
        start() // Also completes a close issued before start without binding or creating assets.
    }
    suspend fun awaitClosed() { closed.await() }
}
