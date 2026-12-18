package com.zmide.terma

import android.net.Uri
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject
import kotlin.coroutines.coroutineContext

/** SAF reads go through NativeFolders; writes reuse the authenticated, atomic workspace API. */
object WorkspaceFileImports {
    internal interface Source {
        val count: Int
        val root: Uri? get() = null
        suspend fun prepare() {}
        fun directory(index: Int): List<String>? = null
        fun parent(index: Int): List<String> = emptyList()
        fun open(index: Int, signal: android.os.CancellationSignal = android.os.CancellationSignal()):
            Pair<NativeFolders.Entry, java.io.InputStream>
        fun requireRead(index: Int)
    }
    enum class Phase { IDLE, PREPARING, COPYING, COMPLETE, FAILED, STOPPED }
    data class State(val phase: Phase = Phase.IDLE, val name: String = "", val copied: Int = 0,
        val total: Int = 0, val bytes: Long = 0, val workspace: String = "") {
        val active get() = phase == Phase.PREPARING || phase == Phase.COPYING
    }
    private val mutableState = MutableStateFlow(State())
    val state = mutableState.asStateFlow()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private var root: Uri? = null
    private var resources: NativeTransferResources? = null

    fun start(session: RuntimeSession, folders: NativeFolders, selectedRoot: Uri, ids: List<String>): Boolean {
        require(ids.isNotEmpty() && ids.size <= MAX_FILES && ids.distinct().size == ids.size)
        return start(session, NativeFolderCopySource(folders, selectedRoot, ids))
    }

    @Synchronized
    internal fun start(session: RuntimeSession, source: Source): Boolean {
        if (job?.isCompleted == false) return false
        require(source.count in 1..MAX_FILES)
        mutableState.value = State(phase = Phase.PREPARING, total = source.count)
        root = source.root
        val resources = NativeTransferResources().also { this.resources = it }
        job = scope.launch {
            try {
                source.prepare()
                require(source.count in 1..MAX_COPY_ENTRIES)
                coroutineContext.ensureActive()
                val current = session.refresh()
                val workspace = NativeWorkspaceFiles.root(current, resources::track)
                mutableState.value = mutableState.value.copy(phase = Phase.COPYING, total = source.count, workspace = workspace)
                for (index in 0 until source.count) {
                    coroutineContext.ensureActive()
                    source.requireRead(index)
                    val directory = source.directory(index)
                    if (directory != null) createDirectory(current, workspace, directory, resources)
                    else copy(current, source, index, relative(workspace, source.parent(index)), resources)
                    mutableState.value = mutableState.value.copy(copied = mutableState.value.copied + 1)
                }
                mutableState.value = mutableState.value.copy(phase = Phase.COMPLETE)
            } catch (error: Exception) {
                mutableState.value = mutableState.value.copy(
                    phase = if (error is CancellationException || !coroutineContext.isActive) Phase.STOPPED else Phase.FAILED)
                if (error is CancellationException) throw error
            } finally { resources.close() }
        }.also { task ->
            task.invokeOnCompletion { error ->
                // Also covers cancellation before the coroutine's first instruction.
                if (error is CancellationException && mutableState.value.phase in listOf(Phase.PREPARING, Phase.COPYING))
                    mutableState.value = mutableState.value.copy(phase = Phase.STOPPED)
            }
        }
        return true
    }

    @Synchronized
    fun cancel(selectedRoot: Uri? = null) {
        if (selectedRoot != null && root != selectedRoot) return
        job?.cancel()
        resources?.cancel()
    }

    internal suspend fun cancelAndWait() {
        cancel()
        job?.join()
    }

    private suspend fun copy(session: RuntimeSession, source: Source, index: Int, workspace: String,
        resources: NativeTransferResources) {
        source.requireRead(index)
        NativeDocumentQuery.useInput(resources, { signal -> source.open(index, signal) }) { entry, input ->
            val name = entry.name
            requireName(name)
            require(entry.size == null || entry.size <= MAX_FILE_BYTES)
            mutableState.value = mutableState.value.copy(name = name)
            val url = Uri.Builder().path("/api/server-files/upload-content")
                .appendQueryParameter("path", workspace).appendQueryParameter("name", name).build().toString()
            val request = session.request(url)
            resources.track(request)
            try {
                request.requestMethod = "POST"
                request.doOutput = true
                request.setRequestProperty("Content-Type", "application/octet-stream")
                // Only finish the chunked body after validating EOF. On a read
                // failure, disconnect before use{} can close and send normal EOF.
                request.setChunkedStreamingMode(BUFFER_SIZE)
                var count = 0L
                request.outputStream.use { output ->
                    try {
                        val buffer = ByteArray(BUFFER_SIZE)
                        while (true) {
                            coroutineContext.ensureActive()
                            source.requireRead(index)
                            val length = input.read(buffer)
                            if (length < 0) break
                            count += length
                            require(count <= MAX_FILE_BYTES && mutableState.value.bytes + length <= MAX_TOTAL_BYTES)
                            output.write(buffer, 0, length)
                            mutableState.value = mutableState.value.copy(bytes = mutableState.value.bytes + length)
                        }
                        check(entry.size == null || count == entry.size)
                        coroutineContext.ensureActive()
                        source.requireRead(index)
                    } catch (error: Throwable) {
                        request.disconnect()
                        throw error
                    }
                }
                check(request.responseCode == 200 && NativeWorkspaceFiles.json(request).optBoolean("ok"))
            } finally { resources.disconnect(request) }
        }
    }

    private fun relative(workspace: String, segments: List<String>): String {
        require(segments.size <= NativeFolderCopySource.MAX_DEPTH)
        segments.forEach(::requireName)
        return if (segments.isEmpty()) workspace else workspace + "/" + segments.joinToString("/")
    }

    private fun createDirectory(session: RuntimeSession, workspace: String, segments: List<String>,
        resources: NativeTransferResources) {
        require(segments.isNotEmpty())
        val name = segments.last()
        val parent = relative(workspace, segments.dropLast(1))
        requireName(name)
        mutableState.value = mutableState.value.copy(name = segments.joinToString("/"))
        val request = session.request("/api/server-files/create")
        resources.track(request)
        try {
            request.requestMethod = "POST"
            request.doOutput = true
            request.setRequestProperty("Content-Type", "application/json")
            request.outputStream.use { it.write(JSONObject()
                .put("directory", parent).put("name", name).put("type", "dir").toString().toByteArray(Charsets.UTF_8)) }
            check(request.responseCode == 200 && NativeWorkspaceFiles.json(request).optBoolean("ok"))
        } finally { resources.disconnect(request) }
    }

    internal fun requireName(name: String) {
        require(name.length in 1..255 && name !in listOf(".", "..") &&
            !name.any { it == '/' || it == '\\' || it.code < 32 })
    }

    const val MAX_FILES = 100
    internal const val MAX_COPY_ENTRIES = 1000
    private const val BUFFER_SIZE = 65536
    internal const val MAX_FILE_BYTES = 1024L * 1024 * 1024
    internal const val MAX_TOTAL_BYTES = 5 * MAX_FILE_BYTES
}
