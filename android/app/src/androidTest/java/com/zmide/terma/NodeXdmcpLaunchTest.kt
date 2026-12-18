package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import java.util.UUID
import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test

/** Native request validation, ownership and the real private X11 process; no desktop-login claim. */
class NodeXdmcpLaunchTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val metadata = """{"profileId":1,"name":"XDMCP fixture","host":"127.0.0.1","port":177,"sshId":2,"sshName":"SSH fixture","sshHost":"127.0.0.1","sshPort":22,"username":"fixture","width":1280,"height":1024,"windowMode":"resizable"}"""
    private fun foreground(action: (Any) -> Unit) {
        val owner = Any()
        NodeXdmcpLaunch.dispose()
        NodeXdmcpLaunch.foreground(owner, true)
        NodeXdmcpLaunch.workspace(owner, context, true)
        try { action(owner) } finally { NodeXdmcpLaunch.detach(owner) }
    }
    @Test fun rejectsUnknownRequestsAndNeverReplaysAfterBackground() {
        NodeXdmcpLaunch.dispose()
        assertEquals("foreground", NodeXdmcpLaunch.request(metadata))
        assertEquals(-1, NodeXdmcpLaunch.status(UUID.randomUUID().toString()))
        assertFalse(NodeXdmcpLaunch.prepare(UUID.randomUUID().toString()))
        assertFalse(NodeXdmcpLaunch.connected(UUID.randomUUID().toString()))
        foreground { owner ->
            val id = NodeXdmcpLaunch.request(metadata)
            assertEquals(id, UUID.fromString(id).toString())
            val launch = requireNotNull(NodeXdmcpLaunch.current.value)
            assertFalse(NodeXdmcpLaunch.prepare(id))
            assertFalse(NodeXdmcpLaunch.connected(id))
            assertTrue(launch.confirm())
            assertFalse(launch.confirm())
            assertEquals(1, NodeXdmcpLaunch.status(id))
            NodeXdmcpLaunch.foreground(owner, false)
            assertEquals(5, NodeXdmcpLaunch.status(id))
            assertEquals(NodeXdmcpLaunch.Result.BACKGROUND, launch.state.value.result)
            assertFalse(NodeXdmcpLaunch.prepare(id))
            NodeXdmcpLaunch.foreground(owner, true)
            NodeXdmcpLaunch.workspace(owner, context, true)
            assertFalse(launch.confirm())
            assertEquals("busy", NodeXdmcpLaunch.request(metadata))
            NodeXdmcpLaunch.dismiss(launch)
            assertNull(NodeXdmcpLaunch.current.value)
        }
    }
    @Test fun validatesExactMetadataAndSharesRdpSurfaceOwnership() = foreground { owner ->
        for (source in listOf("{}", "[]", metadata.replace("\"port\":177", "\"port\":0"),
            metadata.replace("\"width\":1280", "\"width\":639"),
            metadata.replace("\"width\":1280", "\"width\":\"1280\""),
            metadata.replace("\"height\":1024", "\"height\":8193"),
            metadata.replace("\"width\":1280", "\"width\":8192").replace("\"height\":1024", "\"height\":8192"),
            metadata.replace("\"windowMode\":\"resizable\"", "\"windowMode\":\"dynamic\""),
            metadata.replace("\"port\":177", "\"port\":65536"), metadata.replace("\"port\":177", "\"port\":1.5"),
            metadata.replace("\"profileId\":1", "\"profileId\":\"1\""), metadata.replace("\"sshId\":2", "\"sshId\":0"),
            metadata.replace("\"sshHost\":\"127.0.0.1\"", "\"sshHost\":\"another.invalid\""),
            metadata.replace("127.0.0.1", "https://forbidden.invalid"),
            metadata.replace("\"name\":\"XDMCP fixture\"", "\"name\":\"bad\\nname\""),
            metadata.dropLast(1) + ",\"password\":\"forbidden\"}",
            metadata.replace("\"username\":\"fixture\"", "\"username\":\"${"a".repeat(1025)}\""))) {
            assertEquals("invalid", NodeXdmcpLaunch.request(source))
            assertNull(NodeXdmcpLaunch.current.value)
        }
        NodeRdpLaunch.dispose()
        NodeRdpLaunch.foreground(owner, true); NodeRdpLaunch.workspace(owner, true)
        val rdp = """{"host":"127.0.0.1","port":3389,"username":"","domain":"","width":800,"height":600,"adminSession":false,"clipboard":false,"audio":"off","fullscreen":false,"dynamicDisplay":false}"""
        try {
            NodeXdmcpLaunch.request(metadata)
            val launch = requireNotNull(NodeXdmcpLaunch.current.value)
            val password = byteArrayOf(1, 2)
            assertEquals(1, NodeRdpLaunch.request(rdp, password))
            assertArrayEquals(byteArrayOf(0, 0), password)
            assertNull(NodeRdpLaunch.current.value)
            NodeXdmcpLaunch.dismiss(launch)
            assertEquals(0, NodeRdpLaunch.request(rdp, byteArrayOf()))
            assertEquals("busy", NodeXdmcpLaunch.request(metadata))
            assertNull(NodeXdmcpLaunch.current.value)
            NodeRdpLaunch.dismiss(requireNotNull(NodeRdpLaunch.current.value))
            assertEquals(0, NodeRdpLaunch.request(rdp, byteArrayOf()))
        } finally { NodeRdpLaunch.detach(owner) }
    }
    @Test fun exclusiveDisplayCannotBeBorrowedAndClosesAfterNativeCancellation() = runBlocking {
        val owner = Any()
        NodeXdmcpLaunch.dispose()
        NodeXdmcpLaunch.foreground(owner, true)
        NodeXdmcpLaunch.workspace(owner, context, true)
        var session: NativeX11Session? = null
        try {
            val id = NodeXdmcpLaunch.request(metadata)
            val launch = requireNotNull(NodeXdmcpLaunch.current.value)
            assertTrue(launch.confirm())
            assertTrue(NodeXdmcpLaunch.prepare(id))
            session = requireNotNull(launch.display.value)
            withTimeout(30_000) { while (NodeXdmcpLaunch.status(id) == 2) delay(30) }
            assertEquals(3, NodeXdmcpLaunch.status(id))
            assertFalse(NodeX11Authorization.available())
            for (action in listOf<() -> Unit>({ NodeX11Authorization.authorize("trusted") },
                { NodeX11Authorization.authorize("untrusted") },
                { NodeX11Authorization.authorizeXdmcp(UUID.randomUUID().toString()) })) {
                try { action(); fail("An unrelated owner obtained the dedicated display") }
                catch (_: IllegalStateException) {}
            }
            val descriptor = NodeX11Authorization.authorizeXdmcp(id)
            val lease = String(descriptor, 0, 36, Charsets.US_ASCII)
            assertEquals(1, descriptor[36].toInt())
            assertTrue(NodeX11Authorization.active(lease))
            descriptor.fill(0)
            try { NodeX11Authorization.authorizeXdmcp(id); fail("Dedicated grant must be single-use") }
            catch (_: IllegalStateException) {}
            assertTrue(NodeXdmcpLaunch.connected(id))
            assertFalse(NodeXdmcpLaunch.connected(id))
            NodeXdmcpLaunch.foreground(owner, false)
            assertEquals(5, NodeXdmcpLaunch.status(id))
            assertFalse(NodeX11Authorization.active(lease))
            withTimeout(25_000) { session.awaitClosed() }
            assertFalse(session.directory.exists())
            assertFalse(session.active())
            assertTrue(NativeX11Session.idle())
            NodeXdmcpLaunch.finish(id, 2)
            assertEquals(NodeXdmcpLaunch.Result.BACKGROUND, launch.state.value.result)
        } finally {
            NodeXdmcpLaunch.detach(owner)
            session?.let { it.close(); withTimeout(25_000) { it.awaitClosed() } }
        }
    }
}
