package com.zmide.terma

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.setContent
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.ui.Modifier
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SftpSyncUiTest {
    @Test fun completedCopyProgressBelongsToTheAcceptedOperationAndConnection() {
        val root = Uri.parse("content://fixture/tree/selected")
        val completed = NativeSftpCopies.State(phase = NativeSftpCopies.Phase.COMPLETE,
            root = root, directory = "selected", total = 3, copied = 3,
            operationId = "accepted", connectionId = 7, remoteRoot = "/remote")
        assertTrue(visibleSftpCopyProgress(completed, root, "selected", 7, "/remote", "accepted", false))
        assertFalse(visibleSftpCopyProgress(completed, root, "selected", 7, "/remote", null, false))
        assertFalse(visibleSftpCopyProgress(completed, root, "selected", 7, "/remote", "another-run", false))
        assertFalse(visibleSftpCopyProgress(completed, root, "selected", 7, "/remote", "accepted", true))
        for (copy in listOf(completed, completed.copy(phase = NativeSftpCopies.Phase.UPLOADING),
            completed.copy(phase = NativeSftpCopies.Phase.FAILED, incomplete = true))) {
            assertFalse(visibleSftpCopyProgress(copy, Uri.parse("content://fixture/tree/another"), "selected",
                7, "/remote", "accepted", false))
            assertFalse(visibleSftpCopyProgress(copy, root, "another", 7, "/remote", "accepted", false))
            assertFalse(visibleSftpCopyProgress(copy, root, "selected", 8, "/remote", "accepted", false))
            assertFalse(visibleSftpCopyProgress(copy, root, "selected", null, "/remote", "accepted", false))
            assertFalse(visibleSftpCopyProgress(copy, root, "selected", 7, "/another", "accepted", false))
        }
    }

    @Test fun activeCopiesAndRecoveryWarningsSurviveRecomparisonWithoutReplayingSuccess() {
        val root = Uri.parse("content://fixture/tree/selected")
        val copy = NativeSftpCopies.State(phase = NativeSftpCopies.Phase.COPYING,
            root = root, directory = "selected", operationId = "running", connectionId = 7, remoteRoot = "/remote")
        assertTrue(visibleSftpCopyProgress(copy, root, "selected", 7, null, null, true))
        for (phase in listOf(NativeSftpCopies.Phase.FAILED, NativeSftpCopies.Phase.STOPPED)) {
            assertFalse(visibleSftpCopyProgress(copy.copy(phase = phase), root, "selected", 7, "/remote", null, false))
            assertTrue(visibleSftpCopyProgress(copy.copy(phase = phase, incomplete = true),
                root, "selected", 7, "/remote", null, true))
            assertTrue(visibleSftpCopyProgress(copy.copy(phase = phase, stagingRetained = true),
                root, "selected", 7, "/remote", null, false))
        }
    }

    @Test fun comparisonScreenFitsAndBackClosesIt() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val ui = NativeUiDriver(instrumentation)
        val context = instrumentation.targetContext
        val activity = instrumentation.startActivitySync(
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ) as MainActivity
        val closed = CountDownLatch(1)
        try {
            instrumentation.runOnMainSync {
                activity.setContent {
                    MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                        Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                            SftpSyncScreen(null, NativeFolders(context),
                                Uri.parse("content://fixture/tree/selected"), "fixture-selected", "Fixture", closed::countDown)
                        }
                    }
                }
            }
            val title = ui.waitText(context.getString(R.string.sftp_sync_title))
            val remote = ui.waitDescription(context.getString(R.string.sftp_sync_remote))
            val noConnections = ui.waitText(context.getString(R.string.sftp_sync_no_connections))
            for (node in listOf(title, remote, noConnections)) {
                ui.assertVisible(node)
            }
            ui.tap(title)
            assertFalse("Tapping the title must not close the view", closed.await(250, TimeUnit.MILLISECONDS))
            ui.tap(ui.waitText(context.getString(R.string.folder_up)))
            assertTrue("Back action should close the comparison screen", closed.await(3, TimeUnit.SECONDS))
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

}
