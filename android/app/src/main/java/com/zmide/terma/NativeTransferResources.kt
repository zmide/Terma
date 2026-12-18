package com.zmide.terma

import android.util.Log
import kotlinx.coroutines.*
import java.io.Closeable
import java.net.HttpURLConnection
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/** Each transfer owns its streams. Provider close/disconnect must never block the UI thread. */
internal class NativeTransferResources {
    private val cancelled = AtomicBoolean()
    private val streams = ConcurrentHashMap.newKeySet<Closeable>()
    private val connection = AtomicReference<HttpURLConnection?>()

    fun track(request: HttpURLConnection) {
        connection.set(request)
        if (cancelled.get()) {
            disconnect(request)
            throw CancellationException("Transfer stopped")
        }
    }

    fun disconnect(request: HttpURLConnection) {
        connection.compareAndSet(request, null)
        request.disconnect()
    }

    suspend fun <T : Closeable?, R> use(stream: T, action: suspend (T) -> R): R {
        if (stream != null) streams.add(stream)
        var failure: Throwable? = null
        try {
            if (cancelled.get()) throw CancellationException("Transfer stopped")
            return action(stream)
        } catch (error: Throwable) {
            failure = error
            throw error
        } finally {
            if (stream != null && streams.remove(stream)) {
                try { stream.close() }
                catch (error: Throwable) {
                    if (failure == null) throw error
                    failure.addSuppressed(error)
                }
            }
        }
    }

    fun cancel() {
        cancelled.set(true)
        // Separate workers: a provider's blocked close must not prevent network abort,
        // nor may a blocked disconnect prevent closing the selected document.
        connection.getAndSet(null)?.let { request -> cleanupScope.launch { request.disconnect() } }
        for (stream in streams) {
            if (streams.remove(stream)) cleanupScope.launch { closeDocument(stream) }
        }
    }

    fun close() {
        cancelled.set(true)
        connection.getAndSet(null)?.disconnect()
        for (stream in streams) if (streams.remove(stream)) closeDocument(stream)
    }

    private fun closeDocument(stream: Closeable) {
        try { stream.close() }
        catch (_: Exception) { Log.w("TermaTransfers", "Could not close a transfer document") }
    }

    private companion object {
        val cleanupScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}
