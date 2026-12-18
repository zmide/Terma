package com.zmide.terma

import android.content.Context
import android.net.Uri
import android.system.Os
import android.system.OsConstants
import android.util.AtomicFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import kotlin.coroutines.coroutineContext

/** Private, bounded checkpoints of verified equal pairs. Write permission requires a separate explicit grant. */
internal class NativeSftpBaseline(private val directory: File) {
    constructor(context: Context) : this(File(context.noBackupFilesDir, "sftp-baselines"))

    data class Entry(val directory: Boolean, val sha256: String?)
    data class Record(val key: String, val savedAt: Long, val entries: Map<String, Entry>)
    enum class Status { MISSING, LOADED, CORRUPTED }
    data class Loaded(val status: Status, val record: Record? = null)
    data class Comparison(val plan: NativeSftpSync.Plan, val key: String, val loaded: Loaded)
    data class Snapshot(val comparison: Comparison, val token: String)
    data class Summary(val key: String, val savedAt: Long?, val entries: Int?, val status: Status, val token: String)

    /** Lists only this store's fixed filenames; it never opens a saved SAF URI or an SSH connection. */
    fun summaries(): List<Summary> = synchronized(lock) {
        if (!directory.exists()) return@synchronized emptyList()
        requireDirectory()
        val keys = checkNotNull(directory.listFiles()).mapNotNull { candidate ->
            storageName.matchEntire(candidate.name)?.groupValues?.get(1)
        }.distinct()
        check(keys.size <= MAX_RECORDS) { "Too many baseline records" }
        keys.map { key ->
            val loaded = load(key)
            Summary(key, loaded.record?.savedAt, loaded.record?.entries?.size,
                if (loaded.status == Status.MISSING) Status.CORRUPTED else loaded.status, token(key))
        }.sortedWith(compareByDescending<Summary> { it.savedAt ?: 0L }.thenBy { it.key })
    }

    /** A stale selection cannot clear a newer checkpoint. Validate the entire selection before deleting any. */
    fun clearSelected(selected: List<Summary>) = synchronized(lock) {
        require(selected.isNotEmpty() && selected.size <= MAX_RECORDS &&
            selected.map { it.key }.distinct().size == selected.size)
        requireDirectory()
        selected.forEach { check(token(it.key) == it.token) { "Baseline selection changed" } }
        selected.forEach { clear(it.key) }
    }

    private fun requireDirectory() {
        check(OsConstants.S_ISDIR(Os.lstat(directory.absolutePath).st_mode)) { "Invalid baseline storage" }
    }

    private fun token(key: String): String {
        require(hashPattern.matches(key))
        val fingerprint = MessageDigest.getInstance("SHA-256")
        for (suffix in listOf("", ".bak", ".new")) {
            val candidate = File(directory, "$key.json$suffix")
            if (!candidate.exists()) {
                // exists() follows links. lstat also detects a dangling link.
                try { Os.lstat(candidate.absolutePath); error("Invalid baseline file") }
                catch (error: android.system.ErrnoException) { check(error.errno == OsConstants.ENOENT) }
                fingerprint.update("$suffix:missing\n".toByteArray())
                continue
            }
            val stat = Os.lstat(candidate.absolutePath)
            check(OsConstants.S_ISREG(stat.st_mode) && stat.st_nlink == 1L) { "Invalid baseline file" }
            fingerprint.update("$suffix:${stat.st_ino}:${stat.st_size}:${stat.st_mtime}\n".toByteArray())
            candidate.inputStream().use { input ->
                val buffer = ByteArray(8192)
                var remaining = MAX_BYTES
                while (remaining > 0) {
                    val count = input.read(buffer, 0, minOf(buffer.size, remaining))
                    if (count < 0) break
                    check(count > 0)
                    fingerprint.update(buffer, 0, count)
                    remaining -= count
                }
            }
        }
        return with(NativeSftpContent) { fingerprint.digest().toHex() }
    }

    private fun file(key: String): AtomicFile {
        require(hashPattern.matches(key))
        return AtomicFile(File(directory, "$key.json"))
    }

