package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NodeUsbSerialTest {
    private class Port : NativeUsbSerial.Port {
        val bytes = LinkedBlockingQueue<ByteArray>()
        val closed = AtomicInteger()
        var closeGate: CountDownLatch? = null
        override fun read(buffer: ByteArray, timeout: Int): Int {
            val data = bytes.poll(timeout.toLong(), TimeUnit.MILLISECONDS) ?: return 0
            data.copyInto(buffer); return data.size
        }
        override fun write(buffer: ByteArray, timeout: Int) { bytes.add(buffer.copyOf()) }
        override fun close() { closed.incrementAndGet(); closeGate?.await(4, TimeUnit.SECONDS) }
    }
    private fun eventually(condition: () -> Boolean) {
        val until = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (!condition()) { assertTrue("Timed out", System.nanoTime() < until); Thread.sleep(10) }
    }
    private fun fixture(test: (NativeUsbAccessTest.Platform, NativeUsbAccess, NodeUsbSerial, LinkedBlockingQueue<Port>) -> Unit) {
        val platform = NativeUsbAccessTest.Platform().apply {
            allowed = true
            attached = listOf(NativeUsbAccess.Endpoint("private-bus", 0x1234, 0xabcd, 1,
                "中文 \uD83D\uDD0C", NativeUsbAccess.Serial("Fixture", 8)))
        }
        val access = NativeUsbAccess(platform)
        val ports = LinkedBlockingQueue<Port>()
        val driver = object : NativeUsbSerial.Driver {
            override fun open(endpoint: NativeUsbAccess.Endpoint, portIndex: Int,
                options: NativeUsbSerial.Options) = Port().also { ports.add(it) }
        }
        val bridge = NodeUsbSerial(access, NativeUsbSerial(access, driver))
        try { test(platform, access, bridge, ports) }
        finally { bridge.request("""{"action":"dispose"}""") }
    }
    private fun open(access: NativeUsbAccess, bridge: NodeUsbSerial, index: Int = 0): Int =
        JSONObject(bridge.request(JSONObject().put("action", "open")
            .put("device", access.state.value.devices.single().id).put("port", index)
            .put("baud", 115200).put("data", 8).put("stop", 1).put("parity", 0).put("flow", 0).toString())).getInt("id")

    @Test fun listsOpaquePortsAndNeverRequestsPermission() = fixture { platform, _, bridge, _ ->
        val ports = JSONObject(bridge.request("""{"action":"list"}""")).getJSONArray("ports")
        assertEquals(8, ports.length())
        assertTrue(ports.getJSONObject(0).getString("friendlyName").contains("中文"))
        assertFalse(ports.toString().contains("private-bus"))
        assertEquals(0, platform.requests)
    }
    @Test fun rejectsMalformedRequestsAndLostPermission() = fixture { platform, access, bridge, _ ->
        for (source in listOf("[]", "{}", """{"action":"arbitrary"}""",
            """{"action":"status","id":1.5}""", " ".repeat(8193)))
            assertTrue(JSONObject(bridge.request(source)).has("error"))
        platform.allowed = false
        val source = JSONObject().put("action", "open").put("device", access.state.value.devices.single().id)
            .put("port", 0).put("baud", 115200).put("data", 8).put("stop", 1).put("parity", 0).put("flow", 0)
        assertEquals("USB_SERIAL_ACCESS", JSONObject(bridge.request(source.toString())).getString("error"))
    }
    @Test fun closeInvalidatesHandleBeforeSlowDriverReturnsAndRetainsCapacity() = fixture { _, access, bridge, ports ->
        val gate = CountDownLatch(1)
        val ids = (0..3).map { open(access, bridge, it) }
        val opened = (0..3).map { ports.poll(3, TimeUnit.SECONDS)!! }
        eventually { ids.all { JSONObject(bridge.request("""{"action":"status","id":$it}""")).optString("state") == "OPEN" } }
        opened.forEach { it.closeGate = gate }
        try {
            ids.forEach { bridge.request("""{"action":"close","id":$it}""") }
            assertTrue(JSONObject(bridge.request("""{"action":"status","id":${ids[0]}}""")).has("error"))
            try { open(access, bridge, 4); fail("Closing ports must retain capacity") } catch (_: org.json.JSONException) {}
            eventually { opened[0].closed.get() == 1 }
        } finally { gate.countDown() }
        eventually { opened.all { it.closed.get() == 1 } }
    }
    @Test fun privateJniBindingTransfersRawBytesAndCleansUp() = fixture { _, _, bridge, ports ->
        // Separate instrumentation invocation: no Activity/service starts a second Node instance.
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val adapter = java.io.File(RuntimeAssets.prepare(context), "dist/services/android-serial-service.js")
        assertTrue(adapter.isFile)
        val script = java.io.File(context.cacheDir, "usb-node-" + java.util.UUID.randomUUID() + ".cjs")
        script.writeText("""
            const assert = require('node:assert/strict');
            const usb = process._linkedBinding('terma_usb_serial');
            const {createAndroidSerialPort} = require(${JSONObject.quote(adapter.absolutePath)});
            const call = value => JSON.parse(usb.request(JSON.stringify(value)));
            async function main() {
              assert.throws(() => usb.request({}), /INVALID/);
              assert.throws(() => usb.request('x'.repeat(8193)), /INVALID/);
              assert.throws(() => usb.read(-1), /INVALID/);
              assert.throws(() => usb.write(1, 'text'), /INVALID/);
              assert.throws(() => usb.write(1, Buffer.alloc(65537)), /INVALID/);
              const listed = call({action:'list'}).ports;
              assert.equal(listed.length, 8);
              assert.ok(listed[0].friendlyName.includes('中文 🔌'));
              const match = /^usb:(.*):0$/.exec(listed[0].path);
              const opened = call({action:'open',device:match[1],port:0,baud:115200,data:8,stop:1,parity:0,flow:0});
              assert.ok(opened.id > 0);
              for (let i=0; i<200 && call({action:'status',id:opened.id}).state==='OPENING'; i++)
                await new Promise(r=>setTimeout(r,10));
              assert.equal(call({action:'status',id:opened.id}).state,'OPEN');
              const input=Buffer.from([0,255,228,184,173,13,10]); usb.write(opened.id,input);
              let output=Buffer.alloc(0);
              for(let i=0;i<200 && output.length<input.length;i++) {
                output=Buffer.concat([output,usb.read(opened.id)]); await new Promise(r=>setTimeout(r,10));
              }
              assert.deepEqual(output,input);
              call({action:'close',id:opened.id});
              assert.equal(call({action:'status',id:opened.id}).error,'USB_SERIAL_NOT_FOUND');
              assert.throws(()=>usb.read(opened.id),/USB_SERIAL_IO/);
              const SerialPort=createAndroidSerialPort(usb);
              assert.equal((await SerialPort.list()).length,8);
              const terminal=new SerialPort({path:listed[1].path,baudRate:115200,dataBits:8,
                stopBits:1,parity:'none',autoOpen:false});
              const received=new Promise((resolve,reject)=>{
                const timeout=setTimeout(()=>reject(Error('Adapter read timeout')),3000);
                terminal.once('error',reject);
                terminal.once('data',bytes=>{clearTimeout(timeout);resolve(bytes)});
              });
              await new Promise((resolve,reject)=>terminal.open(error=>error?reject(error):resolve()));
              terminal.write(input);
              assert.deepEqual(await received,input);
              terminal.destroy();
              call({action:'dispose'});
            }
            main().catch(error=>{console.error(error);process.exitCode=1;});
        """.trimIndent())
        try {
            val method = NodeRuntime::class.java.getDeclaredMethod("startNodeWithArguments",
                Array<String>::class.java, String::class.java, Boolean::class.javaPrimitiveType, NodeUsbSerial::class.java)
            method.isAccessible = true
            assertEquals(0, method.invoke(null, arrayOf("node", script.absolutePath), context.filesDir.absolutePath, true, bridge))
            val opened = (0..1).map { ports.poll(3, TimeUnit.SECONDS)!! }
            eventually { opened.all { it.closed.get() == 1 } }
        } finally { assertTrue(script.delete()) }
    }
}
