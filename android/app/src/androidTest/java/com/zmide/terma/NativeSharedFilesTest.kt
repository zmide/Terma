package com.zmide.terma

import android.content.Intent
import android.content.ClipData
import android.net.Uri
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test

class NativeSharedFilesTest {
    @Test fun plainTextAcceptsOnlyBoundedLiteralText() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val literal = "https://example.invalid/path?token=keep-as-text\nliteral <&>"
        val intent = Intent(Intent.ACTION_SEND).setType("text/plain; charset=UTF-8")
            .putExtra(Intent.EXTRA_TEXT, literal)
            .putExtra(Intent.EXTRA_TITLE, "../Terma-share-url")
        val received = NativeSharedFiles.fromIntent(context, intent)
        assertTrue(received.isPlainText)
        assertEquals(1, received.count)
        val (entry, stream) = received.open(0)
        assertEquals("_Terma-share-url.txt", entry.name)
        assertEquals(literal, stream.bufferedReader(Charsets.UTF_8).use { it.readText() })

        val maxText = "x".repeat(1024 * 1024)
        val bounded = NativeSharedFiles.fromIntent(context,
            Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, maxText))
            .open(0)
        bounded.second.use { assertEquals(1024 * 1024L, bounded.first.size) }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSharedFiles.fromIntent(context, Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, maxText + "x"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSharedFiles.fromIntent(context, Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, "é".repeat(512 * 1024 + 1)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSharedFiles.fromIntent(context, Intent(Intent.ACTION_SEND).setType("text/html")
                .putExtra(Intent.EXTRA_TEXT, literal))
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSharedFiles.fromIntent(context, Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, literal))
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSharedFiles.fromIntent(context, Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, literal)
                .apply { clipData = ClipData.newRawUri("unexpected URI", Uri.parse("content://other/item")) })
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeSharedFiles.fromIntent(context, Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, literal)
                .putExtra(Intent.EXTRA_STREAM, Uri.parse("content://other/item")))
        }
    }

    @Test fun receivedIntentBoundary() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val uri = Uri.parse("content://com.zmide.terma.test.share/one")
        fun single(value: Uri) = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, value)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        for (intent in listOf(Intent(Intent.ACTION_MAIN), Intent(Intent.ACTION_SEND),
            single(uri).setFlags(0), single(Uri.parse("file:///data/user/0/com.zmide.terma/files")),
            single(Uri.parse("https://invalid.example/file")), single(Uri.parse("content://test/file?path=..")),
            single(Uri.parse("content://test/file#fragment")), single(Uri.parse("content://user@test/file")),
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf())
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(uri, null))
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
            Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList((0..100).map { uri }))
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))) {
            assertThrows(IllegalArgumentException::class.java) { NativeSharedFiles.fromIntent(context, intent) }
        }
        val duplicate = Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM,
            arrayListOf(uri, uri)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        assertEquals(1, NativeSharedFiles.fromIntent(context, duplicate).count)
        val unreadable = NativeSharedFiles.fromIntent(context, single(Uri.parse("content://terma.nonexistent/document")))
        assertThrows(SecurityException::class.java) { unreadable.requireRead(0) }
    }
}
