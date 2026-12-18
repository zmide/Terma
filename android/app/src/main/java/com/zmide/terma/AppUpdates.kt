package com.zmide.terma

import android.content.Intent
import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.net.Uri
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.security.MessageDigest

/** Only the current authenticated runtime's verified APK can reach the system installer. */
internal class AppUpdates(private val activity: ComponentActivity) {
    private var busy = false
    private var pending: File? = null

    fun install(session: RuntimeSession) {
        if (busy || activity.isFinishing || activity.isDestroyed) return
        busy = true
        Toast.makeText(activity, R.string.update_preparing_install, Toast.LENGTH_SHORT).show()
        activity.lifecycleScope.launch {
            try {
                val file = withContext(Dispatchers.IO) {
                    val directory = File(activity.cacheDir, "updates")
                    check(directory.mkdirs() || directory.isDirectory)
                    check(directory.canonicalFile == File(activity.cacheDir.canonicalFile, "updates"))
                    val apk = File(directory, "Terma.apk")
                    // No path, URL or package identifier is accepted from Web input.
                    val connection = session.request("/api/updates/android-package")
                    try {
                        check(connection.responseCode == 200)
                        var bytes = 0L
                        connection.inputStream.use { input -> apk.outputStream().use { output ->
                            val buffer = ByteArray(65536)
                            while (true) {
                                val count = input.read(buffer)
                                if (count < 0) break
                                bytes += count
                                check(bytes <= 512L * 1024 * 1024)
                                output.write(buffer, 0, count)
                            }
                        } }
                        verifyUpdatePackage(activity, apk)
                        apk
                    } catch (error: Exception) {
                        if (apk.exists() && !apk.delete()) android.util.Log.w("TermaUpdates", "Could not remove rejected package")
                        throw error
                    } finally { connection.disconnect() }
                }
                pending = file
                if (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) openInstaller()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                Toast.makeText(activity, R.string.update_install_rejected, Toast.LENGTH_LONG).show()
            } finally { busy = false }
        }
    }

    fun resume() {
        if (pending != null && activity.packageManager.canRequestPackageInstalls()) {
            try { openInstaller() }
            catch (_: Exception) {
                pending = null
                Toast.makeText(activity, R.string.update_install_rejected, Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun openInstaller() {
        val file = pending ?: return
        if (!activity.packageManager.canRequestPackageInstalls()) {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}")))
            return
        }
        verifyUpdatePackage(activity, file)
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
        activity.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
        pending = null
    }
}

/** PackageManager inspection is repeated immediately before granting the installer access. */
internal fun verifyUpdatePackage(context: Context, file: File) {
    val manager = context.packageManager
    val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    val candidate = checkNotNull(manager.getPackageArchiveInfo(file.absolutePath, flags))
    val installed = manager.getPackageInfo(context.packageName, flags)
    check(candidate.packageName == context.packageName)
    @Suppress("DEPRECATION")
    check((if (Build.VERSION.SDK_INT >= 28) candidate.longVersionCode else candidate.versionCode.toLong()) >
        (if (Build.VERSION.SDK_INT >= 28) installed.longVersionCode else installed.versionCode.toLong()))
    check(signers(candidate) == signers(installed) && signers(installed).isNotEmpty())
}

@Suppress("DEPRECATION")
private fun signers(info: PackageInfo): Set<String> {
    val signatures = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
    return signatures.orEmpty().map { signature ->
        MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).joinToString("") { "%02x".format(it) }
    }.toSet()
}
