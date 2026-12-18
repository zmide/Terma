package com.zmide.terma

import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class NativeFoldersTest {
    @Test fun selectedTreeBoundary() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val fixture = InstrumentationRegistry.getArguments().getString("fixtureName").orEmpty()
        require(fixture.matches(Regex("Terma-folder-check-[a-f0-9]{8}")))
        val folders = NativeFolders(context)
        if (InstrumentationRegistry.getArguments().getString("cleanupOnly") == "true") {
            check(!NativeSftpCopies.state.value.active)
            val fixtureRoot = DocumentsContract.buildTreeDocumentUri(
                "com.android.externalstorage.documents", "primary:Download/$fixture")
            val recovery = NativeSftpRecovery(context)
            recovery.list().filter { it.root == fixtureRoot &&
                (it.connection.id == 7 && it.connection.host == "example.test" ||
                    it.connection.name in listOf("Directory interruption $fixture", "SFTP interruption $fixture") &&
                    it.connection.host == "10.0.2.2") }
                .forEach(recovery::complete)
            listOf("-kill.json", "-kill.json.bak", "-kill.json.new", "-kill.ready",
                "-kill.ready.bak", "-kill.ready.new", "-kill.release").forEach { suffix ->
                val file = java.io.File(context.noBackupFilesDir, fixture + suffix)
                check(!file.exists() || file.delete()) { "Could not remove process interruption fixture" }
            }
            val baseline = java.io.File(context.noBackupFilesDir, "$fixture-kill-baseline")
            check(!baseline.exists() || baseline.deleteRecursively()) { "Could not remove interruption baseline" }
            for (kind in listOf("directory", "update")) for (direction in listOf("device", "remote"))
                for (checkpoint in listOf("backup", "installed")) for (stage in listOf("blocked", "review")) {
                    val image = java.io.File(context.cacheDir, "$fixture-$kind-$direction-$checkpoint-$stage.png")
                    check(!image.exists() || image.delete()) { "Could not remove interruption screenshot" }
                }
            folders.forget(fixtureRoot)
            return@runBlocking
        }
        val root = folders.roots().single { it.name == fixture }
        assertTrue(root.available)
        val id = DocumentsContract.getTreeDocumentId(root.uri)
        val listing = folders.children(root.uri, id)
        assertTrue(listing.entries.any { it.name == "hello.txt" && !it.directory })
        val nested = listing.entries.single { it.name == "nested" && it.directory }
        folders.openFile(root.uri, listing.entries.single { it.name == "hello.txt" }.id).second.use {
            assertEquals(-1, it.read())
        }
        assertThrows(IllegalArgumentException::class.java) { folders.openFile(root.uri, nested.id) }
        assertThrows(SecurityException::class.java) { folders.openFile(root.uri, "primary:Download") }
        assertTrue(folders.children(root.uri, nested.id).entries.any { it.name == "inside.txt" })
        val permission = context.contentResolver.persistedUriPermissions.single { it.uri == root.uri }
        assertTrue(permission.isReadPermission)
        assertFalse("Browsing must not retain write access", permission.isWritePermission)
        assertThrows(SecurityException::class.java) { runBlocking { folders.children(root.uri, "primary:Download") } }
        val other = DocumentsContract.buildTreeDocumentUri(root.uri.authority!!, "primary:Download/$fixture-outside")
        assertThrows(SecurityException::class.java) {
            runBlocking { folders.children(other, DocumentsContract.getTreeDocumentId(other)) }
        }
        for (uri in listOf(Uri.parse("file:///sdcard"), Uri.parse("https://invalid.example/tree/root"),
            Uri.parse("content://com.android.externalstorage.documents/document/primary%3ADownload"))) {
            assertThrows(IllegalArgumentException::class.java) {
                folders.remember(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
        folders.forget(root.uri)
        assertThrows(SecurityException::class.java) { runBlocking { folders.children(root.uri, id) } }
    }
}
