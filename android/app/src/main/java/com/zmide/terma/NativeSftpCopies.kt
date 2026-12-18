package com.zmide.terma

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.coroutines.coroutineContext

/** Executes complete new branches in either direction, without replacing existing items. */
internal object NativeSftpCopies {
    enum class Selection {
        NEW_BRANCHES, CONFLICT_COPIES, VERIFIED_UPDATES, RESTORE_MISSING, PROTECTED_DELETIONS
    }
    enum class Phase { IDLE, CHECKING, DOWNLOADING, COPYING, UPLOADING, COMPLETE, FAILED, STOPPED }
    data class State(val phase: Phase = Phase.IDLE, val root: Uri? = null, val directory: String = "",
        val name: String = "", val copied: Int = 0, val total: Int = 0, val bytes: Long = 0,
        val stagedBytes: Long = 0, val incomplete: Boolean = false, val stagingRetained: Boolean = false,
        val upload: Boolean = false, val conflictDirectory: String = "", val backupPath: String = "",
        val updating: Boolean = false, val deleting: Boolean = false,
        val operationId: String = "", val connectionId: Int? = null, val remoteRoot: String = "") {
        val active get() = phase in listOf(Phase.CHECKING, Phase.DOWNLOADING, Phase.COPYING, Phase.UPLOADING)
    }
    private val mutableState = MutableStateFlow(State())
    val state = mutableState.asStateFlow()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var job: Job? = null
    private var completion: Deferred<State>? = null
    private var resources: NativeTransferResources? = null
    private var comparisonResources: NativeTransferResources? = null

    fun candidates(plan: NativeSftpSync.Plan) = candidates(plan, false)
    fun uploadCandidates(plan: NativeSftpSync.Plan) = candidates(plan, true)
    fun conflictCandidates(plan: NativeSftpSync.Plan, upload: Boolean) = NativeSftpConflictCopies.candidates(plan, upload)

    /** Explicitly confirmed restoration only; baseline conflicts remain excluded from normal/scheduled copies. */
    fun restoreCandidates(plan: NativeSftpSync.Plan, upload: Boolean,
        baseline: NativeSftpBaseline.Record? = null): List<NativeSftpSync.Action> {
        if (plan.mode == if (upload) NativeSftpSync.Mode.DOWNLOAD else NativeSftpSync.Mode.UPLOAD) return emptyList()
        val type = if (upload) NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD
        val eligible = plan.actions.filter { action ->
            action.type == NativeSftpSync.ActionType.CONFLICT && action.reason == NativeSftpSync.Reason.BASELINE_MISSING &&
                (if (upload) action.remote else action.local) == null &&
                (if (upload) action.local else action.remote) != null
        }.map { it.copy(type = type) }
        val available = candidates(plan.copy(actions = eligible), upload)
        val sources = if (upload) plan.localEntries else plan.remoteEntries
        val destinations = if (upload) plan.remoteEntries else plan.localEntries
        val roots = branchRoots(available).filter { root ->
            val branch = available.filter { it.relative == root || it.relative.startsWith("$root/") }
            val rootAction = branch.first { it.relative == root }
            if ((if (upload) rootAction.local else rootAction.remote)?.directory != true) return@filter true
            val entries = baseline?.entries ?: return@filter false
            val expected = entries.filterKeys { it == root || it.startsWith("$root/") }
            val current = sources.filterKeys { it == root || it.startsWith("$root/") }
            val folded = root.lowercase(java.util.Locale.ROOT)
            expected.isNotEmpty() && expected.keys == current.keys && current.keys == branch.map { it.relative }.toSet() &&
                branch.all { action ->
                    val source = if (upload) action.local else action.remote
                    source == current[action.relative] && expected[action.relative]?.directory == source?.directory
                } && destinations.keys.none {
                    val path = it.lowercase(java.util.Locale.ROOT)
                    path == folded || path.startsWith("$folded/")
                }
        }
        return available.filter { action -> roots.any { action.relative == it || action.relative.startsWith("$it/") } }
    }

