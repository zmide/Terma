package com.zmide.terma

import android.webkit.ValueCallback
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

internal enum class WorkspaceStartupFailure { PROVIDER, INITIALIZATION }

/** Provider recovery and a transient authenticated-cookie failure need different advice. */
internal suspend fun prepareWebWorkspace(
    providerVersion: () -> String?,
    installCookie: suspend () -> Boolean,
    createBrowser: () -> Unit,
    awaitForeground: suspend () -> Unit = {}
): WorkspaceStartupFailure? {
    // Native pages and system pickers must not compete with cold provider startup.
    awaitForeground()
    try {
        if (!WebCapabilities.supportsProvider(providerVersion())) return WorkspaceStartupFailure.PROVIDER
    } catch (error: RuntimeException) {
        if (error is CancellationException) throw error
        return WorkspaceStartupFailure.PROVIDER
    }
    return try {
        if (!installCookie()) WorkspaceStartupFailure.INITIALIZATION
        else {
            // Cookie installation yields; a native page may now own the Activity.
            awaitForeground()
            createBrowser()
            null
        }
    } catch (error: RuntimeException) {
        if (error is CancellationException) throw error
        WorkspaceStartupFailure.INITIALIZATION
    }
}

/** Called on the Activity looper. Late callbacks never authenticate a cancelled attempt. */
internal suspend fun installWorkspaceCookie(
    submit: (ValueCallback<Boolean>) -> Unit,
    timeoutMillis: Long = 5000,
    retryDelayMillis: Long = 250
): Boolean {
    repeat(3) { attempt ->
        val accepted = withTimeoutOrNull(timeoutMillis) {
            suspendCancellableCoroutine<Boolean> { continuation ->
                val completed = AtomicBoolean(false)
                continuation.invokeOnCancellation { completed.set(true) }
                submit(ValueCallback { value ->
                    if (completed.compareAndSet(false, true)) continuation.resume(value == true)
                })
            }
        }
        if (accepted == true) return true
        if (attempt < 2) delay(retryDelayMillis)
    }
    return false
}
