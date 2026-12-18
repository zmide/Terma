package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.Assert.*
import org.junit.Test

class NativeX11WorkspaceTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private suspend fun ready(owner: X11Workspace): NativeX11Session {
        assertTrue(owner.open())
        val session = checkNotNull(owner.session.value)
        withTimeout(25_000) {
            session.state.first { it.stage == NativeX11Session.Stage.READY || it.stage == NativeX11Session.Stage.FAILED }
            while (!NodeX11Authorization.available() && session.active()) delay(20)
        }
        assertTrue(session.state.value.toString(), session.active())
        assertTrue(NodeX11Authorization.available())
        return session
    }
    private suspend fun closed(session: NativeX11Session) {
        withTimeout(25_000) { session.awaitClosed() }
        assertFalse(session.active())
        assertFalse(session.directory.exists())
    }
    @Test fun requiresAuthenticatedWorkspaceAndCannotReopenAfterDisposal() = runBlocking {
        val owner = X11Workspace(context)
        try {
            assertFalse(owner.open())
            assertNull(owner.session.value)
            owner.close()
            owner.access(RuntimeSession.connect(context))
            assertFalse(owner.open())
        } finally { owner.close() }
    }
    @Test fun backgroundRevokesGrantAndAllowsFreshDisplay() = runBlocking {
        val owner = X11Workspace(context)
        val runtime = RuntimeSession.connect(context)
        try {
            owner.access(runtime)
            val first = ready(owner)
            val grant = NodeX11Authorization.authorize("untrusted")
            val id = String(grant, 0, 36, Charsets.US_ASCII)
            grant.fill(0)
            assertTrue(NodeX11Authorization.active(id))
            owner.access(runtime)
            assertSame(first, owner.session.value)
            owner.access(null)
            assertNull(owner.session.value)
            assertFalse(NodeX11Authorization.active(id))
            assertFalse(owner.open())
            closed(first)
            assertSame(runtime, runtime.refresh())
            owner.access(runtime)
            val second = ready(owner)
            assertNotSame(first, second)
            owner.stop()
            closed(second)
        } finally { owner.close() }
    }
    @Test fun releasedSshLeaseAllowsExplicitFreshDisplay() = runBlocking {
        val owner = X11Workspace(context)
        try {
            owner.access(RuntimeSession.connect(context))
            val first = ready(owner)
            val grant = NodeX11Authorization.authorize("untrusted")
            val id = String(grant, 0, 36, Charsets.US_ASCII)
            grant.fill(0)
            NodeX11Authorization.release(id)
            closed(first)
            assertFalse(NodeX11Authorization.active(id))
            val second = ready(owner)
            assertNotSame(first, second)
            owner.stop()
            closed(second)
        } finally { owner.close() }
    }
    @Test fun unrelatedHostIsNotDisposedByFailedOwner() = runBlocking {
        val first = NativeX11Session(context)
        val owner = X11Workspace(context)
        try {
            first.start()
            withTimeout(25_000) { first.state.first { it.stage == NativeX11Session.Stage.READY } }
            NodeX11Authorization.install(first)
            owner.access(RuntimeSession.connect(context))
            assertTrue(owner.open())
            val rejected = checkNotNull(owner.session.value)
            closed(rejected)
            assertEquals("X11_BUSY", rejected.state.value.code)
            owner.access(null)
            assertTrue(first.active())
            assertTrue(NodeX11Authorization.available())
            NodeX11Authorization.remove(first)
            closed(first)
            owner.access(RuntimeSession.connect(context))
            val retry = ready(owner)
            assertNotSame(rejected, retry)
            owner.stop()
            closed(retry)
        } finally {
            owner.close()
            NodeX11Authorization.remove(first)
            first.close()
            closed(first)
        }
    }
}
