package com.zmide.terma

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Process
import android.provider.OpenableColumns
import java.io.ByteArrayInputStream
import java.nio.charset.StandardCharsets

/** Ephemeral read grants from an explicit system share. Never persists a grant or accepts a path/URL. */
internal class NativeSharedFiles private constructor(context: Context, private val uris: List<Uri>,
    private val sharedText: SharedText? = null) :
    WorkspaceFileImports.Source {
    private val context = context.applicationContext
    val isPlainText get() = sharedText != null
    override val count get() = sharedText?.let { 1 } ?: uris.size

    suspend fun entries(): List<NativeFolders.Entry> = NativeDocumentQuery.read { signal ->
        (0 until count).map { index ->
            signal.throwIfCanceled()
            requireRead(index)
            metadata(index, signal)
        }
    }

    override fun requireRead(index: Int) {
        require(index in 0 until count)
        if (sharedText != null) return
        if (context.checkUriPermission(uris[index], Process.myPid(), Process.myUid(),
                Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) {
            throw SecurityException("Shared document permission unavailable")
        }
    }

    override fun open(index: Int, signal: CancellationSignal): Pair<NativeFolders.Entry, java.io.InputStream> {
        signal.throwIfCanceled()
        requireRead(index)
        val entry = metadata(index, signal)
        sharedText?.let { return entry to ByteArrayInputStream(it.bytes) }
        return entry to NativeDocumentQuery.openInput(context.contentResolver, uris[index], signal)
    }

    private fun metadata(index: Int, signal: CancellationSignal): NativeFolders.Entry {
        signal.throwIfCanceled()
        require(index in 0 until count)
        sharedText?.let { return NativeFolders.Entry(index.toString(), it.name, false, it.bytes.size.toLong()) }
        context.contentResolver.query(uris[index],
            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null, signal)?.use { cursor ->
            signal.throwIfCanceled()
            if (cursor.moveToFirst()) {
                val name = cursor.getString(0).orEmpty()
                require(name.length in 1..255 && name !in listOf(".", "..") &&
                    !name.any { it == '/' || it == '\\' || it.code < 32 })
                val size = if (cursor.isNull(1)) null else cursor.getLong(1).also { require(it >= 0) }
                return NativeFolders.Entry(index.toString(), name, false, size)
            }
        }
        throw java.io.FileNotFoundException()
    }

    private data class SharedText(val name: String, val bytes: ByteArray)

    companion object {
        fun fromIntent(context: Context, intent: Intent): NativeSharedFiles {
            require(intent.action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE))
            if (intent.action == Intent.ACTION_SEND && !intent.hasExtra(Intent.EXTRA_STREAM) &&
                isPlainTextMime(intent.type)) {
                return fromPlainText(context, intent)
            }
            require(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
            val values = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                else @Suppress("DEPRECATION") intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
            } else {
                listOfNotNull(if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                    else @Suppress("DEPRECATION") intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
            }
            require(values != null && values.size in 1..WorkspaceFileImports.MAX_FILES)
            val received = values.filterNotNull()
            require(received.size == values.size)
            val uris = received.distinct()
            require(uris.all { it.scheme == "content" && !it.authority.isNullOrBlank() &&
                it.userInfo == null && it.query == null && it.fragment == null && it.toString().length <= 8192 })
            return NativeSharedFiles(context, uris)
        }

        private fun fromPlainText(context: Context, intent: Intent): NativeSharedFiles {
            require(intent.clipData.let { clip -> clip == null || (0 until clip.itemCount).all { clip.getItemAt(it).uri == null } })
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
                ?: throw IllegalArgumentException("Plain text share is empty")
            require(text.length <= MAX_TEXT_BYTES)
            val bytes = text.toByteArray(StandardCharsets.UTF_8)
            require(bytes.size <= MAX_TEXT_BYTES)
            return NativeSharedFiles(context, emptyList(), SharedText(textFilename(intent.getCharSequenceExtra(Intent.EXTRA_TITLE)), bytes))
        }

        private fun textFilename(title: CharSequence?): String {
            val cleaned = title?.toString()?.take(MAX_FILENAME_LENGTH)
                ?.map { if (it == '/' || it == '\\' || it.isISOControl()) '_' else it }
                ?.joinToString("")?.trim()?.trim('.', ' ')
                ?.take(MAX_FILENAME_LENGTH - TEXT_EXTENSION.length)
                .orEmpty()
            val stem = cleaned.ifBlank { "shared-text" }
            return if (stem.endsWith(TEXT_EXTENSION, ignoreCase = true)) stem else stem + TEXT_EXTENSION
        }

        private fun isPlainTextMime(type: String?): Boolean =
            type?.substringBefore(';')?.trim()?.equals("text/plain", ignoreCase = true) == true

        private const val MAX_TEXT_BYTES = 1024 * 1024
        private const val MAX_FILENAME_LENGTH = 255
        private const val TEXT_EXTENSION = ".txt"
    }
}
