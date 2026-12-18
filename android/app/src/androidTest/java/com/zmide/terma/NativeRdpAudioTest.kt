package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Process
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.BeforeClass
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.io.FileInputStream

/** Independent RDPSND wire peer plus real Android focus/lifecycle; no physical listening claim. */
class NativeRdpAudioTest : NativeRdpUiTest() {
    companion object {
        @BeforeClass @JvmStatic fun runtime() {
            RuntimeSession.connect(InstrumentationRegistry.getInstrumentation().targetContext)
        }
    }
    private fun connected(mode: RdpAudioMode = RdpAudioMode.LOCAL,
        test: (NativeRdpSession, RdpPreviewActivity) -> Unit) {
        RdpProtocolFixture.Peer().use { peer ->
            val session = NativeRdpSession("127.0.0.1", peer.port, "fixture", byteArrayOf(),
                width = 800, height = 600, audioMode = mode)
            val activity = openSession(session)
            try {
                eventually {
                    check(session.state.value.stage !in setOf(NativeRdpSession.Stage.FAILED,
                        NativeRdpSession.Stage.STOPPED)) { session.state.value.toString() }
                    session.state.value.stage == NativeRdpSession.Stage.CERTIFICATE
                }
                click(context.getString(R.string.rdp_certificate_accept))
                eventually {
                    check(session.state.value.stage != NativeRdpSession.Stage.FAILED) { session.state.value.code }
                    session.state.value.stage == NativeRdpSession.Stage.CONNECTED
                        && RdpProtocolFixture.inspect()[3] > 0
                }
                val stats = RdpProtocolFixture.audioInspect()
                assertEquals(listOf(if (mode == RdpAudioMode.LOCAL) 1 else 0,
                    if (mode == RdpAudioMode.LOCAL) 1 else 0,
                    if (mode == RdpAudioMode.REMOTE) 1 else 0, 0, 0), stats.take(5))
                test(session, activity)
            } finally {
                session.stop()
                eventually { session.state.value.stage in setOf(NativeRdpSession.Stage.STOPPED, NativeRdpSession.Stage.FAILED)
                    && session.frameInfo().all { it == 0L } }
                finishSession(activity)
            }
        }
    }
    private fun formats(session: NativeRdpSession) {
        RdpProtocolFixture.audioCommand(1)
        eventually {
            check(session.state.value.stage == NativeRdpSession.Stage.CONNECTED) {
                "${session.state.value}; audio=${RdpProtocolFixture.audioInspect().toList()}"
            }
            RdpProtocolFixture.audioInspect()[6] == 1
        }
        val stats = RdpProtocolFixture.audioInspect()
        assertEquals(2, stats[5])
        assertEquals(22050, stats[10])
        assertEquals(1, stats[11])
        assertEquals(0, stats[12])
    }
    private fun wave(command: Int, confirmations: Int) {
        RdpProtocolFixture.audioCommand(command)
        eventually { RdpProtocolFixture.audioInspect()[8] >= confirmations }
        assertEquals(command, RdpProtocolFixture.audioInspect()[9])
        assertEquals(0, RdpProtocolFixture.audioInspect()[12])
    }
    @Test fun pcm16StereoMonoLegacyTrainingAndVolumeReachAndroidOutput() = connected { session, _ ->
        formats(session)
        RdpProtocolFixture.audioCommand(8)
        eventually { RdpProtocolFixture.audioInspect()[7] == 1 }
        wave(2, 2)
        screenshot("audio-stereo", desktop = true)
        // Retain task-owned diagnostics so the host can inspect real AudioFlinger tracks.
        instrumentation.uiAutomation.executeShellCommand("dumpsys media.audio_flinger").use { descriptor ->
            val report = FileInputStream(descriptor.fileDescriptor).bufferedReader().readText()
            File(context.cacheDir, "rdp-ui/audio-flinger.txt").writeText(report)
            assertTrue("Android audio service should expose this process", report.contains(Process.myPid().toString()))
        }
        wave(10, 4)
        screenshot("audio-mono", desktop = true)
        wave(3, 6)
        RdpProtocolFixture.audioCommand(6)
        eventually { RdpProtocolFixture.audioInspect()[13] == 1 }
        wave(2, 8)
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }
    @Test fun disabledSoundNegotiatesNoOutputOrDeviceChannels() = connected(RdpAudioMode.OFF) { _, _ ->
        assertEquals(0, RdpProtocolFixture.audioInspect()[0])
    }
    @Test fun remoteSoundSetsServerFlagWithoutPhoneOutputOrDevices() = connected(RdpAudioMode.REMOTE) { _, _ ->
        assertEquals(1, RdpProtocolFixture.audioInspect()[2])
    }
    @Test fun unsupportedFormatsAreNotAdvertisedAndDoNotBreakDesktop() = connected { session, _ ->
        RdpProtocolFixture.audioCommand(7)
        eventually { RdpProtocolFixture.audioInspect()[6] == 1 }
        assertEquals(0, RdpProtocolFixture.audioInspect()[5])
        assertEquals(0, RdpProtocolFixture.audioInspect()[8])
        assertEquals(NativeRdpSession.Stage.CONNECTED, session.state.value.stage)
    }
    @Test fun oversizedFormatCountStopsBeforePlayback() = connected { session, _ ->
        RdpProtocolFixture.audioCommand(4)
        eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
        assertEquals(0, RdpProtocolFixture.audioInspect()[6])
        assertEquals(0, RdpProtocolFixture.audioInspect()[8])
    }
    @Test fun invalidWaveIndexStopsWithoutConfirmation() = connected { session, _ ->
        formats(session)
        RdpProtocolFixture.audioCommand(5)
        eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
        assertEquals(0, RdpProtocolFixture.audioInspect()[8])
    }
    @Test fun competingAndroidFocusStopsSessionAndDoesNotAutoResume() = connected { session, _ ->
        formats(session); wave(2, 2)
        val competing = RdpAudioFocus(context) {}
        try {
            instrumentation.runOnMainSync { assertTrue(competing.acquire()) }
            eventually { session.state.value.stage == NativeRdpSession.Stage.FAILED }
            assertEquals("RDP_AUDIO_FOCUS", session.state.value.code)
            node { it.text?.toString() == context.getString(R.string.rdp_audio_focus_lost) }
            screenshot("audio-focus-lost")
            instrumentation.runOnMainSync { competing.close() }
            session.start()
            assertEquals(NativeRdpSession.Stage.FAILED, session.state.value.stage)
        } finally { instrumentation.runOnMainSync { competing.close() } }
    }
    @Test fun backgroundStopsPlayingAndReturningDoesNotReconnect() = connected { session, activity ->
        formats(session); wave(2, 2)
        assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME))
        eventually { session.state.value.stage == NativeRdpSession.Stage.STOPPED }
        context.startActivity(Intent(context, RdpPreviewActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        node { it.text?.toString() == context.getString(R.string.rdp_stopped) }
        screenshot("audio-background")
        assertFalse(activity.isFinishing)
        assertArrayEquals(longArrayOf(0, 0, 0), session.frameInfo())
    }
}
