package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.ensureActive
import kotlin.coroutines.coroutineContext

/** One authenticated staged file into a newly created SAF document, with no replacement. */
internal object NativeFolderFileCopy {
    suspend fun copy(session: RuntimeSession, path: String, name: String, size: Long,
        destination: NativeFolderDestination, resources: NativeTransferResources,
        verifySource: suspend () -> Unit = {}, expectedHash: String? = null, onBytes: (Int) -> Unit): Uri {
        WorkspaceFileImports.requireName(name)
        require(size in 0..WorkspaceFileImports.MAX_FILE_BYTES)
        require(expectedHash == null || expectedHash.matches(Regex("[a-f0-9]{64}")))
        val digest = expectedHash?.let { java.security.MessageDigest.getInstance("SHA-256") }
        val request = session.request(path)
        resources.track(request)
        var created: Uri? = null
        try {
            check(request.responseCode == 200)
            check(request.contentLengthLong == size) { "Source changed" }
            return resources.use(request.inputStream) { input ->
                verifySource()
                created = destination.create(name)
                resources.use(destination.open(checkNotNull(created))) { output ->
                    var count = 0L
                    val buffer = ByteArray(65536)
                    while (true) {
                        coroutineContext.ensureActive()
                        destination.requireWrite()
                        val length = input.read(buffer)
                        if (length < 0) break
                        check(length > 0) { "Source stream did not advance" }
                        count += length
                        check(count <= size)
                        digest?.update(buffer, 0, length)
                        output.write(buffer, 0, length)
                        onBytes(length)
                    }
                    check(count == size) { "Incomplete source" }
                    if (digest != null) check(with(NativeSftpContent) { digest.digest().toHex() } == expectedHash) {
                        "Source contents changed"
                    }
                }
                coroutineContext.ensureActive()
                verifySource()
                destination.finish(checkNotNull(created))
                val completed = checkNotNull(created)
                created = null
                completed
            }
        } catch (error: Throwable) {
            created?.let { try { destination.discard(it) } catch (cleanup: Exception) { error.addSuppressed(cleanup) } }
            throw error
        } finally { resources.disconnect(request) }
    }
}
