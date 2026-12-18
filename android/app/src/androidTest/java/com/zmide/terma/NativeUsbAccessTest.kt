package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test

class NativeUsbAccessTest {
    private val endpoint = NativeUsbAccess.Endpoint("synthetic-bus:1", 0x1234, 0x5678, 1, "Fixture")
    internal class Platform : NativeUsbAccess.Platform {
        override var supported = true
        var attached = emptyList<NativeUsbAccess.Endpoint>()
        var allowed = false
        var requests = 0
        var cancelled = 0
        var closed = false
        var failScan = false
        var failRequest = false
        var failWatch = false
        var changed: () -> Unit = {}
        var callback: (String) -> Unit = {}
        var nonce = ""
        override fun watch(changed: () -> Unit) { check(!failWatch); this.changed = changed }
        override fun scan(): List<NativeUsbAccess.Endpoint> {
            check(!failScan); return attached
        }
        override fun permitted(endpoint: NativeUsbAccess.Endpoint) = allowed
        override fun request(endpoint: NativeUsbAccess.Endpoint, nonce: String, result: (String) -> Unit) {
            check(!failRequest); requests++; this.nonce = nonce; callback = result
        }
        override fun cancel() { cancelled++ }
        override fun close() { closed = true }
    }
    private fun withAccess(block: (Platform, NativeUsbAccess) -> Unit) {
        val platform = Platform().apply { attached = listOf(endpoint) }
        NativeUsbAccess(platform) { 1_000L }.use { block(platform, it) }
    }