    private fun select(plan: NativeSftpSync.Plan, upload: Boolean, selection: Selection,
        baseline: NativeSftpBaseline.Record? = null) = when (selection) {
        Selection.CONFLICT_COPIES -> conflictCandidates(plan, upload)
        Selection.VERIFIED_UPDATES -> NativeSftpUpdates.candidates(plan, upload)
        Selection.RESTORE_MISSING -> restoreCandidates(plan, upload, baseline)
        Selection.PROTECTED_DELETIONS -> emptyList()
        Selection.NEW_BRANCHES -> candidates(plan, upload)
    }

    /** Explicit choices only narrow authoritative candidates; selected directories remain complete branches. */
    internal fun selectedActions(plan: NativeSftpSync.Plan, upload: Boolean, selection: Selection,
        requestedPaths: Set<String>?, baseline: NativeSftpBaseline.Record? = null): List<NativeSftpSync.Action> {
        val eligible = select(plan, upload, selection, baseline)
        if (selection == Selection.PROTECTED_DELETIONS) {
            error("Protected deletions require a baseline comparison")
        }
        if (requestedPaths == null) return eligible
        require(requestedPaths.size in 1..NativeSftpSync.MAX_ENTRIES)
        if (selection in listOf(Selection.CONFLICT_COPIES, Selection.NEW_BRANCHES, Selection.RESTORE_MISSING)) {
            require(branchRoots(eligible).containsAll(requestedPaths))
            return eligible.filter { action ->
                requestedPaths.any { action.relative == it || action.relative.startsWith("$it/") }
            }
        }
        require(eligible.map { it.relative }.toSet().containsAll(requestedPaths))
        return eligible.filter { it.relative in requestedPaths }
    }

    private fun candidates(plan: NativeSftpSync.Plan, upload: Boolean): List<NativeSftpSync.Action> =
        plan.actions.groupBy { action ->
            val parts = action.relative.split('/')
            // Shared directories are navigation, not a reason to skip a new descendant.
            parts.indices.map { parts.take(it + 1).joinToString("/") }.first { path ->
                path == action.relative || plan.localEntries[path]?.directory != true ||
                    plan.remoteEntries[path]?.directory != true
            }
        }.flatMap { (name, branch) ->
            val root = branch.singleOrNull { it.relative == name } ?: return@flatMap emptyList()
            val byPath = branch.associateBy { it.relative }
            fun source(action: NativeSftpSync.Action) = if (upload) action.local else action.remote
            val type = if (upload) NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD
            if (branch.any { it.type != type || (if (upload) it.remote else it.local) != null ||
                    source(it) == null || (source(it)?.directory == false &&
                    (source(it)?.size == null || source(it)?.modifiedAtSeconds == null)) } ||
                (!checkNotNull(source(root)).directory && branch.size != 1) ||
                branch.any { action -> action.relative.split('/').dropLast(1).indices.any { index ->
                    val parent = action.relative.split('/').take(index + 1).joinToString("/")
                    byPath[parent]?.let(::source)?.directory != true &&
                        (plan.localEntries[parent]?.directory != true || plan.remoteEntries[parent]?.directory != true)
                } }) emptyList() else branch
        }.sortedWith(compareBy<NativeSftpSync.Action> { it.relative.count { char -> char == '/' } }.thenBy { it.relative })

    internal fun branchRoots(selected: List<NativeSftpSync.Action>): Set<String> {
        val paths = selected.map { it.relative }.toSet()
        return paths.filter { path -> path.split('/').dropLast(1).indices.none { index ->
            path.split('/').take(index + 1).joinToString("/") in paths
        } }.toSet()
    }

    private fun sharedParents(selected: List<NativeSftpSync.Action>): Set<String> {
        val paths = selected.map { it.relative }.toSet()
        return selected.flatMap { action -> action.relative.split('/').dropLast(1).indices.map { index ->
            action.relative.split('/').take(index + 1).joinToString("/")
        } }.filter { it !in paths }.toSet()
    }

    private suspend fun parentDestination(parts: List<String>, plan: NativeSftpSync.Plan,
        destinations: Map<List<String>, NativeFolderDestination>): NativeFolderDestination {
        var parent = destinations.getValue(emptyList())
        for (index in parts.indices) {
            val path = parts.take(index + 1)
            parent = destinations[path] ?: parent.existingChild(parts[index],
                checkNotNull(plan.localEntries[path.joinToString("/")]?.id))
        }
        return parent
    }

