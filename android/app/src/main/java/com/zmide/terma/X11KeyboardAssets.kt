package com.zmide.terma

import android.content.Context
import android.content.res.AssetManager
import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.UUID

/** Bounded APK assets; callers own the fresh private directory until their X process exits. */
internal object X11KeyboardAssets {
    fun prepare(context: Context): File = extract(context, context.assets,
        File(context.cacheDir, "x11-${UUID.randomUUID()}"))

    private fun validateRoot(context: Context, root: File) {
        require(root.isAbsolute && Regex("[A-Za-z0-9_-]{1,64}").matches(root.name))
        require(root.parentFile!!.canonicalFile == context.cacheDir.canonicalFile)
        require(root.canonicalFile == File(context.cacheDir.canonicalFile, root.name))
        require(root.absolutePath.toByteArray(Charsets.UTF_8).size + 16 <= 106)
    }

    /** Called only after the session's native Binder has died; never scans other cache entries. */
    fun remove(context: Context, root: File) {
        validateRoot(context, root)
        if (!root.exists()) return
        fun verify(file: File) {
            val stat = Os.lstat(file.absolutePath)
            check(stat.st_uid == Os.getuid() && !OsConstants.S_ISLNK(stat.st_mode))
            if (OsConstants.S_ISDIR(stat.st_mode))
                checkNotNull(file.listFiles()).forEach { verify(it) }
        }
        verify(root)
        check(root.deleteRecursively()) { "X11 private directory cleanup failed" }
    }

    internal fun extract(context: Context, assets: AssetManager, root: File): File {
        validateRoot(context, root)
        check(!root.exists() && root.mkdir())
        try {
            Os.chmod(root.absolutePath, 448)
            val text = assets.open("x11-keyboard/manifest.json").use {
                val bytes = ByteArray(128 * 1024 + 1)
                var count = 0
                while (count < bytes.size) {
                    val read = it.read(bytes, count, bytes.size - count)
                    if (read < 0) break
                    check(read > 0)
                    count += read
                }
                check(count <= 128 * 1024)
                String(bytes, 0, count, Charsets.UTF_8)
            }
            val files = JSONObject(text).getJSONObject("files")
            check(files.length() in 1..1024)
            var total = 0L
            for (name in files.keys()) {
                require(name.length <= 200 && Regex("[A-Za-z0-9_./()+-]+").matches(name))
                require(name.split('/').none { it.isEmpty() || it == "." || it == ".." })
                val record = files.getJSONObject(name)
                val size = record.getInt("bytes")
                require(size in 0..1024 * 1024)
                total += size
                check(total <= 12 * 1024 * 1024)
                val target = File(root, name)
                check(target.canonicalPath.startsWith(root.canonicalPath + File.separator))
                check(target.parentFile!!.isDirectory || target.parentFile!!.mkdirs())
                val data = assets.open("x11-keyboard/$name").use {
                    val bytes = ByteArray(size)
                    var read = 0
                    while (read < size) {
                        val count = it.read(bytes, read, size - read)
                        check(count > 0)
                        read += count
                    }
                    check(it.read() == -1)
                    bytes
                }
                val digest = MessageDigest.getInstance("SHA-256").digest(data)
                    .joinToString("") { "%02x".format(it) }
                check(digest == record.getString("sha256"))
                check(target.createNewFile())
                Os.chmod(target.absolutePath, 384)
                target.writeBytes(data)
            }
            return root
        } catch (error: Exception) {
            if (!root.deleteRecursively()) error.addSuppressed(IllegalStateException("X11 keyboard asset cleanup failed"))
            throw error
        }
    }
}
