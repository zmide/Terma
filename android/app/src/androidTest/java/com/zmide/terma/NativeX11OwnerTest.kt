package com.zmide.terma

import android.app.ActivityManager
import android.graphics.PixelFormat
import android.media.ImageReader
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.Assert.*
import org.junit.Test

class NativeX11OwnerTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private fun fixture() = NativeX11Session(context)
    private suspend fun ready(session: NativeX11Session) {
        session.start()
        val state = withTimeout(25_000) { session.state.first {
            it.stage == NativeX11Session.Stage.READY || it.stage == NativeX11Session.Stage.FAILED
        } }
        assertEquals(state.code, NativeX11Session.Stage.READY, state.stage)
    }
    private suspend fun close(session: NativeX11Session) {
        session.close()
        withTimeout(25_000) { session.awaitClosed() }
    }
    @Test fun stoppedOwnersPurgeOnlyTheirOwnDirectoryAndReopen() = runBlocking {
        val runtime = RuntimeSession.connect(context)
        val sibling = File(context.cacheDir, "x11-${UUID.randomUUID()}").apply { check(mkdir()) }
        val keep = File(sibling, "keep.txt").apply { writeText("preserve") }
        try {
            for (trusted in arrayOf(false, true)) {
                val session = fixture()
                val reader = ImageReader.newInstance(640, 512, PixelFormat.RGBX_8888, 3)
                try {
                    ready(session)
                    assertTrue(session.active())
                    assertEquals(0, session.surface(reader.surface))
                    val grant = session.authorize(trusted)
                    try { assertEquals(if (trusted) 1 else 0, grant[0].toInt()) }
                    finally { grant.fill(0) }
                    assertEquals(0, session.input(3, 38, 1))
                    assertEquals(0, session.surface(null))
                    close(session)
                    assertEquals(NativeX11Session.Stage.STOPPED, session.state.value.stage)
                    assertFalse(session.active())
                    assertFalse(session.directory.exists())
                    assertEquals("preserve", keep.readText())
                    assertSame(runtime, runtime.refresh())
                } finally { close(session); reader.close() }
            }
        } finally { check(sibling.deleteRecursively()) }
    }
    @Test fun overlappingOwnerCannotStopExistingSession() = runBlocking {
        val first = fixture(); val second = fixture()
        try {
            ready(first)
            second.start()
            withTimeout(25_000) { second.awaitClosed() }
            assertEquals(NativeX11Session.Stage.FAILED, second.state.value.stage)
            assertEquals("X11_BUSY", second.state.value.code)
            assertTrue(first.active())
            assertTrue(first.directory.isDirectory)
            close(first)
            val next = fixture()
            try { ready(next) } finally { close(next) }
        } finally { close(second); close(first) }
    }
    @Test fun closingBeforeStartupCreatesNoNativeProcessOrAssets() = runBlocking {
        val session = fixture()
        close(session)
        assertEquals(NativeX11Session.Stage.STOPPED, session.state.value.stage)
        assertFalse(session.directory.exists())
        assertFalse(session.active())
    }
    @Test fun missingEngineRollsBackAndReleasesOwnership() = runBlocking {
        val session = NativeX11Session(context, X11MissingEngineFixtureService::class.java)
        try {
            session.start()
            withTimeout(25_000) { session.awaitClosed() }
            assertEquals(NativeX11Session.Stage.FAILED, session.state.value.stage)
            assertEquals("X11_STARTUP", session.state.value.code)
            assertFalse(session.directory.exists())
            val next = fixture()
            try { ready(next) } finally { close(next) }
        } finally { close(session) }
    }
    @Test fun unexpectedNativeDeathCleansOwnerAndAllowsFreshSession() = runBlocking {
        val session = fixture()
        try {
            ready(session)
            val process = context.getSystemService(ActivityManager::class.java).runningAppProcesses
                .single { it.processName == "${context.packageName}:x11" }
            assertNotEquals(Process.myPid(), process.pid)
            Process.killProcess(process.pid)
            withTimeout(25_000) { session.awaitClosed() }
            assertEquals(NativeX11Session.Stage.FAILED, session.state.value.stage)
            assertEquals("X11_CONNECTION", session.state.value.code)
            assertFalse(session.directory.exists())
            val next = fixture()
            try { ready(next) } finally { close(next) }
        } finally { close(session) }
    }
}