    private fun validate(plan: NativeSftpSync.Plan, selected: List<NativeSftpSync.Action>, upload: Boolean) {
        require(selected.size in 1..NativeSftpSync.MAX_ENTRIES)
        require(selected.map { it.relative.lowercase(java.util.Locale.ROOT) }.distinct().size == selected.size)
        NativeSftpSync.requireSafeRemotePath(plan.remoteRoot)
        var totalBytes = 0L
        for (action in selected) {
            val parts = action.relative.split('/')
            require(parts.size <= NativeSftpSync.MAX_DEPTH)
            parts.forEach(WorkspaceFileImports::requireName)
            val node = checkNotNull(if (upload) action.local else action.remote)
            val remote = parts.fold(plan.remoteRoot, NativeSftpSync::joinRemote)
            if (!upload) require(node.remotePath == remote)
            else require(!node.id.isNullOrEmpty() && node.remotePath == null)
            NativeSftpSync.requireSafeRemotePath(remote)
            if (!node.directory) {
                val size = checkNotNull(node.size)
                require(size in 0..NativeSftpSync.MAX_FILE_BYTES)
                totalBytes += size
                require(totalBytes <= WorkspaceFileImports.MAX_TOTAL_BYTES)
            }
        }
    }

    @Synchronized
    fun start(context: Context, session: RuntimeSession, folders: NativeFolders, root: Uri, directory: String,
        plan: NativeSftpSync.Plan, upload: Boolean = false, selection: Selection = Selection.NEW_BRANCHES,
        expectedIdentity: String? = null, requestedPaths: Set<String>? = null,
        beforeWrite: (suspend () -> Unit)? = null,
        baselineSnapshot: NativeSftpBaseline.Snapshot? = null,
        baselineStore: NativeSftpBaseline? = null,
        localTrail: List<String>? = null, restorationHashes: Map<String, String>? = null): Boolean {
        if (job?.isCompleted == false) return false
        val selected = if (selection == Selection.PROTECTED_DELETIONS) {
            val snapshot = checkNotNull(baselineSnapshot) { "Protected deletions require a baseline comparison" }
            checkNotNull(baselineStore) { "Protected deletions require the baseline store" }
            check(snapshot.comparison.plan == plan) { "Baseline comparison is out of date" }
            NativeSftpDeletions.selected(plan, snapshot.comparison, upload, requestedPaths)
        } else {
            if (selection == Selection.RESTORE_MISSING && baselineSnapshot != null) {
                checkNotNull(baselineStore) { "Restoration requires the baseline store" }
                check(baselineSnapshot.comparison.plan == plan) { "Baseline comparison is out of date" }
            }
            selectedActions(plan, upload, selection, requestedPaths, baselineSnapshot?.comparison?.loaded?.record)
        }
        val expectedHashes = restorationHashes?.toMap()?.also { hashes ->
            require(selection == Selection.RESTORE_MISSING)
            val record = checkNotNull(baselineSnapshot?.comparison?.loaded?.record)
            val files = selected.filter { !checkNotNull(if (upload) it.local else it.remote).directory }
            require(hashes.keys == files.map { it.relative }.toSet())
            require(files.all { hashes[it.relative] == record.entries[it.relative]?.sha256 &&
                hashes.getValue(it.relative).matches(Regex("[a-f0-9]{64}")) })
        }
        if (selection == Selection.PROTECTED_DELETIONS) {
            NativeSftpDeletions.validate(plan, selected, upload, checkNotNull(baselineSnapshot).comparison)
            if (!upload) require(NativeFolderReplacement.supported(root))
        } else validate(plan, selected, upload)
        if (selection == Selection.VERIFIED_UPDATES && !upload) require(NativeFolderReplacement.supported(root))
        val conflictDirectory = if (selection == Selection.CONFLICT_COPIES) {
            require(selected.size < NativeSftpSync.MAX_ENTRIES)
            require(selected.all { it.relative.split('/').size < NativeSftpSync.MAX_DEPTH })
            "Terma-conflicts-${java.util.UUID.randomUUID()}"
        } else ""
        if (upload && conflictDirectory.isNotEmpty()) selected.forEach { action ->
            NativeSftpSync.requireSafeRemotePath((listOf(conflictDirectory) + action.relative.split('/'))
                .fold(plan.remoteRoot, NativeSftpSync::joinRemote))
        }
        val resources = NativeTransferResources().also { this.resources = it }
        val comparison = NativeTransferResources().also { comparisonResources = it }
        val destination = NativeFolderDestination(context, folders, root, directory)
        val result = CompletableDeferred<State>().also { completion = it }
        mutableState.value = State(Phase.CHECKING, root, directory, total = selected.size, upload = upload,
            conflictDirectory = conflictDirectory, updating = selection == Selection.VERIFIED_UPDATES,
            deleting = selection == Selection.PROTECTED_DELETIONS, operationId = java.util.UUID.randomUUID().toString(),
            connectionId = plan.connection.id, remoteRoot = plan.remoteRoot)
        val running = scope.launch(start = CoroutineStart.LAZY) {
            val destinations = mutableMapOf<List<String>, NativeFolderDestination>(emptyList<String>() to destination)
            val recovery = NativeSftpRecovery(context)
            var record: NativeSftpRecovery.Record? = null
            try {
                if (upload) folders.requireRead(root) else folders.requireWrite(root)
                val current = session.refresh()
                val identity = expectedIdentity ?: plan.identity ?: NativeSftpSchedules.identity(plan.connection,
                    NativeSftpSync.connections(current, comparison))
                suspend fun checkIdentity() {
                    recovery.requireClear(root, plan.connection, plan.remoteRoot,
                        ownId = mutableState.value.operationId, localTrail = localTrail)
                    val connections = NativeSftpSync.connections(current, resources)
                    check(NativeSftpSchedules.identity(plan.connection, connections) == identity) { "Connection changed" }
                    if (selection == Selection.PROTECTED_DELETIONS ||
                        (selection == Selection.RESTORE_MISSING && baselineSnapshot != null)) {
                        checkNotNull(baselineStore).requireScope(checkNotNull(baselineSnapshot),
                            root, directory, plan, NativeSftpBaseline.identity(plan.connection, connections))
                    }
                    beforeWrite?.invoke()
                }
                fun recordWrite() {
                    val pending = NativeSftpRecovery.Record(mutableState.value.operationId, root, directory,
                        plan.connection, identity, plan.remoteRoot, upload, selection,
                        selected.map { it.relative }, System.currentTimeMillis(), localTrail)
                    recovery.begin(pending)
                    record = pending
                }
                checkIdentity()
                val comparisonMode = if (selection == Selection.PROTECTED_DELETIONS) plan.mode
                    else if (upload) NativeSftpSync.Mode.UPLOAD else NativeSftpSync.Mode.DOWNLOAD
                val fresh = NativeSftpSync.compare(current, folders, root, directory, plan.connection,
                    plan.remoteRoot, comparisonMode, comparison,
                    verifyContents = plan.content != null)
                checkIdentity()
                val roots = branchRoots(selected)
                for (parent in sharedParents(selected)) {
                    check(plan.localEntries[parent]?.directory == true && plan.remoteEntries[parent]?.directory == true &&
                        fresh.localEntries[parent] == plan.localEntries[parent] &&
                        fresh.remoteEntries[parent] == plan.remoteEntries[parent]) { "Parent directory changed" }
                }
                if (selection == Selection.PROTECTED_DELETIONS) {
                    val snapshot = checkNotNull(baselineSnapshot)
                    val freshSelected = NativeSftpDeletions.selected(fresh, snapshot.comparison, upload, requestedPaths)
                    check(freshSelected.associate { it.relative to (it.local to it.remote) } ==
                        selected.associate { it.relative to (it.local to it.remote) }) {
                        "Comparison is out of date"
                    }
                    recordWrite()
                    NativeSftpDeletions.run(context, current, folders, root, directory, fresh, freshSelected, upload,
                        snapshot.comparison, resources, mutableState, ::checkIdentity)
                    return@launch
                }
                // Fresh comparisons have no baseline annotation. Reuse exclusive new-file validation
                // after the original, explicitly confirmed selection has been limited to missing branches.
                val freshSelection = if (selection == Selection.RESTORE_MISSING) Selection.NEW_BRANCHES else selection
                val available = select(fresh, upload, freshSelection).filter { action ->
                    roots.any { action.relative == it || action.relative.startsWith("$it/") }
                }
                check(available.associate { it.relative to if (upload) it.local else it.remote } ==
                    selected.associate { it.relative to if (upload) it.local else it.remote }) {
                    "Comparison is out of date"
                }
                if (selection == Selection.VERIFIED_UPDATES) {
                    check(selected.all { action -> fresh.localEntries[action.relative] == action.local &&
                        fresh.remoteEntries[action.relative] == action.remote &&
                        fresh.content?.hashes?.get(action.relative) == plan.content?.hashes?.get(action.relative) }) {
                        "File contents changed since preview"
                    }
                    recordWrite()
                    if (upload) NativeSftpRemoteReplacement.run(current, folders, root, directory, plan, selected,
                        resources, mutableState, ::checkIdentity)
                    else NativeSftpUpdates.run(context, current, folders, root, directory, plan, selected, resources,
                        mutableState, ::checkIdentity)
                    return@launch
                }
                coroutineContext.ensureActive()
                recordWrite()
                if (upload) {
                    val uploader = NativeSftpFolderUpload(current, folders, root, directory, plan, resources, mutableState,
                        beforeWrite = ::checkIdentity)
                    val target = if (conflictDirectory.isNotEmpty()) {
                        val path = NativeSftpSync.joinRemote(plan.remoteRoot, conflictDirectory)
                        NativeSftpSync.requireSafeRemotePath(path)
                        NativeSftpSync.requireRemoteAbsent(current, plan.connection.id, path, resources)
                        coroutineContext.ensureActive()
                        folders.requireRead(root)
                        mutableState.value = mutableState.value.copy(incomplete = true)
                        uploader.createDirectory(path)
                        path
                    } else plan.remoteRoot
                    uploader.run(selected, target, expectedHashes)
                    return@launch
                }
                if (conflictDirectory.isNotEmpty()) {
                    mutableState.value = mutableState.value.copy(incomplete = true)
                    destinations[emptyList()] = destination.child(conflictDirectory)
                }
                for (action in selected) {
                    coroutineContext.ensureActive()
                    checkIdentity()
                    folders.requireWrite(root)
                    val parts = action.relative.split('/')
                    val parent = parentDestination(parts.dropLast(1), plan, destinations)
                    if (checkNotNull(action.remote).directory) {
                        NativeSftpSync.requireRemoteUnchanged(current, plan.connection.id, action.remote, resources)
                        mutableState.value = mutableState.value.copy(phase = Phase.COPYING, name = action.relative, stagedBytes = 0)
                        destinations[parts] = parent.child(parts.last())
                    } else copy(current, parent, plan.connection.id, action, resources, ::checkIdentity,
                        expectedHashes?.getValue(action.relative))
                    mutableState.value = mutableState.value.copy(copied = mutableState.value.copied + 1)
                }
                for (action in selected.filter { it.relative in roots && it.remote?.directory == true }) {
                    val expected = selected.filter { it.relative.startsWith(action.relative + "/") }
                        .associate { it.relative.removePrefix(action.relative + "/") to checkNotNull(it.remote) }
                    NativeSftpSync.requireRemoteContentsUnchanged(current, plan.connection.id,
                        checkNotNull(action.remote), expected, resources)
                }
                coroutineContext.ensureActive()
                checkIdentity()
                folders.requireWrite(root)
                mutableState.value = mutableState.value.copy(phase = Phase.COMPLETE, incomplete = false)
            } catch (error: Exception) {
                mutableState.value = mutableState.value.copy(
                    phase = if (error is CancellationException || !coroutineContext.isActive) Phase.STOPPED else Phase.FAILED,
                    incomplete = mutableState.value.incomplete || destinations.values.any { it.hasIncomplete })
                if (error is CancellationException) throw error
            } finally {
                comparison.close(); resources.close()
                record?.let { pending ->
                    if (mutableState.value.phase == Phase.COMPLETE && !mutableState.value.incomplete &&
                        !mutableState.value.stagingRetained) {
                        try { recovery.complete(pending) }
                        catch (error: Exception) {
                            mutableState.value = mutableState.value.copy(phase = Phase.FAILED, incomplete = true)
                        }
                    }
                }
                result.complete(mutableState.value)
            }
        }
        job = running
        running.invokeOnCompletion {
            if (!result.isCompleted) {
                if (job === running && mutableState.value.active)
                    mutableState.value = mutableState.value.copy(phase = Phase.STOPPED)
                result.complete(if (job === running) mutableState.value else State(phase = Phase.STOPPED, root = root))
            }
        }
        running.start()
        return true
    }

