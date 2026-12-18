package com.zmide.terma

import android.webkit.CookieManager
import android.webkit.ValueCallback
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicInteger

class WorkspaceStartupTest {
    @Test fun supportedProviderAuthenticatesBeforeCreatingBrowser() = runBlocking {
        val calls = mutableListOf<String>()
        assertNull(prepareWebWorkspace({ "113.0.5672.136" }, {
            calls.add("cookie")
            true
        }, { calls.add("browser") }))
        assertEquals(listOf("cookie", "browser"), calls)
    }

    @Test fun oldMissingAndBrokenProvidersNeverInstallCookie() = runBlocking {
        for (version in listOf(null, "", "invalid", "112.9.0", "69.0.0")) {
            assertEquals(WorkspaceStartupFailure.PROVIDER, prepareWebWorkspace({ version },
                { fail("Unsupported provider must not receive credentials"); true },
                { fail("Unsupported browser must not open") }))
        }
        assertEquals(WorkspaceStartupFailure.PROVIDER, prepareWebWorkspace(
            { throw IllegalStateException("Provider disabled") }, { true }, { fail() }))
    }

    @Test fun rejectedCookieCannotCreateBrowserOrMasqueradeAsOldProvider() = runBlocking {
        assertEquals(WorkspaceStartupFailure.INITIALIZATION,
            prepareWebWorkspace({ "113.0" }, { false }, { fail("Unauthenticated browser") }))
        assertEquals(WorkspaceStartupFailure.INITIALIZATION,
            prepareWebWorkspace({ "113.0" }, { throw IllegalStateException("Cookie unavailable") }, { fail() }))
        assertEquals(WorkspaceStartupFailure.INITIALIZATION,
            prepareWebWorkspace({ "113.0" }, { true }, { throw IllegalStateException("Creation failed") }))
    }

    @Test fun missingCallbackHasBoundedAttempts() = runBlocking {
        val calls = AtomicInteger()
        assertFalse(installWorkspaceCookie({ calls.incrementAndGet() }, 25, 1))
        assertEquals(3, calls.get())
    }

    @Test fun rejectedCookieCanRetryAndDuplicateCallbackIsIgnored() = runBlocking {
        var attempts = 0
        assertTrue(installWorkspaceCookie({
            attempts++
            it.onReceiveValue(attempts == 2)
            it.onReceiveValue(true)
        }, 100, 1))
        assertEquals(2, attempts)
    }

    @Test fun timedOutCallbackCannotAuthenticateAnotherAttempt() = runBlocking {
        var first: ValueCallback<Boolean>? = null
        var attempts = 0
        assertTrue(installWorkspaceCookie({
            attempts++
            if (attempts == 1) first = it
            else {
                first!!.onReceiveValue(true)
                it.onReceiveValue(true)
            }
        }, 25, 1))
        assertEquals(2, attempts)
    }

    @Test fun cancellationDropsLateCallbackAndDoesNotRetry() = runBlocking {
        val entered = CompletableDeferred<ValueCallback<Boolean>>()
        var attempts = 0
        var created = false
        val worker = launch {
            prepareWebWorkspace({ "113.0" }, {
                installWorkspaceCookie({ attempts++; entered.complete(it) }, 10000, 1)
            }, { created = true })
        }
        val callback = withTimeout(5000) { entered.await() }
        worker.cancelAndJoin()
        callback.onReceiveValue(true)
        callback.onReceiveValue(false)
        assertEquals(1, attempts)
        assertFalse(created)
        assertTrue(worker.isCancelled)
    }

    @Test fun providerCancellationIsNotAnUnavailableProvider() = runBlocking {
        try {
            prepareWebWorkspace({ throw CancellationException() }, { true }, { fail() })
            fail("Cancellation was swallowed")
        } catch (_: CancellationException) { }
    }

    @Test fun nativePageDefersProviderAndCookieUntilWorkspaceIsForeground() = runBlocking {
        val foreground = CompletableDeferred<Unit>()
        val calls = mutableListOf<String>()
        val worker = async(start = CoroutineStart.UNDISPATCHED) {
            prepareWebWorkspace({ calls.add("provider"); "113.0" },
                { calls.add("cookie"); true }, { calls.add("browser") },
                awaitForeground = { foreground.await() })
        }
        assertTrue(calls.isEmpty())
        foreground.complete(Unit)
        assertNull(worker.await())
        assertEquals(listOf("provider", "cookie", "browser"), calls)
    }

    @Test fun leavingDuringCookieInstallationDefersBrowserCreation() = runBlocking {
        val installed = CompletableDeferred<Unit>()
        val foreground = CompletableDeferred<Unit>()
        var checks = 0
        var created = false
        val worker = async(start = CoroutineStart.UNDISPATCHED) {
            prepareWebWorkspace({ "113.0" }, { installed.complete(Unit); true }, { created = true },
                awaitForeground = { if (++checks == 2) foreground.await() })
        }
        installed.await()
        assertFalse(created)
        foreground.complete(Unit)
        assertNull(worker.await())
        assertTrue(created)
    }

    @Test fun cancelledForegroundWaitNeverTouchesProviderOrCredentials() = runBlocking {
        val foreground = CompletableDeferred<Unit>()
        val worker = launch(start = CoroutineStart.UNDISPATCHED) {
            prepareWebWorkspace({ fail("Provider initialized offscreen"); "113.0" },
                { fail("Credentials installed offscreen"); true }, { fail("Browser created offscreen") },
                awaitForeground = { foreground.await() })
        }
        worker.cancelAndJoin()
        foreground.complete(Unit)
        assertTrue(worker.isCancelled)
    }

    @Test fun actualCookieCallbackOnActivityLooper() = runBlocking {
        assumeTrue(WebCapabilities.supportsProvider(android.webkit.WebView.getCurrentWebViewPackage()?.versionName))
        withContext(Dispatchers.Main) {
            val cookies = CookieManager.getInstance()
            val origin = "http://127.0.0.1:1"
            val name = "terma_startup_test"
            try {
                assertTrue(installWorkspaceCookie(submit = {
                    cookies.setCookie(origin, "$name=owned-test; Path=/; HttpOnly; SameSite=Strict", it)
                }))
                assertTrue(cookies.getCookie(origin).orEmpty().contains("$name=owned-test"))
            } finally {
                assertTrue(installWorkspaceCookie(submit = {
                    cookies.setCookie(origin, "$name=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict", it)
                }))
                cookies.flush()
                assertFalse(cookies.getCookie(origin).orEmpty().contains("$name="))
            }
        }
    }
}
