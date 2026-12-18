package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.UUID

/** Queue policy plus real packaged Node HTTP → linked binding → JNI → Kotlin. */
class NodeRdpLaunchTest {
    private val metadata = """{"host":"127.0.0.1","port":3389,"username":"fixture","domain":"","width":800,"height":600,"adminSession":false,"clipboard":true,"audio":"local","fullscreen":false,"dynamicDisplay":false}"""
    private fun foreground(test: () -> Unit) {
        val owner = Any()
        NodeRdpLaunch.dispose()
        NodeRdpLaunch.foreground(owner, true); NodeRdpLaunch.workspace(owner, true)
        try { test() } finally { NodeRdpLaunch.detach(owner) }
    }
    @Test fun consumesSecretsOnRejectionAndNeverReplaysBackgroundRequests() {
        NodeRdpLaunch.dispose()
        val secret = byteArrayOf(1, 2, 3)
        assertEquals(2, NodeRdpLaunch.request(metadata, secret))
        assertArrayEquals(byteArrayOf(0, 0, 0), secret)
        assertNull(NodeRdpLaunch.current.value)
        foreground {
            assertNull(NodeRdpLaunch.current.value)
            assertEquals(0, NodeRdpLaunch.request(metadata, byteArrayOf()))
        }
        assertNull(NodeRdpLaunch.current.value)
    }
    @Test fun rejectsDuplicatesInvalidMetadataAndConsumesCanceledSecrets() = foreground {
        for (source in listOf("{}", "[]", metadata.replace("800", "8192"), metadata.replace("3389", "0"),
            metadata.replace("127.0.0.1", "http://bad"), metadata.replace("\"port\":3389", "\"port\":1.5"),
            metadata.replace("\"clipboard\":true", "\"clipboard\":\"true\""),
            metadata.replace("\"adminSession\":false", "\"adminSession\":0"),
            metadata.replace(",\"clipboard\":true", ""),
            metadata.replace("\"audio\":\"local\"", "\"audio\":true"),
            metadata.replace("\"audio\":\"local\"", "\"audio\":\"auto\""),
            metadata.replace(",\"audio\":\"local\"", ""),
            metadata.replace("\"fullscreen\":false", "\"fullscreen\":\"false\""),
            metadata.replace(",\"fullscreen\":false", ""),
            metadata.replace("\"dynamicDisplay\":false", "\"dynamicDisplay\":\"false\""),
            metadata.replace(",\"dynamicDisplay\":false", ""),
            metadata.replace("\"dynamicDisplay\":false", "\"dynamicDisplay\":true").replace("\"fullscreen\":false", "\"fullscreen\":true"),
            metadata.dropLast(1) + ",\"password\":\"forbidden\"}")) {
            val bytes = byteArrayOf(1)
            assertEquals(3, NodeRdpLaunch.request(source, bytes))
            assertArrayEquals(byteArrayOf(0), bytes)
            assertNull(NodeRdpLaunch.current.value)
        }
        assertEquals(0, NodeRdpLaunch.request(metadata, byteArrayOf(1)))
        val launch = requireNotNull(NodeRdpLaunch.current.value)
        assertTrue(launch.hasSavedPassword)
        assertEquals(1, NodeRdpLaunch.request(metadata, byteArrayOf()))
        try { launch.connect("another-user", "", byteArrayOf()); fail("Saved secret must stay bound to its account") }
        catch (_: IllegalArgumentException) {}
        launch.expire()
        assertTrue(launch.closed.value)
        val bytes = byteArrayOf(1, 2)
        try { launch.connect("fixture", "", bytes); fail("Closed launch must not connect") }
        catch (_: IllegalStateException) {}
        assertArrayEquals(byteArrayOf(0, 0), bytes)
        NodeRdpLaunch.dismiss(launch)
        assertNull(NodeRdpLaunch.current.value)
    }
    @Test fun nativeSessionConsumesPasswordAndForegroundLossStopsBeforeStart() = foreground {
        assertEquals(0, NodeRdpLaunch.request(metadata, byteArrayOf()))
        val launch = requireNotNull(NodeRdpLaunch.current.value)
        val bytes = byteArrayOf(1, 2)
        val session = launch.connect("fixture", "", bytes)
        assertArrayEquals(byteArrayOf(0, 0), bytes)
        launch.close(); session.start()
        assertEquals(NativeRdpSession.Stage.STOPPED, session.state.value.stage)
        assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
    }
    @Test fun nativeLaunchUsesTheFrameDecoderGeometryGate() = foreground {
        for ((width, height) in listOf(2560 to 1440, 3840 to 2160, 2160 to 3840, 3840 to 2161,
            3840 to 3840, 319 to 200, Int.MAX_VALUE to Int.MAX_VALUE)) {
            val value = JSONObject(metadata).put("width", width).put("height", height).toString()
            val secret = byteArrayOf(1, 2, 3)
            val valid = NativeRdpCore.validDimensions(width, height)
            assertEquals(if (valid) 0 else 3, NodeRdpLaunch.request(value, secret))
            assertTrue(secret.all { it == 0.toByte() })
            NodeRdpLaunch.current.value?.let { launch ->
                assertEquals(width, launch.width)
                assertEquals(height, launch.height)
                NodeRdpLaunch.dismiss(launch)
            }
        }
    }
    @Test fun packagedProfileLaunchNeverReturnsSavedPasswordAndRequiresConsent() = foreground {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val session = RuntimeSession.connect(context)
        val api = RdpTestApi(session)
        val profile = JSONObject().put("name", "RDP test " + UUID.randomUUID()).put("protocol", "rdp")
            .put("host", "127.0.0.1").put("username", "fixture").put("password", "synthetic-rdp-secret")
            .put("options", JSONObject().put("width", 800).put("height", 600))
        val created = api.call("/api/remote-profiles", "POST", profile)
        assertEquals(201, created.first)
        val id = created.second.getInt("id")
        val path = "/api/remote-profiles/$id"
        try {
            assertEquals(403, api.call("$path/launch", "POST", JSONObject(), "https://untrusted.invalid").first)
            assertNull(NodeRdpLaunch.current.value)
            assertEquals(400, api.call("$path/launch", "POST", JSONObject().put("password", "forbidden")).first)
            val queued = api.call("$path/launch", "POST", JSONObject())
            assertEquals(200, queued.first)
            assertTrue(queued.second.getBoolean("native_android"))
            assertFalse(queued.second.toString().contains("synthetic-rdp-secret"))
            val first = requireNotNull(NodeRdpLaunch.current.value)
            assertFalse(first.hasSavedPassword)
            assertFalse(first.adminSession)
            assertTrue(first.clipboard)
            assertEquals(RdpAudioMode.LOCAL, first.audio)
            assertFalse(first.fullscreen)
            assertTrue(first.dynamicDisplay)
            assertEquals(409, api.call("$path/launch", "POST", JSONObject()).first)
            NodeRdpLaunch.dismiss(first)
            val edited = api.call(path, "PUT", JSONObject().put("options",
                JSONObject().put("allow_password_transfer", true).put("width", 800).put("height", 600)
                    .put("admin_session", true).put("clipboard", false).put("audio", "off")
                    .put("display_mode", "fullscreen")))
            assertEquals(200, edited.first)
            assertEquals(200, api.call("$path/launch", "POST", JSONObject()).first)
            val second = requireNotNull(NodeRdpLaunch.current.value)
            assertTrue(second.hasSavedPassword)
            assertTrue(second.adminSession)
            assertFalse(second.clipboard)
            assertEquals(RdpAudioMode.OFF, second.audio)
            assertTrue(second.fullscreen)
            assertFalse(second.dynamicDisplay)
            NodeRdpLaunch.dismiss(second)
            // Legacy profiles use the repository's single normalization rule too.
            assertEquals(200, api.call(path, "PUT", JSONObject().put("options",
                JSONObject().put("fullscreen", true).put("width", 800).put("height", 600))).first)
            assertEquals(200, api.call("$path/launch", "POST", JSONObject()).first)
            val legacy = requireNotNull(NodeRdpLaunch.current.value)
            assertTrue(legacy.fullscreen)
            assertFalse(legacy.dynamicDisplay)
            NodeRdpLaunch.dismiss(legacy)
            assertEquals(200, api.call(path, "PUT", JSONObject().put("options",
                JSONObject().put("display_mode", "fixed").put("width", 800).put("height", 600))).first)
            assertEquals(200, api.call("$path/launch", "POST", JSONObject()).first)
            val fixed = requireNotNull(NodeRdpLaunch.current.value)
            assertFalse(fixed.fullscreen)
            assertFalse(fixed.dynamicDisplay)
            NodeRdpLaunch.dismiss(fixed)
            for ((width, height) in listOf(2560 to 1440, 3840 to 2160, 2160 to 3840, 3840 to 2161)) {
                assertEquals(200, api.call(path, "PUT", JSONObject().put("options",
                    JSONObject().put("display_mode", "fixed").put("width", width).put("height", height))).first)
                val valid = width.toLong() * height <= 8294400
                assertEquals(if (valid) 200 else 400, api.call("$path/launch", "POST", JSONObject()).first)
                val highResolution = NodeRdpLaunch.current.value
                if (valid) {
                    assertNotNull(highResolution)
                    assertEquals(width, highResolution!!.width)
                    assertEquals(height, highResolution.height)
                    assertFalse(highResolution.dynamicDisplay)
                    NodeRdpLaunch.dismiss(highResolution)
                } else assertNull(highResolution)
            }
        } finally { assertEquals(200, api.call(path, "DELETE").first) }
    }
}