    internal class Handle(private val result: Deferred<State>, private val cancelOwned: () -> Unit) {
        suspend fun await(): State = result.await()
        fun cancel() = cancelOwned()
    }

    /** Capture completion and cancellation ownership before a later manual task can replace global state. */
    @Synchronized
    internal fun startScheduled(context: Context, session: RuntimeSession, folders: NativeFolders, root: Uri,
        directory: String, plan: NativeSftpSync.Plan, upload: Boolean, identity: String,
        selection: Selection = Selection.NEW_BRANCHES, requestedPaths: Set<String>? = null,
        baselineSnapshot: NativeSftpBaseline.Snapshot? = null, baselineStore: NativeSftpBaseline? = null,
        beforeWrite: suspend () -> Unit, localTrail: List<String>? = null): Handle? {
        val hashes = if (selection == Selection.RESTORE_MISSING) {
            val record = checkNotNull(baselineSnapshot?.comparison?.loaded?.record)
            selectedActions(plan, upload, selection, requestedPaths, record)
                .filter { !checkNotNull(if (upload) it.local else it.remote).directory }
                .associate { it.relative to checkNotNull(record.entries[it.relative]?.sha256) }
        } else null
        if (!start(context, session, folders, root, directory, plan, upload,
                selection = selection, expectedIdentity = identity, requestedPaths = requestedPaths,
                baselineSnapshot = baselineSnapshot, baselineStore = baselineStore, beforeWrite = beforeWrite,
                localTrail = localTrail, restorationHashes = hashes)) return null
        val owned = checkNotNull(job)
        return Handle(checkNotNull(completion)) { synchronized(this) { if (job === owned) cancel() } }
    }

