package com.zmide.terma

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.coroutines.coroutineContext

/** Explicit copies from the private workspace to a separately authorized SAF destination. */
internal object WorkspaceFileExports {
    enum class Phase { IDLE, PREPARING, COPYING, COMPLETE, FAILED, STOPPED }
    data class State(val phase: Phase = Phase.IDLE, val name: String = "", val copied: Int = 0,
        val total: Int = 0, val bytes: Long = 0, val incomplete: Boolean = false) {
        val active get() = phase in listOf(Phase.PREPARING, Phase.COPYING)
    }
    private val mutableState = MutableStateFlow(State())
    val state = mutableState.asStateFlow()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private var root: Uri? = null
    private var resources: NativeTransferResources? = null

    @Synchronized
    fun start(context: Context, session: RuntimeSession, folders: NativeFolders, selectedRoot: Uri,
        directory: String, files: List<NativeWorkspaceFiles.Entry>): Boolean {
        if (job?.isCompleted == false) return false
        val plan = NativeWorkspaceExportPlan(files)
        root = selectedRoot
        mutableState.value = State(Phase.PREPARING, total = files.size)
        val destination = NativeFolderDestination(context, folders, selectedRoot, directory)
        val resources = NativeTransferResources().also { this.resources = it }
        job = scope.launch {
            val destinations = mutableMapOf<List<String>, NativeFolderDestination>(emptyList<String>() to destination)
            try {
                folders.requireWrite(selectedRoot)
                val current = session.refresh()
                val workspace = NativeWorkspaceFiles.root(current, resources::track)
                plan.prepare(current, workspace, resources::track)
                coroutineContext.ensureActive()
                folders.requireWrite(selectedRoot)
                mutableState.value = mutableState.value.copy(phase = Phase.COPYING, total = plan.items.size)
                for (item in plan.items) {
                    coroutineContext.ensureActive()
                    val parent = checkNotNull(destinations[item.relative.dropLast(1)])
                    if (item.entry.directory) {
                        mutableState.value = mutableState.value.copy(name = item.entry.name)
                        destinations[item.relative] = parent.child(item.entry.name)
                    } else copy(current, parent, item.entry, resources)
                    mutableState.value = mutableState.value.copy(copied = mutableState.value.copied + 1)
                }
                mutableState.value = mutableState.value.copy(phase = Phase.COMPLETE)
            } catch (error: Exception) {
                mutableState.value = mutableState.value.copy(
                    phase = if (error is CancellationException || !coroutineContext.isActive) Phase.STOPPED else Phase.FAILED,
                    incomplete = destinations.values.any { it.hasIncomplete })
                if (error is CancellationException) throw error
            } finally { resources.close() }
        }.also { task ->
            task.invokeOnCompletion { error ->
                if (error is CancellationException && mutableState.value.active)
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

    private suspend fun copy(session: RuntimeSession, destination: NativeFolderDestination,
        entry: NativeWorkspaceFiles.Entry, resources: NativeTransferResources) {
        mutableState.value = mutableState.value.copy(name = entry.name)
        val url = Uri.Builder().path("/api/server-files/download")
            .appendQueryParameter("path", entry.path).build().toString()
        NativeFolderFileCopy.copy(session, url, entry.name, entry.size, destination, resources) { length ->
            check(mutableState.value.bytes + length <= WorkspaceFileImports.MAX_TOTAL_BYTES)
            mutableState.value = mutableState.value.copy(bytes = mutableState.value.bytes + length)
        }
    }
}
