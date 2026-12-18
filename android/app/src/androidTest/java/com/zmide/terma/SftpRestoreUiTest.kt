package com.zmide.terma

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.SystemClock
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.*
import org.junit.Test
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme

/** Production dialog hit testing, large fonts and long lists; no file mutation. */
class SftpRestoreUiTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val ui = NativeUiDriver(instrumentation)

    private fun plan(upload: Boolean, updating: Boolean, folders: Boolean = false): NativeSftpSync.Plan {
        val entries = (1..80).flatMap { index ->
            val name = "long-file-name-$index-" + "文件内容".repeat(12) + ".txt"
            val node = NativeSftpSync.Node(name, null, false, 5, 100)
            if (folders) listOf(name to node.copy(directory = true, size = null, modifiedAtSeconds = null),
                "$name/child.txt" to node.copy(id = "$name/child.txt"),
                "$name/empty" to node.copy(id = "$name/empty", directory = true, size = null, modifiedAtSeconds = null))
            else listOf(name to node)
        }.toMap()
        val remote = entries.mapValues { (name, node) -> node.copy(id = null, remotePath = "/$name") }
        val localEntries = if (updating || upload) entries else emptyMap()
        val remoteEntries = if (updating || !upload) remote else emptyMap()
        return NativeSftpSync.Plan(
            NativeSftpSync.Connection(7, "Fixture", "example.test", 22, "tester"),
            localEntries.size, remoteEntries.size,
            entries.map { (name, _) -> NativeSftpSync.Action(name,
                if (!updating) NativeSftpSync.ActionType.CONFLICT else if (upload)
                    NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD,
                if (updating) NativeSftpSync.Reason.CONTENT_DIFFERENT else NativeSftpSync.Reason.BASELINE_MISSING,
                localEntries[name], remoteEntries[name]) },
            localEntries = localEntries, remoteEntries = remoteEntries,
            content = if (updating) NativeSftpContent.Report(
                entries.mapValues { NativeSftpContent.Match.DIFFERENT },
                entries.mapValues { NativeSftpContent.Hashes("a".repeat(64), "b".repeat(64)) }
            ) else null
        )
    }

    private fun verifyDialog(upload: Boolean, updating: Boolean = false, conflicts: Boolean = false,
        newItems: Boolean = false, deleting: Boolean = false) {
        val activity = instrumentation.startActivitySync(
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ) as MainActivity
        val enabled = mutableStateOf(true)
        val writable = mutableStateOf(true)
        val supported = mutableStateOf(true)
        val calls = AtomicInteger()
        val confirmedPaths = AtomicReference<Set<String>>()
        val restoring = !updating && !conflicts && !newItems && !deleting
        val original = plan(if (deleting) !upload else upload, updating || conflicts, folders = restoring || deleting)
        val selected = if (!newItems) original else original.copy(actions = original.actions.map {
            it.copy(type = if (upload) NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD,
                reason = if (upload) NativeSftpSync.Reason.LOCAL_ONLY else NativeSftpSync.Reason.REMOTE_ONLY)
        })
        val owner = InstrumentationRegistry.getArguments().getString("restoreFixtureId").orEmpty()
        require(owner.matches(Regex("[a-f0-9-]{36}")))
        val output = File(context.cacheDir, "restore-ui-$owner").apply { mkdirs() }
        val entry = activity.getString(if (deleting) {
            if (upload) R.string.sftp_delete_remote else R.string.sftp_delete_device
        } else if (conflicts) {
            if (upload) R.string.sftp_conflict_upload else R.string.sftp_conflict_download
        } else if (newItems) {
            if (upload) R.string.sftp_upload_start else R.string.sftp_copy_start
        } else if (updating) {
            if (upload) R.string.sftp_update_remote_start else R.string.sftp_update_start
        } else if (upload) R.string.sftp_restore_remote else R.string.sftp_restore_device, 80)
        val confirm = activity.getString(if (deleting) R.string.sftp_delete_confirm
            else if (conflicts) R.string.sftp_conflict_confirm
            else if (newItems) R.string.sftp_new_copy_confirm
            else if (updating) R.string.sftp_update_confirm else R.string.sftp_restore_confirm)
        val countLabel = if (conflicts || newItems || restoring || deleting) R.string.sftp_branches_selected else R.string.sftp_files_selected
        val close = activity.getString(R.string.share_receive_close)
        val clear = activity.getString(R.string.folder_clear)
        val all = activity.getString(R.string.folder_select_all)
        val firstPath = selected.actions.minBy { it.relative }.relative
        val firstLabel = activity.getString(R.string.folder_select_item, firstPath)
        fun open() = ui.tap(ui.waitTextAction(entry))
        fun capture(name: String) {
            instrumentation.waitForIdleSync()
            var screen = instrumentation.uiAutomation.takeScreenshot()
            repeat(20) {
                if (screen == null) {
                    SystemClock.sleep(100)
                    screen = instrumentation.uiAutomation.takeScreenshot()
                }
            }
            val image = requireNotNull(screen) { "System screenshot unavailable" }
            try {
                File(output, "${if (deleting) "delete-" else if (conflicts) "conflict-" else if (newItems) "new-" else if (updating) "update-" else ""}${if (upload) "upload" else "download"}-$name.png").outputStream().use {
                    check(image.compress(Bitmap.CompressFormat.PNG, 100, it))
                }
            } finally { image.recycle() }
        }
        fun visibleActions() {
            var previous = ""
            var observed = ""
            repeat(30) {
                instrumentation.waitForIdleSync()
                val confirmAction = ui.waitTextAction(confirm)
                val closeAction = ui.waitTextAction(close)
                if (confirmAction.refresh() && closeAction.refresh()) {
                    val first = Rect().also(confirmAction::getBoundsInScreen)
                    val second = Rect().also(closeAction::getBoundsInScreen)
                    val window = Rect().also(requireNotNull(instrumentation.uiAutomation.rootInActiveWindow)::getBoundsInScreen)
                    observed = "confirm=$first, close=$second, window=$window"
                    if (!first.isEmpty && !second.isEmpty && !Rect.intersects(first, second) &&
                        window.contains(first) && window.contains(second)) {
                        if (previous == observed) {
                            ui.assertVisible(confirmAction)
                            ui.assertVisible(closeAction)
                            return
                        }
                        previous = observed
                    } else previous = ""
                }
                SystemClock.sleep(100)
            }
            fail("Confirmation actions did not settle without overlap inside the dialog: $observed")
        }
        try {
            instrumentation.runOnMainSync {
                activity.setContent {
                    MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                        Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).safeDrawingPadding()) {
                            val confirmed: (Boolean, Set<String>) -> Unit = { direction, paths ->
                                assertEquals(upload, direction)
                                confirmedPaths.set(paths)
                                calls.incrementAndGet()
                            }
                            if (deleting) {
                                val record = NativeSftpBaseline.Record("a".repeat(64), 1,
                                    selected.actions.associate { action ->
                                        val directory = (action.local ?: checkNotNull(action.remote)).directory
                                        action.relative to NativeSftpBaseline.Entry(directory, if (directory) null else "b".repeat(64))
                                    })
                                val comparison = NativeSftpBaseline.Comparison(selected, record.key,
                                    NativeSftpBaseline.Loaded(NativeSftpBaseline.Status.LOADED, record))
                                SftpDeletionActions(selected, comparison, enabled.value, writable.value,
                                    supported.value, confirmed)
                            } else if (conflicts || newItems) SftpBranchCopyActions(selected, enabled.value, writable.value,
                                if (conflicts) NativeSftpCopies.Selection.CONFLICT_COPIES
                                else NativeSftpCopies.Selection.NEW_BRANCHES, confirmed)
                            else if (updating) SftpUpdateActions(selected, enabled.value, writable.value,
                                supported.value, confirmed)
                            else {
                                val source = if (upload) selected.localEntries else selected.remoteEntries
                                val baseline = NativeSftpBaseline.Record("a".repeat(64), 1, source.mapValues { (_, node) ->
                                    NativeSftpBaseline.Entry(node.directory, if (node.directory) null else "b".repeat(64))
                                })
                                SftpRestoreActions(selected, enabled.value, writable.value, baseline, confirmed)
                            }
                        }
                    }
                }
            }
            open()
            visibleActions()
            capture("large-font")
            ui.tap(ui.revealTextAction(clear, ui.waitDescription(activity.getString(R.string.sftp_files_preview))))
            assertFalse(ui.waitTextAction(confirm, enabled = false).isEnabled)
            ui.tap(ui.waitTextAction(confirm, enabled = false))
            assertEquals(0, calls.get())
            ui.tap(ui.waitTextAction(all))
            assertTrue(ui.revealDescription(firstLabel,
                ui.waitDescription(activity.getString(R.string.sftp_files_preview))).isChecked)
            ui.tap(ui.waitDescription(firstLabel))
            assertFalse(ui.waitDescription(firstLabel, checked = false).isChecked)
            ui.waitText(activity.getString(countLabel, 79, 80))
            ui.tap(ui.waitTextAction(close))
            assertEquals(0, calls.get())
            open()
            visibleActions()
            assertTrue(instrumentation.uiAutomation.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK))
            ui.waitTextAction(entry)
            assertEquals("Back must not restore", 0, calls.get())
            open()
            instrumentation.runOnMainSync { enabled.value = false }
            instrumentation.waitForIdleSync()
            val disabled = ui.waitTextAction(confirm, enabled = false)
            assertFalse(disabled.isEnabled)
            ui.tap(disabled)
            assertEquals(0, calls.get())
            ui.tap(ui.waitTextAction(close))
            instrumentation.runOnMainSync { enabled.value = true }
            open()
            instrumentation.runOnMainSync { writable.value = false }
            instrumentation.waitForIdleSync()
            val action = ui.waitTextAction(confirm, enabled = upload)
            assertEquals("Only device restoration requires write permission", upload, action.isEnabled)
            if (!upload) {
                ui.tap(action)
                assertEquals(0, calls.get())
                instrumentation.runOnMainSync { writable.value = true }
                instrumentation.waitForIdleSync()
            }
            if ((updating || deleting) && !upload) {
                instrumentation.runOnMainSync { supported.value = false }
                instrumentation.waitForIdleSync()
                assertFalse(ui.waitTextAction(confirm, enabled = false).isEnabled)
                ui.tap(ui.waitTextAction(confirm, enabled = false))
                assertEquals(0, calls.get())
                instrumentation.runOnMainSync { supported.value = true }
            }
            visibleActions()
            ui.tap(ui.revealTextAction(clear, ui.waitDescription(activity.getString(R.string.sftp_files_preview))))
            ui.tap(ui.revealDescription(firstLabel,
                ui.waitDescription(activity.getString(R.string.sftp_files_preview))))
            ui.waitText(activity.getString(countLabel, 1, 80))
            capture("selected")
            val preview = ui.waitDescription(activity.getString(R.string.sftp_files_preview))
            val beforeScroll = Rect().also(ui.waitTextAction(confirm)::getBoundsInScreen)
            repeat(3) { ui.swipeUp(preview) }
            visibleActions()
            val afterScroll = Rect().also(ui.waitTextAction(confirm)::getBoundsInScreen)
            assertEquals("Scrolling must not move the confirmation actions", beforeScroll, afterScroll)
            ui.waitText(activity.getString(countLabel, 1, 80))
            capture("scrolled")
            ui.tap(ui.waitTextAction(confirm, enabled = true))
            ui.waitTextAction(entry)
            assertEquals("Only explicit confirmation may restore", 1, calls.get())
            assertEquals("Only checked paths may be handed to the transfer service", setOf(firstPath), confirmedPaths.get())
        } catch (failure: Throwable) {
            try { capture("failure") }
            catch (captureFailure: Throwable) { failure.addSuppressed(captureFailure) }
            throw failure
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

    @Test fun uploadDialogKeepsLongListAndLargeFontActionsReachable() = verifyDialog(true)
    @Test fun downloadDialogRechecksWritePermissionAndRequiresConfirmation() = verifyDialog(false)
    @Test fun deviceUpdateRequiresPermissionSupportedProviderAndConfirmation() = verifyDialog(false, true)
    @Test fun remoteUpdateRequiresExplicitConfirmationAndRetainsLongPreview() = verifyDialog(true, true)
    @Test fun conflictUploadOnlyConfirmsCheckedBranches() = verifyDialog(true, conflicts = true)
    @Test fun conflictDownloadRequiresWritePermissionAndExplicitSelection() = verifyDialog(false, conflicts = true)
    @Test fun newUploadOnlyConfirmsCheckedBranches() = verifyDialog(true, newItems = true)
    @Test fun newDownloadRequiresWritePermissionAndExplicitSelection() = verifyDialog(false, newItems = true)
    @Test fun protectedRemoteDeletionRequiresExplicitSelection() = verifyDialog(true, deleting = true)
    @Test fun protectedDeviceDeletionRequiresPermissionAndSupportedProvider() = verifyDialog(false, deleting = true)
}