    private suspend fun copy(session: RuntimeSession, destination: NativeFolderDestination, connectionId: Int,
        action: NativeSftpSync.Action, resources: NativeTransferResources, beforeWrite: suspend () -> Unit,
        expectedHash: String? = null) {
        val node = checkNotNull(action.remote)
        val download = NativeSftpDownloadJob(session, connectionId, node, resources)
        mutableState.value = mutableState.value.copy(phase = Phase.DOWNLOADING, name = action.relative, stagedBytes = 0)
        try {
            download.stage { count ->
                destination.requireWrite()
                mutableState.value = mutableState.value.copy(stagedBytes = count)
            }
            coroutineContext.ensureActive()
            destination.requireWrite()
            beforeWrite()
            NativeSftpSync.requireRemoteUnchanged(session, connectionId, node, resources)
            mutableState.value = mutableState.value.copy(phase = Phase.COPYING)
            NativeFolderFileCopy.copy(session, download.fetchPath, action.relative.substringAfterLast('/'), checkNotNull(node.size),
                destination, resources, verifySource = beforeWrite, expectedHash = expectedHash) { count ->
                check(mutableState.value.bytes + count <= WorkspaceFileImports.MAX_TOTAL_BYTES)
                mutableState.value = mutableState.value.copy(bytes = mutableState.value.bytes + count)
            }
        } finally {
            if (!download.cleanup()) mutableState.value = mutableState.value.copy(stagingRetained = true)
        }
    }

    @Synchronized
    fun cancel(root: Uri? = null) {
        if (root != null && mutableState.value.root != root) return
        job?.cancel()
        comparisonResources?.cancel()
        resources?.cancel()
    }

    internal suspend fun cancelAndWait() { cancel(); job?.join() }
}