    fun load(key: String): Loaded = synchronized(lock) {
        val storage = file(key)
        try {
            if (directory.exists()) { requireDirectory(); token(key) }
            if (!storage.baseFile.exists() && !File(directory, "$key.json.bak").exists()) return@synchronized Loaded(Status.MISSING)
            val text = storage.openRead().use { input ->
                val bytes = input.readBytesBounded(MAX_BYTES)
                String(bytes, Charsets.UTF_8)
            }
            val envelope = JSONObject(text)
            val payload = envelope.getString("payload")
            check(sha256(payload) == envelope.getString("sha256"))
            val value = JSONObject(payload)
            check(value.getInt("version") == 1 && value.getString("key") == key)
            val savedAt = value.getLong("savedAt")
            check(savedAt > 0)
            val rows = value.getJSONArray("entries")
            require(rows.length() <= NativeSftpSync.MAX_ENTRIES)
            val entries = linkedMapOf<String, Entry>()
            for (index in 0 until rows.length()) {
                val row = rows.getJSONObject(index)
                val relative = row.getString("path")
                requireRelative(relative)
                val isDirectory = row.getBoolean("directory")
                val hash = if (isDirectory) null else row.getString("sha256").also { require(hashPattern.matches(it)) }
                check(entries.put(relative, Entry(isDirectory, hash)) == null)
            }
            requireParents(entries)
            Loaded(Status.LOADED, Record(key, savedAt, entries.toMap()))
        } catch (_: IOException) { Loaded(Status.CORRUPTED) }
          catch (_: org.json.JSONException) { Loaded(Status.CORRUPTED) }
          catch (_: IllegalArgumentException) { Loaded(Status.CORRUPTED) }
          catch (_: IllegalStateException) { Loaded(Status.CORRUPTED) }
    }

