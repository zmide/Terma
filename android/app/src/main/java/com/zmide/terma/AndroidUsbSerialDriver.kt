package com.zmide.terma

import android.content.Context
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber

/** One authority for USB identity and the pinned library's descriptor-only probing. */
internal class AndroidUsbSerialDriver(context: Context) : NativeUsbSerial.Driver {
    private val manager = context.applicationContext.getSystemService(UsbManager::class.java)

    override fun open(endpoint: NativeUsbAccess.Endpoint, portIndex: Int,
        options: NativeUsbSerial.Options): NativeUsbSerial.Port {
        val device = current(manager, endpoint) ?: error("USB_SERIAL_ACCESS")
        check(manager.hasPermission(device)) { "USB_SERIAL_ACCESS" }
        val driver = prober.probeDevice(device) ?: error("USB_SERIAL_UNSUPPORTED")
        val port = driver.ports.getOrNull(portIndex) ?: error("USB_SERIAL_INVALID")
        val flow = when (options.flow) {
            NativeUsbSerial.Flow.NONE -> UsbSerialPort.FlowControl.NONE
            NativeUsbSerial.Flow.RTS_CTS -> UsbSerialPort.FlowControl.RTS_CTS
            NativeUsbSerial.Flow.XON_XOFF -> UsbSerialPort.FlowControl.XON_XOFF
        }
        check(port.supportedFlowControl.contains(flow)) { "USB_SERIAL_UNSUPPORTED" }
        val connection = manager.openDevice(device) ?: error("USB_SERIAL_ACCESS")
        try {
            port.open(connection)
            port.setParameters(options.baud, options.dataBits, options.stopBits, options.parity.ordinal)
            port.flowControl = flow
            // Do not implicitly toggle DTR/RTS or purge unread device data.
            return object : NativeUsbSerial.Port {
                override fun read(buffer: ByteArray, timeout: Int) = port.read(buffer, timeout)
                override fun write(buffer: ByteArray, timeout: Int) = port.write(buffer, timeout)
                override fun close() {
                    try { if (port.isOpen) port.close() } finally { connection.close() }
                }
            }
        } catch (error: Exception) {
            try { if (port.isOpen) port.close() } catch (cleanup: Exception) { error.addSuppressed(cleanup) }
            connection.close()
            throw error
        }
    }

    companion object {
        private val prober get() = UsbSerialProber.getDefaultProber()
        fun describe(device: UsbDevice): NativeUsbAccess.Endpoint {
            // Never read serialNumber or driver.getSerial().
            val descriptor = (0 until device.interfaceCount).joinToString(";") { index ->
                device.getInterface(index).let { "${it.id}:${it.interfaceClass}:${it.interfaceSubclass}:${it.interfaceProtocol}" }
            }
            val driver = prober.probeDevice(device)
            val serial = driver?.let {
                NativeUsbAccess.Serial(it.javaClass.simpleName.removeSuffix("SerialDriver"), it.ports.size)
            }
            return NativeUsbAccess.Endpoint(
                "${device.deviceName}|${device.deviceId}|${device.vendorId}|${device.productId}|$descriptor",
                device.vendorId, device.productId, device.interfaceCount, device.productName.orEmpty(), serial)
        }

        fun current(manager: UsbManager, endpoint: NativeUsbAccess.Endpoint) =
            manager.deviceList.values.find { describe(it).identity == endpoint.identity }
    }
}
