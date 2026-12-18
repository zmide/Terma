package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NativeUsbSerialTest {
    private class Port : NativeUsbSerial.Port {
        val reads = LinkedBlockingQueue<ByteArray>()
        val writes = LinkedBlockingQueue<ByteArray>()
        val observed = LinkedBlockingQueue<ByteArray>()
        val closes = AtomicInteger()
        val attempts = AtomicInteger()
        val writing = CountDownLatch(1)
        val gate = CountDownLatch(1)
        var blockWrites = false
        var failWrites = false
        var failRead = false
        var failClose = false
        override fun read(buffer: ByteArray, timeout: Int): Int {
            if (failRead) throw IOException("Synthetic read failure")
            val bytes = reads.poll(timeout.toLong(), TimeUnit.MILLISECONDS) ?: return 0
            bytes.copyInto(buffer)
            return bytes.size
        }
        override fun write(buffer: ByteArray, timeout: Int) {
            observed.add(buffer)
            attempts.incrementAndGet(); writing.countDown()
            if (blockWrites) check(gate.await(3, TimeUnit.SECONDS))
            if (failWrites) throw IOException("Synthetic partial write")
            writes.add(buffer.copyOf())
        }
        override fun close() {
            closes.incrementAndGet(); gate.countDown()
            if (failClose) throw IOException("Synthetic close failure")
        }
    }
    private class Driver : NativeUsbSerial.Driver {
        val opened = LinkedBlockingQueue<Port>()
        val entered = CountDownLatch(1)
        val enteredCount = AtomicInteger()
        val gate = CountDownLatch(1)
        var blockOpen = false
        var failOpen = false
        var customize: (Port) -> Unit = {}
        var options: NativeUsbSerial.Options? = null
        override fun open(endpoint: NativeUsbAccess.Endpoint, portIndex: Int,
            options: NativeUsbSerial.Options): NativeUsbSerial.Port {
            this.options = options
            enteredCount.incrementAndGet()
            entered.countDown()
            if (blockOpen) {
                // Simulate a system operation that returns after cancellation.
                try { check(gate.await(3, TimeUnit.SECONDS)) }
                catch (_: InterruptedException) { check(gate.await(3, TimeUnit.SECONDS)) }
            }
            if (failOpen) throw IOException("Synthetic driver error with private device metadata")
            return Port().also { customize(it); opened.add(it) }
        }
    }
    private fun eventually(check: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(4)
        while (!check()) { assertTrue("State did not settle", System.nanoTime() < until); Thread.sleep(10) }
    }
    private fun rejects(action: () -> Unit) {
        try { action(); fail("Expected rejection") } catch (_: IllegalArgumentException) {}
        catch (_: IllegalStateException) {}
    }
    private fun fixture(block: (NativeUsbAccessTest.Platform, NativeUsbAccess, Driver, NativeUsbSerial) -> Unit) {
        val platform = NativeUsbAccessTest.Platform().apply {
            allowed = true
            attached = listOf(NativeUsbAccess.Endpoint("private-bus", 0x1234, 0xabcd, 1,
                "Fixture", NativeUsbAccess.Serial("Fixture", 8)))
        }
        NativeUsbAccess(platform).use { access ->
            val driver = Driver()
            NativeUsbSerial(access, driver).use { block(platform, access, driver, it) }
        }
    }
    private fun open(access: NativeUsbAccess, serial: NativeUsbSerial, index: Int = 0) =
        serial.open(access.state.value.devices.single().id, index, NativeUsbSerial.Options())

    @Test fun validatesOptionsAndNeverOpensWithoutCurrentPermission() = fixture { platform, access, driver, serial ->
        for (options in listOf({ NativeUsbSerial.Options(baud = 0) },
            { NativeUsbSerial.Options(baud = 4_000_001) }, { NativeUsbSerial.Options(dataBits = 9) },
            { NativeUsbSerial.Options(stopBits = 0) })) rejects { options() }
        rejects { serial.open("private-bus", 0, NativeUsbSerial.Options()) }
        rejects { open(access, serial, -1) }
        rejects { open(access, serial, 8) }
        platform.allowed = false
        rejects { open(access, serial) }
        assertEquals(1L, driver.entered.count)
        assertEquals(0, platform.requests)
    }

    @Test fun openingIsAsynchronousAndDuplicatePortIsExclusive() = fixture { _, access, driver, serial ->
        driver.blockOpen = true
        val id = open(access, serial)
        assertTrue(driver.entered.await(2, TimeUnit.SECONDS))
        assertEquals(UsbSerialChannel.State.OPENING, serial.channel(id).state)
        rejects { open(access, serial) }
        driver.gate.countDown()
        eventually { serial.channel(id).state == UsbSerialChannel.State.OPEN }
    }

    @Test fun totalSessionsIncludeOpeningAndFailedHandles() = fixture { _, access, driver, serial ->
        driver.failOpen = true
        val ids = (0 until NativeUsbSerial.MAX_SESSIONS).map { open(access, serial, it) }
        eventually { ids.all { serial.channel(it).state == UsbSerialChannel.State.FAILED } }
        rejects { open(access, serial, 4) }
        serial.close(ids.first())
        open(access, serial, 4)
    }

    @Test fun closingSlowOpensCannotCreateAnUnboundedWorkerQueue() = fixture { _, access, driver, serial ->
        driver.blockOpen = true
        val blocked = (0 until NativeUsbSerial.MAX_SESSIONS).map { open(access, serial, it) }
        eventually { driver.enteredCount.get() == NativeUsbSerial.MAX_SESSIONS }
        blocked.forEach { serial.close(it) }
        var rejected = false
        var accepted = 0
        try {
            repeat(32) {
                if (!rejected) {
                    try { serial.close(open(access, serial)); accepted++ }
                    catch (_: IllegalStateException) { rejected = true }
                }
            }
            assertTrue("Opening queue must have a hard bound", rejected)
            assertEquals(NativeUsbSerial.MAX_SESSIONS, accepted)
        } finally { driver.gate.countDown() }
    }

    @Test fun exactParametersAndBytesArePreserved() = fixture { _, access, driver, serial ->
        val options = NativeUsbSerial.Options(9600, 7, 2, NativeUsbSerial.Parity.EVEN, NativeUsbSerial.Flow.RTS_CTS)
        val id = serial.open(access.state.value.devices.single().id, 0, options)
        val port = driver.opened.poll(2, TimeUnit.SECONDS)!!
        val channel = serial.channel(id)
        eventually { channel.state == UsbSerialChannel.State.OPEN }
        assertEquals(options, driver.options)
        val bytes = byteArrayOf(0, 0x7f, 0x80.toByte(), 0xff.toByte(), 13, 10)
        port.reads.add(bytes)
        var received = ByteArray(0)
        eventually { channel.read().also { if (it.isNotEmpty()) received = it }; received.isNotEmpty() }
        assertArrayEquals(bytes, received)
        channel.write(bytes)
        assertArrayEquals(bytes, port.writes.poll(2, TimeUnit.SECONDS))
        serial.close(id); serial.close(id)
        assertEquals(1, port.closes.get())
        rejects { serial.channel(id) }
    }

    @Test fun revokedPermissionAndDetachCloseOwnedPorts() = fixture { platform, access, driver, serial ->
        val id = open(access, serial)
        val port = driver.opened.poll(2, TimeUnit.SECONDS)!!
        eventually { serial.channel(id).state == UsbSerialChannel.State.OPEN }
        platform.allowed = false; platform.changed()
        eventually { serial.channel(id).state == UsbSerialChannel.State.FAILED && port.closes.get() == 1 }
        assertEquals(UsbSerialChannel.Failure.ACCESS, serial.channel(id).failure)
        serial.close(id)
        platform.allowed = true
        access.refresh()
        val second = open(access, serial)
        val secondPort = driver.opened.poll(2, TimeUnit.SECONDS)!!
        eventually { serial.channel(second).state == UsbSerialChannel.State.OPEN }
        val oldId = access.state.value.devices.single().id
        val attached = platform.attached
        platform.attached = emptyList(); platform.changed()
        eventually { secondPort.closes.get() == 1 }
        platform.attached = attached; platform.changed()
        rejects { serial.open(oldId, 0, NativeUsbSerial.Options()) }
    }

    @Test fun aLateOpenResultIsReleasedAfterOwnerClose() = fixture { _, access, driver, serial ->
        driver.blockOpen = true
        open(access, serial)
        assertTrue(driver.entered.await(2, TimeUnit.SECONDS))
        serial.close()
        driver.gate.countDown()
        val port = driver.opened.poll(2, TimeUnit.SECONDS)!!
        eventually { port.closes.get() == 1 }
        rejects { open(access, serial) }
    }

    @Test fun permissionIsRecheckedAfterSlowDriverOpen() = fixture { platform, access, driver, serial ->
        driver.blockOpen = true
        val id = open(access, serial)
        assertTrue(driver.entered.await(2, TimeUnit.SECONDS))
        platform.allowed = false; platform.changed()
        driver.gate.countDown()
        val port = driver.opened.poll(2, TimeUnit.SECONDS)!!
        eventually { port.closes.get() == 1 && serial.channel(id).state == UsbSerialChannel.State.FAILED }
    }

    @Test fun scanFailureStopsSessionsAndRequiresExplicitReopen() = fixture { platform, access, driver, serial ->
        val id = open(access, serial)
        val port = driver.opened.poll(2, TimeUnit.SECONDS)!!
        eventually { serial.channel(id).state == UsbSerialChannel.State.OPEN }
        platform.failScan = true; access.refresh()
        eventually { port.closes.get() == 1 }
        platform.failScan = false; access.refresh()
        assertEquals(UsbSerialChannel.State.FAILED, serial.channel(id).state)
        assertEquals(0, platform.requests)
    }

    @Test fun writesAreCopiedAndInFlightBytesCountTowardLimit() {
        val port = Port().apply { blockWrites = true }
        UsbSerialChannel().use { channel ->
            channel.attach(port)
            val source = ByteArray(UsbSerialChannel.MAX_WRITE) { 17 }
            repeat(4) { channel.write(source) }
            source.fill(99)
            assertTrue(port.writing.await(2, TimeUnit.SECONDS))
            assertTrue(port.observed.poll(2, TimeUnit.SECONDS)!!.all { it == 17.toByte() })
            rejects { channel.write(byteArrayOf(1)) }
            assertEquals(UsbSerialChannel.Failure.OVERFLOW, channel.failure)
            eventually { port.closes.get() == 1 }
        }
    }

    @Test fun smallChunkCountIsBoundedAsWellAsBytes() {
        val port = Port().apply { blockWrites = true }
        UsbSerialChannel().use { channel ->
            channel.attach(port); channel.write(byteArrayOf(1))
            assertTrue(port.writing.await(2, TimeUnit.SECONDS))
            repeat(UsbSerialChannel.MAX_CHUNKS) { channel.write(byteArrayOf(1)) }
            rejects { channel.write(byteArrayOf(1)) }
            assertEquals(UsbSerialChannel.Failure.OVERFLOW, channel.failure)
        }
    }

    @Test fun writeFailureDoesNotRetryAPotentialPartialWrite() {
        val port = Port().apply { failWrites = true }
        UsbSerialChannel().use { channel ->
            channel.attach(port); channel.write(byteArrayOf(42))
            eventually { channel.state == UsbSerialChannel.State.FAILED }
            Thread.sleep(150)
            assertEquals(1, port.attempts.get())
            assertEquals(1, port.closes.get())
            rejects { channel.write(byteArrayOf(42)) }
            rejects { channel.read() }
        }
    }

    @Test fun readOverflowAndReadFailureReleaseOnce() {
        for (fails in listOf(false, true)) {
            val port = Port().apply { failRead = fails }
            UsbSerialChannel().use { channel ->
                if (!fails) repeat(9) { port.reads.add(ByteArray(UsbSerialChannel.MAX_READ)) }
                channel.attach(port)
                eventually { channel.state == UsbSerialChannel.State.FAILED }
                assertEquals(if (fails) UsbSerialChannel.Failure.IO else UsbSerialChannel.Failure.OVERFLOW, channel.failure)
                eventually { port.closes.get() == 1 }
            }
            assertEquals(1, port.closes.get())
        }
    }

    @Test fun invalidWritesAndLateAttachmentsCannotTouchAClosedPort() {
        val port = Port()
        val channel = UsbSerialChannel()
        rejects { channel.write(byteArrayOf(1)) }
        rejects { channel.write(ByteArray(0)) }
        rejects { channel.write(ByteArray(UsbSerialChannel.MAX_WRITE + 1)) }
        channel.close()
        channel.attach(port)
        assertEquals(1, port.closes.get())
        assertEquals(0, port.attempts.get())
    }

    @Test fun closeFailuresAreVisibleWithoutExposingDriverMessages() {
        val channel = UsbSerialChannel()
        channel.attach(Port().apply { failClose = true })
        channel.close()
        assertEquals(UsbSerialChannel.State.FAILED, channel.state)
        assertEquals(UsbSerialChannel.Failure.IO, channel.failure)
    }

    @Test fun driverDependencyAndFullLicenseArePackaged() {
        for (name in listOf("CdcAcm", "Cp21xx", "Ftdi", "Prolific", "Ch34x"))
            assertNotNull(Class.forName("com.hoho.android.usbserial.driver.${name}SerialDriver"))
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val license = context.assets.open("licenses/USB-serial-LICENSE.txt").bufferedReader().use { it.readText() }
        assertTrue(license.contains("Copyright (c) 2011-2013 Google Inc."))
        assertTrue(license.contains("Permission is hereby granted"))
        assertTrue(license.contains("THE SOFTWARE IS PROVIDED"))
    }
}
