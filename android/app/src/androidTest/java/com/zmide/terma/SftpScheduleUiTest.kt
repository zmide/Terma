package com.zmide.terma

import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme

/** Production policy controls: explicit opt-in, restricted providers and reachable confirmation. */
class SftpScheduleUiTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val ui = NativeUiDriver(instrumentation)

    @Test fun scheduledReviewShowsOnlyTheExactSavedConnection() {
        val saved = NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester")
        val unrelated = NativeSftpSync.Connection(8, "Other", "other.test", 22, "tester")
        val task = NativeSftpSchedules.Task(java.util.UUID.randomUUID().toString(),
            "Fixture", Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ATerma"),
            listOf("primary:Terma"), saved, "a".repeat(64), "/remote",
            NativeSftpSync.Mode.BIDIRECTIONAL, 60, true, false, 1000)

        assertEquals(listOf(unrelated, saved), visibleSftpSyncConnections(listOf(unrelated, saved), null))
        assertEquals(listOf(saved), visibleSftpSyncConnections(listOf(unrelated, saved), task))
        assertTrue(visibleSftpSyncConnections(listOf(unrelated), task).isEmpty())
        assertTrue(visibleSftpSyncConnections(listOf(saved, saved.copy(name = "Duplicate")), task).isEmpty())
    }

    @Test fun reviewActionIsAvailableOnlyWhilePausedAndIdle() {
        val task = mutableStateOf(NativeSftpSchedules.Task(java.util.UUID.randomUUID().toString(),
            "Fixture", Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ATerma"),
            listOf("primary:Terma"), NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester"),
            "a".repeat(64), "/remote", NativeSftpSync.Mode.BIDIRECTIONAL, 60, true, false, 1000))
        val busy = mutableStateOf(false)
        var opened = 0
        SftpScheduleTestActivity.content = {
            MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
                    .safeDrawingPadding().padding(horizontal = 16.dp)) {
                    SftpScheduleReviewAction(task.value, !busy.value) { opened++ }
                }
            }
        }
        val activity = instrumentation.startActivitySync(
            Intent(context, SftpScheduleTestActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)) as SftpScheduleTestActivity
        try {
            fun action(enabled: Boolean = true) =
                ui.waitTextAction(activity.getString(R.string.sftp_schedule_review), enabled)
            assertTrue(action().isEnabled)
            ui.tap(action())
            assertEquals(1, opened)
            instrumentation.runOnMainSync { task.value = task.value.copy(enabled = true) }
            assertFalse(action(false).isEnabled)
            instrumentation.runOnMainSync { task.value = task.value.copy(enabled = false, runOnce = true) }
            assertFalse(action(false).isEnabled)
            instrumentation.runOnMainSync {
                task.value = task.value.copy(runOnce = false, result = NativeSftpSchedules.Result.RUNNING)
            }
            assertFalse(action(false).isEnabled)
            instrumentation.runOnMainSync { task.value = task.value.copy(result = NativeSftpSchedules.Result.ATTENTION) }
            assertTrue(action().isEnabled)
            instrumentation.runOnMainSync { busy.value = true }
            assertFalse(action(false).isEnabled)
            assertEquals(1, opened)
        } finally {
            instrumentation.runOnMainSync { activity.finishAndRemoveTask() }
            SftpScheduleTestActivity.content = null
        }
    }

    @Test fun updatePolicyRequiresVerifiedBaselineAndExplicitTouch() {
        val verified = mutableStateOf(false)
        val loaded = mutableStateOf(false)
        val root = mutableStateOf(Uri.parse("content://com.android.externalstorage.documents/tree/primary%3ATerma"))
        val plan = NativeSftpSync.Plan(NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester"),
            0, 0, emptyList(), "/remote", mode = NativeSftpSync.Mode.BIDIRECTIONAL)
        val owner = InstrumentationRegistry.getArguments().getString("restoreFixtureId").orEmpty()
        require(owner.matches(Regex("[a-f0-9-]{36}")))
        val output = File(context.cacheDir, "restore-ui-$owner").apply { mkdirs() }
        fun capture(name: String) {
            instrumentation.waitForIdleSync()
            val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
            try { File(output, "schedule-$name.png").outputStream().use {
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it))
            } } finally { bitmap.recycle() }
        }
        SftpScheduleTestActivity.content = {
                MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                    Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background)
                        .safeDrawingPadding().padding(horizontal = 16.dp).verticalScroll(rememberScrollState())) {
                        SftpScheduleCreate(null, NativeFolders(context), root.value, listOf("primary:Terma"),
                            plan, verified.value, true, {}, baselineLoaded = loaded.value)
                    }
                }
            }
        val activity = instrumentation.startActivitySync(
            Intent(context, SftpScheduleTestActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)) as SftpScheduleTestActivity
        val label = activity.getString(R.string.sftp_schedule_update_existing)
        val directoryLabel = activity.getString(R.string.sftp_schedule_delete_directories)
        val deletionLabel = activity.getString(R.string.sftp_schedule_delete_remote)
        val restoreLabel = activity.getString(R.string.sftp_schedule_restore_missing)
        val restoreHint = activity.getString(R.string.sftp_schedule_restore_hint)
        val content = activity.getString(R.string.sftp_schedule_update_hint)
        val requirement = activity.getString(R.string.sftp_schedule_update_requires)
        ui.waitText(activity.getString(R.string.sftp_schedule_hint))
        instrumentation.waitForIdleSync()
        instrumentation.uiAutomation.waitForIdle(500, 5000)
        val scroll = ui.waitForScrollableOrRoot()
        fun policy(text: String): android.view.accessibility.AccessibilityNodeInfo {
            val labelNode = ui.revealText(text, scroll)
            var node: android.view.accessibility.AccessibilityNodeInfo? = labelNode
            var disabled: android.view.accessibility.AccessibilityNodeInfo? = null
            while (node != null) {
                if (node.isClickable || node.isCheckable) return node
                if (disabled == null && node != labelNode && !node.isEnabled) disabled = node
                node = node.parent
            }
            return checkNotNull(disabled) { "Policy action is missing" }
        }
        fun option(enabled: Boolean): android.view.accessibility.AccessibilityNodeInfo {
            policy(label)
            // Snapshot state is applied on the next Compose frame, after a
            // runOnMainSync state write has returned to the instrumentation.
            return (if (enabled) ui.waitTextAction(label, enabled = true)
                else ui.waitTextChecked(label, checked = false, enabled = false))
                .also { assertEquals(enabled, it.isEnabled) }
        }
        fun checked(text: String, expected: Boolean = false): Boolean {
            policy(text)
            return ui.waitTextChecked(text, expected).isChecked
        }
        try {
            policy(directoryLabel)
            assertFalse(ui.waitTextChecked(directoryLabel, checked = false, enabled = false).isEnabled)
            for (minutes in listOf(15, 360, 1440, 60)) {
                val interval = activity.getString(R.string.sftp_schedule_interval, minutes)
                ui.tap(ui.revealTextAction(interval, scroll))
                ui.tap(ui.revealTextAction(activity.getString(R.string.sftp_schedule_create), scroll))
                ui.revealText(activity.getString(R.string.sftp_schedule_confirm, minutes,
                    activity.getString(R.string.sftp_sync_both)), scroll)
                ui.tap(ui.revealTextAction(activity.getString(R.string.share_receive_close), scroll))
            }
            ui.revealTextAction(activity.getString(R.string.sftp_schedule_interval, 60), scroll)
            capture("intervals")
            option(false)
            policy(restoreLabel)
            assertFalse(ui.waitTextChecked(restoreLabel, checked = false, enabled = false).isEnabled)
            ui.revealText(requirement, scroll)
            capture("requires")
            instrumentation.runOnMainSync { verified.value = true }
            option(false)
            instrumentation.runOnMainSync { loaded.value = true }
            ui.tap(option(true))
            ui.revealText(content, scroll)
            capture("selected")
            ui.tap(ui.revealTextAction(restoreLabel, scroll))
            assertTrue(checked(restoreLabel, expected = true))
            policy(deletionLabel)
            assertFalse(ui.waitTextChecked(deletionLabel, checked = false, enabled = false).isEnabled)
            ui.revealText(restoreHint, scroll)
            capture("restore-selected")
            ui.tap(ui.revealTextAction(activity.getString(R.string.sftp_schedule_create), scroll))
            ui.revealText(restoreHint, scroll)
            capture("restore-confirmation")
            assertFalse(ui.revealTextAction(activity.getString(R.string.sftp_schedule_save), scroll).isEnabled)
            ui.tap(ui.revealTextAction(activity.getString(R.string.share_receive_close), scroll))
            ui.tap(ui.revealTextAction(restoreLabel, scroll))
            assertFalse(checked(restoreLabel))
            ui.tap(ui.revealTextAction(deletionLabel, scroll))
            policy(restoreLabel)
            assertFalse(ui.waitTextChecked(restoreLabel, checked = false, enabled = false).isEnabled)
            assertFalse(checked(directoryLabel))
            ui.tap(ui.revealTextAction(directoryLabel, scroll))
            capture("directory-selected")
            assertTrue(checked(directoryLabel, expected = true))
            ui.tap(ui.revealTextAction(activity.getString(R.string.sftp_schedule_create), scroll))
            ui.revealText(content, scroll)
            ui.revealText(directoryLabel, scroll)
            capture("directory-confirmation")
            val save = ui.revealTextAction(activity.getString(R.string.sftp_schedule_save), scroll)
            assertFalse(save.isEnabled) // No runtime session; a view test must never save a real task.
            ui.swipeUp(scroll)
            val close = ui.revealTextAction(activity.getString(R.string.share_receive_close), scroll)
            ui.assertVisible(close)
            capture("confirmation")
            ui.tap(close)
            ui.tap(ui.revealTextAction(deletionLabel, scroll))
            policy(directoryLabel)
            assertFalse(ui.waitTextChecked(directoryLabel, checked = false, enabled = false).isEnabled)
            ui.tap(ui.revealTextAction(deletionLabel, scroll))
            assertFalse(checked(directoryLabel)) // Changing directions requires a fresh opt-in.
            instrumentation.runOnMainSync { root.value = Uri.parse("content://other.documents/tree/primary%3ATerma") }
            option(false)
            assertFalse(checked(directoryLabel))
        } catch (error: Throwable) {
            capture("requires")
            throw error
        } finally {
            instrumentation.runOnMainSync { activity.finishAndRemoveTask() }
            SftpScheduleTestActivity.content = null
        }
    }
}
