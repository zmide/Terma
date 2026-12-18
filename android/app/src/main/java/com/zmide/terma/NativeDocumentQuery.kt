package com.zmide.terma

import android.content.ContentResolver
import android.net.Uri
import android.os.CancellationSignal
import android.os.OperationCanceledException
import java.io.InputStream
import kotlinx.coroutines.*
import kotlin.coroutines.coroutineContext

/** Cancels cooperative provider calls without invoking provider code on the UI thread. */
internal object NativeDocumentQuery {
    suspend fun <T> read(action: (CancellationSignal) -> T): T = query { action(it) }

    /** Keep opening and stream ownership in the same coroutine so late results cannot escape cancellation. */
    suspend fun <M, T> useInput(resources: NativeTransferResources,
        open: (CancellationSignal) -> Pair<M, InputStream>,
        action: suspend (M, InputStream) -> T): T = query { signal ->
        val (metadata, input) = open(signal)
        resources.use(input) {
            coroutineContext.ensureActive()
            signal.throwIfCanceled()
            action(metadata, it)
        }
    }

    fun openInput(resolver: ContentResolver, uri: Uri, signal: CancellationSignal): InputStream {
        require(uri.scheme == "content" && !uri.authority.isNullOrBlank() &&
            uri.userInfo == null && uri.query == null && uri.fragment == null &&
            uri.toString().length <= 8192)
        signal.throwIfCanceled()
        val descriptor = resolver.openAssetFileDescriptor(uri, "r", signal) ?: throw java.io.FileNotFoundException()
        try {
            signal.throwIfCanceled()
            return descriptor.createInputStream()
        } catch (error: Throwable) {
            try { descriptor.close() } catch (cleanup: Throwable) { error.addSuppressed(cleanup) }
            throw error
        }
    }

    private suspend fun <T> query(action: suspend (CancellationSignal) -> T): T = withContext(Dispatchers.IO) {
        val owner = coroutineContext
        val signal = CancellationSignal()
        val watcher = launch(start = CoroutineStart.UNDISPATCHED) {
            try { awaitCancellation() }
            finally {
                if (!owner.isActive) withContext(NonCancellable + Dispatchers.IO) { signal.cancel() }
            }
        }
        try {
            owner.ensureActive()
            action(signal).also { owner.ensureActive() }
        } catch (error: OperationCanceledException) {
            owner.ensureActive()
            throw error
        } finally { watcher.cancel() }
    }
}
