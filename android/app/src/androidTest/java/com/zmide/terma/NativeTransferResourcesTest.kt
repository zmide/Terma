package com.zmide.terma

import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test
import java.io.Closeable
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NativeTransferResourcesTest {
    @Test fun cancellationClosesBlockedOutput() = runBlocking {
        val resources = NativeTransferResources()
        val writing = CompletableDeferred<Unit>()
        val closed = CountDownLatch(1)
        val count = AtomicInteger()
        val stream = object : OutputStream() {
            override fun write(value: Int) {
                writing.complete(Unit)
                check(closed.await(10, TimeUnit.SECONDS))
                throw java.io.IOException("Document closed")
            }
            override fun close() { count.incrementAndGet(); closed.countDown() }
        }
        val worker = launch(Dispatchers.IO) {
            try { resources.use(stream) { it.write(1) }; fail("Blocked write should fail") }
            catch (_: java.io.IOException) { }
        }
        try {
            withTimeout(10000) { writing.await() }
            resources.cancel()
            withTimeout(2500) { worker.join() }
            assertEquals(1, count.get())
            resources.close()
            assertEquals(1, count.get())
        } finally { stream.close(); worker.cancelAndJoin() }
    }

    @Test fun cancellationDoesNotWaitForDisconnect() = runBlocking {
        val resources = NativeTransferResources()
        val disconnecting = CountDownLatch(1)
        val release = CountDownLatch(1)
        val closed = CompletableDeferred<Unit>()
        val ready = CompletableDeferred<Unit>()
        val request = object : HttpURLConnection(URL("http://127.0.0.1/")) {
            override fun connect() = Unit
            override fun usingProxy() = false
            override fun disconnect() { disconnecting.countDown(); check(release.await(10, TimeUnit.SECONDS)) }
        }
        resources.track(request)
        val worker = launch(Dispatchers.IO) {
            resources.use(Closeable { closed.complete(Unit) }) { ready.complete(Unit); awaitCancellation() }
        }
        try {
            ready.await()
            val start = System.nanoTime()
            resources.cancel()
            assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start) < 1000)
            withContext(Dispatchers.IO) { assertTrue(disconnecting.await(2500, TimeUnit.MILLISECONDS)) }
            withTimeout(2500) { closed.await() }
        } finally { release.countDown(); worker.cancelAndJoin(); resources.close() }
    }

    @Test fun lateDocumentsAreClosedWithoutUse() = runBlocking {
        val resources = NativeTransferResources()
        val closed = AtomicInteger()
        resources.cancel()
        try {
            resources.use(Closeable { closed.incrementAndGet() }) { fail("Cancelled transfer used a late document") }
            fail("Cancelled transfer accepted a document")
        } catch (_: CancellationException) { }
        resources.close()
        assertEquals(1, closed.get())
    }

    @Test fun closeFailureIsReportedWithoutReplacingCopyFailure() = runBlocking {
        val resources = NativeTransferResources()
        val failure = java.io.IOException("Read failed")
        try {
            resources.use(Closeable { throw java.io.IOException("Close failed") }) { throw failure }
            fail("Read failure was lost")
        } catch (error: java.io.IOException) {
            assertSame(failure, error)
            assertEquals(1, error.suppressed.size)
        } finally { resources.close() }
    }
}