    fun save(record: Record) = synchronized(lock) {
        require(record.savedAt > 0 && record.entries.size <= NativeSftpSync.MAX_ENTRIES)
        val storage = file(record.key)
        requireParents(record.entries)
        val rows = JSONArray()
        for ((relative, entry) in record.entries.toSortedMap()) {
            requireRelative(relative)
            require(if (entry.directory) entry.sha256 == null else entry.sha256?.let(hashPattern::matches) == true)
            rows.put(JSONObject().put("path", relative).put("directory", entry.directory)
                .apply { entry.sha256?.let { put("sha256", it) } })
        }
        val payload = JSONObject().put("version", 1).put("key", record.key).put("savedAt", record.savedAt)
            .put("entries", rows).toString()
        val bytes = JSONObject().put("payload", payload).put("sha256", sha256(payload)).toString().toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_BYTES)
        check(directory.isDirectory || directory.mkdirs())
        requireDirectory()
        token(record.key)
        val existing = checkNotNull(directory.listFiles())
        val keys = existing.mapNotNull { storageName.matchEntire(it.name)?.groupValues?.get(1) }.distinct()
        check(record.key in keys || keys.size < MAX_RECORDS)
        val output = storage.startWrite()
        try { output.write(bytes); storage.finishWrite(output) }
        catch (error: Exception) { storage.failWrite(output); throw error }
    }

    fun clear(key: String) = synchronized(lock) {
        if (directory.exists()) { requireDirectory(); token(key) }
        file(key).delete()
        val interrupted = File(directory, "$key.json.new")
        check(!interrupted.exists() || interrupted.delete())
        check(listOf("", ".bak", ".new").none { File(directory, "$key.json$it").exists() })
    }

    /** Share the same checkpoint rules between previews and unattended copies. */
    fun snapshot(plan: NativeSftpSync.Plan, root: Uri, localDirectory: String, identity: String): Snapshot =
        synchronized(lock) {
            val key = key(root, localDirectory, plan.remoteRoot, plan.mode, identity)
            val loaded = load(key)
            Snapshot(Comparison(if (loaded.record != null) plan.copy(actions = actions(plan, loaded.record)) else plan,
                key, loaded), token(key))
        }

    /** Capture the current storage token immediately before a manual protected operation. */
    fun snapshot(comparison: Comparison): Snapshot = synchronized(lock) {
        check(load(comparison.key) == comparison.loaded) { "Baseline changed since comparison" }
        Snapshot(comparison, token(comparison.key))
    }

    /** Bind protected choices to this store and the exact directory, direction and SSH account. */
    fun requireScope(snapshot: Snapshot, root: Uri, localDirectory: String,
        plan: NativeSftpSync.Plan, identity: String) = synchronized(lock) {
        check(snapshot.comparison.plan == plan &&
            snapshot.comparison.key == key(root, localDirectory, plan.remoteRoot, plan.mode, identity)) {
            "Baseline comparison belongs to another scope"
        }
        check(snapshot.comparison.loaded.status == Status.LOADED &&
            snapshot.comparison.loaded.record?.key == snapshot.comparison.key) { "Verified baseline required" }
        requireUnchanged(snapshot)
        check(load(snapshot.comparison.key) == snapshot.comparison.loaded) { "Baseline changed since comparison" }
    }

    /** A cleared, replaced or damaged checkpoint invalidates the current unattended run. */
    fun requireUnchanged(snapshot: Snapshot) = synchronized(lock) {
        check(snapshot.comparison.loaded.status != Status.CORRUPTED) { "Damaged baseline needs attention" }
        if (directory.exists()) requireDirectory()
        check(token(snapshot.comparison.key) == snapshot.token) { "Baseline changed during scheduled copy" }
    }

    /** Advance only fully verified equal pairs. Missing and conflicting history is never forgotten. */
    fun advance(snapshot: Snapshot): Snapshot = synchronized(lock) {
        requireUnchanged(snapshot)
        val comparison = snapshot.comparison
        val previous = checkNotNull(comparison.loaded.record) { "A saved baseline is required" }
        val plan = comparison.plan
        val entries = previous.entries.toMutableMap()
        for ((path, local) in plan.localEntries.toSortedMap()) {
            val remote = plan.remoteEntries[path] ?: continue
            val parentsPresent = path.split('/').dropLast(1).indices.all { index ->
                entries[path.split('/').take(index + 1).joinToString("/")]?.directory == true
            }
            if (!parentsPresent) continue
            val original = previous.entries[path]
            if (local.directory && remote.directory) {
                if (original == null || original.directory) entries[path] = Entry(true, null)
            } else if (!local.directory && !remote.directory && original?.directory != true) {
                val hashes = plan.content?.hashes?.get(path)
                if (local.size != null && local.size == remote.size &&
                    plan.content?.files?.get(path) == NativeSftpContent.Match.SAME &&
                    hashes != null && hashes.local == hashes.remote && hashPattern.matches(hashes.local))
                    entries[path] = Entry(false, hashes.local)
            }
        }
        if (entries != previous.entries) save(Record(previous.key, System.currentTimeMillis(), entries.toMap()))
        val loaded = load(comparison.key)
        Snapshot(comparison.copy(plan = plan.copy(actions = actions(plan, checkNotNull(loaded.record))),
            loaded = loaded), token(comparison.key))
    }

    suspend fun compare(session: RuntimeSession, folders: NativeFolders, root: Uri, localDirectory: String,
        connection: NativeSftpSync.Connection, remotePath: String, mode: NativeSftpSync.Mode,
        resources: NativeTransferResources): Comparison = withContext(Dispatchers.IO) {
        try {
            val current = session.refresh()
            val before = NativeSftpSync.connections(current, resources)
            val identity = identity(connection, before)
            val plan = NativeSftpSync.compare(current, folders, root, localDirectory, connection, remotePath, mode,
                resources, verifyContents = true, closeResources = false)
            folders.requireRead(root)
            check(identity == identity(connection, NativeSftpSync.connections(current, resources))) { "Connection changed" }
            coroutineContext.ensureActive()
            snapshot(plan, root, localDirectory, identity).comparison
        } catch (error: Exception) {
            NativeSftpContent.rethrow(error)
        } finally { resources.close() }
    }

    suspend fun establish(session: RuntimeSession, folders: NativeFolders, root: Uri, localDirectory: String,
        expected: Comparison, resources: NativeTransferResources): Comparison = withContext(Dispatchers.IO) {
        check(canEstablish(expected.plan))
        check(expected.loaded.status != Status.CORRUPTED) { "Clear the damaged baseline before replacing it" }
        val fresh = compare(session, folders, root, localDirectory, expected.plan.connection,
            expected.plan.remoteRoot, expected.plan.mode, resources)
        check(fresh.key == expected.key && fresh.loaded.status != Status.CORRUPTED && canEstablish(fresh.plan) &&
            fresh.plan.localEntries == expected.plan.localEntries && fresh.plan.remoteEntries == expected.plan.remoteEntries &&
            fresh.plan.content?.hashes == expected.plan.content?.hashes) { "Comparison is out of date" }
        folders.requireRead(root)
        coroutineContext.ensureActive()
        val record = record(fresh.plan, fresh.key)
        save(record)
        fresh.copy(loaded = Loaded(Status.LOADED, record))
    }

    companion object {
        const val MAX_RECORDS = 32
        const val MAX_BYTES = 2 * 1024 * 1024
        private val lock = Any()
        private val hashPattern = Regex("[a-f0-9]{64}")
        private val storageName = Regex("([a-f0-9]{64})\\.json(?:\\.bak|\\.new)?")
        private fun sha256(value: String) = with(NativeSftpContent) {
            MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).toHex()
        }
        internal fun identity(connection: NativeSftpSync.Connection, all: List<NativeSftpSync.Connection>): String {
            fun row(value: NativeSftpSync.Connection) = JSONArray(listOf(value.id, value.host, value.port, value.user, value.jumpId))
            val actual = all.single { it.id == connection.id }
            check(row(actual).toString() == row(connection).toString() && actual.user.isNotBlank())
            val jump = actual.jumpId?.let { id -> all.single { it.id == id }.also { check(it.jumpId == null && it.user.isNotBlank()) } }
            return JSONArray().put(row(actual)).put(jump?.let(::row)).toString()
        }
        internal fun key(root: Uri, localDirectory: String, remoteRoot: String, mode: NativeSftpSync.Mode, identity: String): String {
            require(root.scheme == "content" && root.query == null && root.fragment == null && localDirectory.isNotBlank())
            NativeSftpSync.requireSafeRemotePath(remoteRoot)
            return sha256(JSONArray(listOf(1, root.toString(), localDirectory, remoteRoot, mode.name, identity)).toString())
        }
        internal fun canEstablish(plan: NativeSftpSync.Plan): Boolean {
            val report = plan.content ?: return false
            if (plan.localEntries.keys != plan.remoteEntries.keys || report.unchecked != 0) return false
            return plan.localEntries.all { (path, node) ->
                val other = checkNotNull(plan.remoteEntries[path])
                if (node.directory) other.directory
                else !other.directory && node.size == other.size && report.files[path] == NativeSftpContent.Match.SAME &&
                    report.hashes[path]?.let { it.local == it.remote && hashPattern.matches(it.local) } == true
            }
        }
        internal fun record(plan: NativeSftpSync.Plan, key: String): Record {
            check(canEstablish(plan))
            return Record(key, System.currentTimeMillis(), plan.localEntries.mapValues { (path, node) ->
                Entry(node.directory, if (node.directory) null else checkNotNull(plan.content?.hashes?.get(path)).local)
            })
        }
        internal fun actions(plan: NativeSftpSync.Plan, record: Record): List<NativeSftpSync.Action> {
            val planned = plan.actions.map { it.relative }.toSet()
            val missing = record.entries.keys.filter { path ->
                path !in planned &&
                    ((path in plan.localEntries) != (path in plan.remoteEntries))
            }.map { path -> NativeSftpSync.Action(path, NativeSftpSync.ActionType.CONFLICT,
                NativeSftpSync.Reason.BASELINE_MISSING, plan.localEntries[path], plan.remoteEntries[path]) }
            return (plan.actions + missing).map { action ->
                val baseline = record.entries[action.relative] ?: return@map action
                if (action.local == null || action.remote == null) return@map action.copy(
                    type = NativeSftpSync.ActionType.CONFLICT, reason = NativeSftpSync.Reason.BASELINE_MISSING)
                if (baseline.directory || action.local.directory || action.remote.directory) return@map action
                val hashes = plan.content?.hashes?.get(action.relative)
                    ?: return@map action.copy(type = NativeSftpSync.ActionType.CONFLICT, reason = NativeSftpSync.Reason.CONTENT_UNCHECKED)
                val localChanged = hashes.local != baseline.sha256
                val remoteChanged = hashes.remote != baseline.sha256
                val reason = when {
                    localChanged && !remoteChanged -> NativeSftpSync.Reason.BASELINE_LOCAL
                    remoteChanged && !localChanged -> NativeSftpSync.Reason.BASELINE_REMOTE
                    else -> NativeSftpSync.Reason.BASELINE_BOTH
                }
                val type = when {
                    plan.mode == NativeSftpSync.Mode.UPLOAD -> NativeSftpSync.ActionType.UPLOAD
                    plan.mode == NativeSftpSync.Mode.DOWNLOAD -> NativeSftpSync.ActionType.DOWNLOAD
                    reason == NativeSftpSync.Reason.BASELINE_LOCAL -> NativeSftpSync.ActionType.UPLOAD
                    reason == NativeSftpSync.Reason.BASELINE_REMOTE -> NativeSftpSync.ActionType.DOWNLOAD
                    else -> NativeSftpSync.ActionType.CONFLICT
                }
                action.copy(type = type, reason = reason)
            }
        }
        private fun requireRelative(value: String) {
            require(value.length in 1..4096 && value.split('/').size <= NativeSftpSync.MAX_DEPTH)
            value.split('/').forEach(WorkspaceFileImports::requireName)
        }
        private fun requireParents(entries: Map<String, Entry>) {
            entries.keys.forEach { path -> path.split('/').dropLast(1).indices.forEach { index ->
                require(entries[path.split('/').take(index + 1).joinToString("/")]?.directory == true)
            } }
        }
        private fun java.io.InputStream.readBytesBounded(limit: Int): ByteArray {
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = read(buffer)
                if (count < 0) return output.toByteArray()
                check(count > 0 && output.size() + count <= limit)
                output.write(buffer, 0, count)
            }
        }
    }
}
