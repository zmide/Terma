package com.zmide.terma

import android.database.MatrixCursor
import android.os.CancellationSignal
import android.os.OperationCanceledException
import android.os.Looper
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NativeDocumentQueryTest {
    @Test fun documentOpeningRejectsPathsAndNetworkUrlsBeforeProviderAccess() {
        val resolver = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
            .targetContext.contentResolver
        for (value in listOf("file:///sdcard/file", "https://example.invalid/file", "content:/file",
            "content://provider/file?path=..", "content://provider/file#fragment",
            "content://user@provider/file", "content://provider/" + "x".repeat(8192))) {
            assertThrows(IllegalArgumentException::class.java) {
                NativeDocumentQuery.openInput(resolver, android.net.Uri.parse(value), CancellationSignal())
            }
        }
    }

    @Test fun cancelledOpenSignalsProviderAndClosesItsLateStreamWithoutUse() = runBlocking {
        val resources = NativeTransferResources()
        val entered = CompletableDeferred<Unit>()
        val released = CountDownLatch(1)
        val closed = AtomicInteger()
        val used = AtomicInteger()
        val input = object : java.io.InputStream() {
            override fun read() = -1
            override fun close() { closed.incrementAndGet() }
        }
        val worker = launch {
            NativeDocumentQuery.useInput(resources, { signal ->
                assertNotEquals(Looper.getMainLooper(), Looper.myLooper())
                signal.setOnCancelListener { released.countDown() }
                entered.complete(Unit)
                check(released.await(8, TimeUnit.SECONDS))
                "late" to input
            }) { _, _ -> used.incrementAndGet() }
        }
        try {
            withTimeout(5000) { entered.await() }
            withTimeout(2500) { worker.cancelAndJoin() }
            assertTrue(worker.isCancelled)
            assertEquals(0, used.get())
            assertEquals(1, closed.get())
            resources.close()
            assertEquals(1, closed.get())
        } finally { released.countDown(); worker.cancelAndJoin(); resources.close() }
    }

    @Test fun uncooperativeOpenKeepsOwnershipUntilLateStreamIsClosed() = runBlocking {
        val resources = NativeTransferResources()
        val entered = CompletableDeferred<Unit>()
        val released = CountDownLatch(1)
        val closed = AtomicInteger()
        val input = object : java.io.InputStream() {
            override fun read() = -1
            override fun close() { closed.incrementAndGet() }
        }
        val worker = launch {
            NativeDocumentQuery.useInput(resources, {
                entered.complete(Unit)
                check(released.await(8, TimeUnit.SECONDS))
                Unit to input
            }) { _, _ -> fail("Cancelled open must not consume a late document") }
        }
        try {
            withTimeout(5000) { entered.await() }
            worker.cancel()
            resources.cancel()
            assertEquals(0, closed.get())
            released.countDown()
            withTimeout(2500) { worker.join() }
            assertEquals(1, closed.get())
        } finally { released.countDown(); worker.cancelAndJoin(); resources.close() }
    }

    @Test fun completedOrFailedUseClosesOnlyItsOwnStream() = runBlocking {
        val resources = NativeTransferResources()
        val closed = AtomicInteger()
        lateinit var signal: CancellationSignal
        fun stream() = object : java.io.InputStream() {
            override fun read() = 42
            override fun close() { closed.incrementAndGet() }
        }
        try {
            val result = NativeDocumentQuery.useInput(resources, {
                signal = it
                "metadata" to stream()
            }) { metadata, input -> assertEquals("metadata", metadata); input.read() }
            assertEquals(42, result)
            assertFalse(signal.isCanceled)
            assertEquals(1, closed.get())
            val failure = java.io.IOException("Synthetic read failure")
            try {
                NativeDocumentQuery.useInput(resources, { Unit to stream() }) { _, _ -> throw failure }
                fail("Read failure swallowed")
            } catch (error: java.io.IOException) { assertSame(failure, error) }
            assertEquals(2, closed.get())
        } finally { resources.close() }
        assertEquals(2, closed.get())
    }

    @Test fun cancelledBeforeDispatchNeverOpensDocument() = runBlocking {
        val resources = NativeTransferResources()
        val opened = AtomicInteger()
        val worker = launch(start = CoroutineStart.LAZY) {
            NativeDocumentQuery.useInput(resources, {
                opened.incrementAndGet()
                Unit to java.io.ByteArrayInputStream(byteArrayOf())
            }) { _, _ -> fail("Cancelled opening ran") }
        }
        try { worker.cancelAndJoin(); assertEquals(0, opened.get()) }
        finally { resources.close() }
    }

    @Test fun blockedQueryReceivesCancellationAndClosesCursor() = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val released = CountDownLatch(1)
        val closed = AtomicInteger()
        val worker = launch {
            NativeDocumentQuery.read { signal ->
                object : MatrixCursor(arrayOf("name")) {
                    override fun close() { super.close(); closed.incrementAndGet() }
                }.use {
                    signal.setOnCancelListener { released.countDown() }
                    entered.complete(Unit)
                    check(released.await(8, TimeUnit.SECONDS))
                    signal.throwIfCanceled()
                }
            }
        }
        try {
            withTimeout(5000) { entered.await() }
            withTimeout(2500) { worker.cancelAndJoin() }
            assertTrue(worker.isCancelled)
            assertEquals(1, closed.get())
        } finally { released.countDown(); worker.cancelAndJoin() }
    }

    @Test fun normalCompletionReleasesWatcherWithoutCancellingProvider() = runBlocking {
        lateinit var signal: CancellationSignal
        val value = withTimeout(2500) {
            NativeDocumentQuery.read {
                signal = it
                assertNotEquals(Looper.getMainLooper(), Looper.myLooper())
                42
            }
        }
        assertEquals(42, value)
        assertFalse(signal.isCanceled)
    }

    @Test fun cancelledBeforeDispatchDoesNotQueryProvider() = runBlocking {
        val entered = AtomicInteger()
        val worker = launch(start = CoroutineStart.LAZY) { NativeDocumentQuery.read { entered.incrementAndGet() } }
        worker.cancelAndJoin()
        assertEquals(0, entered.get())
    }

    @Test fun cancellationRejectsLateSuccessfulResults() = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val released = CountDownLatch(1)
        val completed = AtomicInteger()
        val worker = launch {
            NativeDocumentQuery.read { signal ->
                signal.setOnCancelListener { released.countDown() }
                entered.complete(Unit)
                check(released.await(8, TimeUnit.SECONDS))
                "late result"
            }
            completed.incrementAndGet()
        }
        try {
            withTimeout(5000) { entered.await() }
            withTimeout(2500) { worker.cancelAndJoin() }
            assertEquals(0, completed.get())
        } finally { released.countDown(); worker.cancelAndJoin() }
    }

    @Test fun providerFailureIsPreservedAndNextQueryCanRun() = runBlocking {
        val failure = java.io.IOException("Synthetic provider failure")
        try { NativeDocumentQuery.read<Unit> { throw failure }; fail("Failure swallowed") }
        catch (error: java.io.IOException) { assertSame(failure, error) }
        try { NativeDocumentQuery.read<Unit> { throw OperationCanceledException() }; fail("Provider failure swallowed") }
        catch (_: OperationCanceledException) { }
        assertEquals("next", withTimeout(2500) { NativeDocumentQuery.read { "next" } })
    }

    @Test fun cancellingOneQueryDoesNotCancelAnother() = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val released = CountDownLatch(1)
        val first = launch {
            NativeDocumentQuery.read { signal ->
                signal.setOnCancelListener { released.countDown() }
                entered.complete(Unit)
                check(released.await(8, TimeUnit.SECONDS))
                signal.throwIfCanceled()
            }
        }
        try {
            withTimeout(5000) { entered.await() }
            assertEquals(7, withTimeout(2500) { NativeDocumentQuery.read { 7 } })
            withTimeout(2500) { first.cancelAndJoin() }
            assertEquals(9, NativeDocumentQuery.read { 9 })
        } finally { released.countDown(); first.cancelAndJoin() }
    }
}