    @Test fun enumerationNeverRequestsPermission() = withAccess { platform, access ->
        repeat(3) { access.refresh() }
        assertEquals(1, access.state.value.devices.size)
        assertFalse(access.state.value.devices.single().permitted)
        assertEquals(0, platform.requests)
    }
    @Test fun onlyAnAttachedOpaqueIdCanRequestPermission() = withAccess { platform, access ->
        assertFalse(access.authorize(endpoint.identity))
        assertFalse(access.authorize("missing"))
        assertTrue(access.authorize(access.state.value.devices.single().id))
        assertEquals(1, platform.requests)
    }
    @Test fun concurrentRequestsAndUnknownCallbacksCannotGrant() = withAccess { platform, access ->
        val id = access.state.value.devices.single().id
        assertTrue(access.authorize(id))
        assertFalse(access.authorize(id))
        platform.callback("forged")
        assertEquals(id, access.state.value.pendingId)
        assertFalse(access.state.value.devices.single().permitted)
        platform.callback(platform.nonce)
        assertNull(access.state.value.pendingId)
        assertEquals(NativeUsbAccess.Event.DENIED, access.state.value.event)
    }
    @Test fun AndroidPermissionIsTheOnlyGrantAuthority() = withAccess { platform, access ->
        access.authorize(access.state.value.devices.single().id)
        platform.allowed = true
        platform.callback(platform.nonce)
        assertEquals(NativeUsbAccess.Event.ALLOWED, access.state.value.event)
        assertTrue(access.state.value.devices.single().permitted)
        assertFalse(access.authorize(access.state.value.devices.single().id))
    }
    @Test fun unplugClearsRequestAndReattachmentChangesId() = withAccess { platform, access ->
        val id = access.state.value.devices.single().id
        access.authorize(id)
        val oldCallback = platform.callback
        val oldNonce = platform.nonce
        platform.attached = emptyList(); platform.changed()
        assertEquals(NativeUsbAccess.Event.DETACHED, access.state.value.event)
        assertNull(access.state.value.pendingId)
        platform.attached = listOf(endpoint); platform.changed()
        val replacement = access.state.value.devices.single().id
        assertNotEquals(id, replacement)
        assertFalse(access.authorize(id))
        assertTrue(access.authorize(replacement))
        oldCallback(oldNonce)
        assertEquals(replacement, access.state.value.pendingId)
    }
    @Test fun expiryUsesMonotonicTimeAndLateCallbackIsIgnored() {
        var now = 1000L
        val platform = Platform().apply { attached = listOf(endpoint) }
        NativeUsbAccess(platform) { now }.use { access ->
            access.authorize(access.state.value.devices.single().id)
            now += NativeUsbAccess.PERMISSION_TIMEOUT_MS
            access.refresh()
            assertEquals(NativeUsbAccess.Event.TIMED_OUT, access.state.value.event)
            platform.callback(platform.nonce)
            assertEquals(NativeUsbAccess.Event.TIMED_OUT, access.state.value.event)
            assertNull(access.state.value.pendingId)
        }
    }
    @Test fun closingDisposesWatchAndRejectsLateRequests() = withAccess { platform, access ->
        val id = access.state.value.devices.single().id
        access.authorize(id)
        access.close()
        platform.allowed = true
        platform.callback(platform.nonce); platform.changed()
        assertTrue(platform.closed)
        assertTrue(access.state.value.devices.isEmpty())
        assertFalse(access.authorize(id))
    }
    @Test fun scanFailurePreservesVisibleSnapshotButBlocksAuthorization() = withAccess { platform, access ->
        val id = access.state.value.devices.single().id
        platform.failScan = true
        access.refresh()
        assertTrue(access.state.value.failed)
        assertEquals(id, access.state.value.devices.single().id)
        assertFalse(access.authorize(id))
        platform.failScan = false
        access.refresh()
        assertFalse(access.state.value.failed)
        assertEquals(id, access.state.value.devices.single().id)
        assertEquals(NativeUsbAccess.Event.NONE, access.state.value.event)
    }
    @Test fun failedSystemRequestClearsPending() = withAccess { platform, access ->
        platform.failRequest = true
        assertFalse(access.authorize(access.state.value.devices.single().id))
        assertNull(access.state.value.pendingId)
        assertEquals(NativeUsbAccess.Event.FAILED, access.state.value.event)
    }
    @Test fun duplicatesInvalidMetadataAndOverLimitListsFailClosed() = withAccess { platform, access ->
        for (rows in listOf(listOf(endpoint, endpoint), listOf(endpoint.copy(vendorId = -1)),
            (0..NativeUsbAccess.MAX_DEVICES).map { endpoint.copy(identity = "$it") })) {
            platform.attached = rows; access.refresh()
            assertTrue(access.state.value.failed)
            assertFalse(access.authorize(access.state.value.devices.single().id))
        }
    }
    @Test fun unsupportedDevicesRemainReadableWithoutEnumerating() {
        val platform = Platform().apply { supported = false; failScan = true }
        NativeUsbAccess(platform).use { access ->
            assertFalse(access.state.value.supported)
            assertFalse(access.state.value.failed)
            assertTrue(access.state.value.devices.isEmpty())
            assertFalse(access.authorize("anything"))
        }
    }
    @Test fun receiverRegistrationFailureRequiresSuccessfulRetryBeforeAuthorization() {
        val platform = Platform().apply { failWatch = true; attached = listOf(endpoint) }
        NativeUsbAccess(platform).use { access ->
            assertTrue(access.state.value.failed)
            assertTrue(access.state.value.devices.isEmpty())
            assertFalse(access.authorize("anything"))
            platform.failWatch = false; access.refresh()
            assertFalse(access.state.value.failed)
            assertTrue(access.authorize(access.state.value.devices.single().id))
        }
    }
    @Test fun metadataLabelsAreBoundedAndExcludeControlAndDirectionOverrides() {
        assertEquals("USB device", NativeUsbAccess.safeLabel("\n USB\u202E device\u0000 "))
        assertEquals(80, NativeUsbAccess.safeLabel("x".repeat(1000)).length)
    }
    @Test fun frameworkEnumerationAndReceiverLifecycleDoNotOpenDevices() {
        NativeUsbAccess.create(InstrumentationRegistry.getInstrumentation().targetContext).use { access ->
            access.refresh()
            assertFalse("Framework USB enumeration failed", access.state.value.failed)
            assertNull(access.state.value.pendingId)
            access.close()
            access.refresh()
            assertTrue(access.state.value.devices.isEmpty())
        }
    }
}
