package com.zmide.terma

import java.util.ArrayDeque
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Bounded raw bytes; decoding, terminal history and logging remain in the shared terminal. */
internal class UsbSerialChannel : AutoCloseable {
    enum class State { OPENING, OPEN, CLOSED, FAILED }
    enum class Failure { ACCESS, IO, OVERFLOW }
    private val lock = Any()
    private var currentState = State.OPENING
    private var currentFailure: Failure? = null
    private var port: NativeUsbSerial.Port? = null
    private var threads = emptyList<Thread>()
    private val incoming = ArrayDeque<ByteArray>()
    private val outgoing = LinkedBlockingQueue<ByteArray>(MAX_CHUNKS)
    private var readBytes = 0
    private var writeBytes = 0
    val state get() = synchronized(lock) { currentState }
    val failure get() = synchronized(lock) { currentFailure }

    fun attach(candidate: NativeUsbSerial.Port) {
        val accepted = synchronized(lock) {
            if (currentState != State.OPENING) false else {
                port = candidate
                currentState = State.OPEN
                threads = listOf(
                    Thread({ receive(candidate) }, "terma-usb-read"),
                    Thread({ transmit(candidate) }, "terma-usb-write")
                ).onEach { it.isDaemon = true; it.start() }
                true
            }
        }
        if (!accepted) release(candidate)
    }

    /** Empty means no currently buffered data; failed or closed channels reject further IO. */
    fun read(): ByteArray = synchronized(lock) {
        check(currentState == State.OPEN || currentState == State.OPENING) { "USB_SERIAL_CLOSED" }
        (incoming.pollFirst() ?: ByteArray(0)).also { readBytes -= it.size }
    }

    /** Accepted bytes are queued once. A later partial write failure is terminal. */
    fun write(bytes: ByteArray) {
        require(bytes.isNotEmpty() && bytes.size <= MAX_WRITE) { "USB_SERIAL_INVALID" }
        val accepted = synchronized(lock) {
            check(currentState == State.OPEN) { "USB_SERIAL_CLOSED" }
            if (writeBytes + bytes.size > MAX_BUFFER || outgoing.remainingCapacity() == 0) false
            else {
                writeBytes += bytes.size
                outgoing.add(bytes.copyOf())
                true
            }
        }
        if (!accepted) { fail(Failure.OVERFLOW); error("USB_SERIAL_OVERFLOW") }
    }

    private fun receive(candidate: NativeUsbSerial.Port) {
        val buffer = ByteArray(MAX_READ)
        try {
            while (state == State.OPEN && !Thread.currentThread().isInterrupted) {
                val count = candidate.read(buffer, READ_TIMEOUT_MS)
                check(count in 0..buffer.size)
                if (count == 0) continue
                val overflow = synchronized(lock) {
                    if (currentState != State.OPEN) return
                    if (readBytes + count > MAX_BUFFER || incoming.size >= MAX_CHUNKS) true else {
                        incoming.addLast(buffer.copyOf(count)); readBytes += count; false
                    }
                }
                if (overflow) { fail(Failure.OVERFLOW); return }
            }
        } catch (_: Exception) { fail(Failure.IO) }
    }

    private fun transmit(candidate: NativeUsbSerial.Port) {
        try {
            while (state == State.OPEN && !Thread.currentThread().isInterrupted) {
                val bytes = outgoing.poll(READ_TIMEOUT_MS.toLong(), TimeUnit.MILLISECONDS) ?: continue
                if (state != State.OPEN) return
                candidate.write(bytes, WRITE_TIMEOUT_MS)
                synchronized(lock) { writeBytes = (writeBytes - bytes.size).coerceAtLeast(0) }
            }
        } catch (_: Exception) { fail(Failure.IO) }
    }

    fun fail(reason: Failure) = finish(State.FAILED, reason)
    override fun close() = finish(State.CLOSED, null)

    private fun finish(next: State, reason: Failure?) {
        val owned = synchronized(lock) {
            if (currentState == State.CLOSED || currentState == State.FAILED) return
            currentState = next
            currentFailure = reason
            incoming.clear(); outgoing.clear(); readBytes = 0; writeBytes = 0
            threads.forEach { if (it != Thread.currentThread()) it.interrupt() }
            port.also { port = null }
        }
        owned?.let(::release)
    }

    private fun release(candidate: NativeUsbSerial.Port) {
        try { candidate.close() }
        catch (_: Exception) {
            synchronized(lock) { currentState = State.FAILED; currentFailure = Failure.IO }
        }
    }

    companion object {
        const val MAX_READ = 32 * 1024
        const val MAX_WRITE = 64 * 1024
        const val MAX_BUFFER = 256 * 1024
        const val MAX_CHUNKS = 256
        const val READ_TIMEOUT_MS = 100
        const val WRITE_TIMEOUT_MS = 1000
    }
}
