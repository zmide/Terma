package com.zmide.terma

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.system.Os
import android.system.OsConstants
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.UUID

/** Native-only directory grants. Existing-file updates require separate, persisted authorization. */
internal class NativeSftpSchedules(private val location: File) {
    constructor(context: Context) : this(File(context.noBackupFilesDir, "sftp-schedules.json"))

    enum class Result { READY, RUNNING, COMPLETE, ATTENTION, INTERRUPTED }
    data class Task(
        val id: String,
        val name: String,
        val root: Uri,
        val trail: List<String>,
        val connection: NativeSftpSync.Connection,
        val identity: String,
        val remoteRoot: String,
        val mode: NativeSftpSync.Mode,
        val intervalMinutes: Int,
        val verifyContents: Boolean,
        val enabled: Boolean,
        val nextAt: Long,
        val revision: Long = 1,
        val result: Result = Result.READY,
        val runOnce: Boolean = false,
        val updateExisting: Boolean = false,
        val deleteRemote: Boolean = false,
        val deleteDevice: Boolean = false,
        val deleteDirectories: Boolean = false,
        val restoreMissing: Boolean = false
    )

    fun list(): List<Task> = synchronized(lock) { read() }

    fun requireInspectable(expected: Task) = synchronized(lock) {
        check(read().singleOrNull { it.id == expected.id } == expected && canInspect(expected)) {
            "Scheduled task changed or is active"
        }
    }

    fun add(task: Task) = synchronized(lock) {
        validate(task)
        require(task.revision == 1L && task.result == Result.READY && !task.enabled && !task.runOnce)
        val tasks = read()
        require(tasks.size < MAX_TASKS && tasks.none { it.id == task.id })
        require(tasks.none { overlaps(it, task) }) { "Scheduled directories overlap" }
        write(tasks + task)
    }

    /** Pausing always invalidates the active claim, including when its persisted enabled flag is already false. */
    fun enable(expected: Task, enabled: Boolean, now: Long): Task = synchronized(lock) {
        require(now > 0)
        val tasks = read()
        val current = tasks.single { it.id == expected.id }
        check(current == expected) { "Schedule changed" }
        check(!enabled || current.result != Result.RUNNING) { "Copy is still running" }
        val updated = current.copy(enabled = enabled, runOnce = false,
            nextAt = if (enabled) now else next(now, current.intervalMinutes),
            result = if (enabled) Result.READY else if (current.result == Result.RUNNING) Result.INTERRUPTED else current.result,
            revision = increment(current.revision))
        write(tasks.map { if (it.id == updated.id) updated else it })
        updated
    }

    /** Keep granted directories, direction and account immutable; only paused idle tasks can be edited or queued once. */
    fun edit(expected: Task, name: String, intervalMinutes: Int, now: Long): Task = synchronized(lock) {
        require(now > 0)
        val tasks = read()
        val current = idle(tasks, expected)
        val updated = current.copy(name = name, intervalMinutes = intervalMinutes,
            nextAt = next(now, intervalMinutes), revision = increment(current.revision))
        validate(updated)
        write(tasks.map { if (it.id == updated.id) updated else it })
        updated
    }

    fun runOnce(expected: Task, now: Long): Task = synchronized(lock) {
        require(now > 0)
        val tasks = read()
        val current = idle(tasks, expected)
        val updated = current.copy(runOnce = true, nextAt = now, result = Result.READY,
            revision = increment(current.revision))
        write(tasks.map { if (it.id == updated.id) updated else it })
        updated
    }

    private fun idle(tasks: List<Task>, expected: Task): Task {
        val current = tasks.single { it.id == expected.id }
        check(current == expected) { "Schedule changed" }
        check(!current.enabled && !current.runOnce && current.result != Result.RUNNING) { "Pause the schedule first" }
        return current
    }

    fun remove(expected: Task) = synchronized(lock) {
        val tasks = read()
        check(tasks.single { it.id == expected.id } == expected) { "Schedule changed" }
        write(tasks.filter { it.id != expected.id })
    }

    /** Persist the claim before any network/file work. A killed process cannot silently replay it. */
    fun claimDue(now: Long): Task? = synchronized(lock) {
        require(now > 0)
        val tasks = read()
        val due = tasks.firstOrNull { (it.enabled || it.runOnce) && it.result != Result.RUNNING && it.nextAt <= now }
            ?: return@synchronized null
        val claimed = due.copy(enabled = false, result = Result.RUNNING, revision = increment(due.revision))
        write(tasks.map { if (it.id == claimed.id) claimed else it })
        claimed
    }

    /** A pause, deletion or newer revision wins over a late completion. Failures require explicit user action. */
    fun finish(claim: Task, success: Boolean, now: Long): Boolean = synchronized(lock) {
        require(now > 0 && claim.result == Result.RUNNING && !claim.enabled)
        val tasks = read()
        if (tasks.singleOrNull { it.id == claim.id } != claim) return@synchronized false
        val updated = claim.copy(enabled = success && !claim.runOnce, runOnce = false,
            nextAt = next(now, claim.intervalMinutes),
            result = if (success) Result.COMPLETE else Result.ATTENTION, revision = increment(claim.revision))
        write(tasks.map { if (it.id == updated.id) updated else it })
        true
    }

    fun recoverInterrupted() = synchronized(lock) {
        val tasks = read()
        if (tasks.any { it.result == Result.RUNNING }) write(tasks.map {
            if (it.result == Result.RUNNING) it.copy(enabled = false, runOnce = false, result = Result.INTERRUPTED,
                revision = increment(it.revision)) else it
        })
    }

    private fun read(): List<Task> {
        checkFiles()
        if (!location.exists() && !File(location.path + ".bak").exists()) {
            check(!File(location.path + ".new").exists()) { "Incomplete schedule storage" }
            return emptyList()
        }
        val envelope = AtomicFile(location).openRead().use { input ->
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                check(count > 0 && output.size() + count <= MAX_BYTES)
                output.write(buffer, 0, count)
            }
            JSONObject(output.toString(Charsets.UTF_8.name()))
        }
        val payload = envelope.getString("payload")
        check(digest(payload) == envelope.getString("sha256")) { "Damaged schedule storage" }
        val value = JSONObject(payload)
        val version = value.getInt("version")
        check(version in 1..7)
        val rows = value.getJSONArray("tasks")
        require(rows.length() <= MAX_TASKS)
        return (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            val path = row.getJSONArray("trail")
            require(path.length() in 1..NativeSftpSync.MAX_DEPTH)
            val connection = row.getJSONObject("connection")
            Task(row.getString("id"), row.getString("name"), Uri.parse(row.getString("root")),
                (0 until path.length()).map(path::getString),
                NativeSftpSync.Connection(connection.getInt("id"), connection.getString("name"),
                    connection.getString("host"), connection.getInt("port"), connection.getString("user"),
                    connection.optInt("jumpId", 0).takeIf { it != 0 }),
                row.getString("identity"), row.getString("remoteRoot"), NativeSftpSync.Mode.valueOf(row.getString("mode")),
                row.getInt("intervalMinutes"), row.getBoolean("verifyContents"), row.getBoolean("enabled"),
                row.getLong("nextAt"), row.getLong("revision"), Result.valueOf(row.getString("result")),
                runOnce = if (version == 1) false else row.getBoolean("runOnce"),
                updateExisting = if (version >= 4) row.getBoolean("updateExisting") else false,
                deleteRemote = if (version >= 5) row.getBoolean("deleteRemote") else false,
                deleteDevice = if (version >= 5) row.getBoolean("deleteDevice") else false,
                deleteDirectories = if (version >= 6) row.getBoolean("deleteDirectories") else false,
                restoreMissing = if (version >= 7) row.getBoolean("restoreMissing") else false
            ).also { task ->
                check(version >= 7 || !row.optBoolean("restoreMissing", false)) { "Invalid restoration policy version" }
                check(version >= 6 || !row.optBoolean("deleteDirectories", false)) { "Invalid directory policy version" }
                check(version >= 5 || !row.optBoolean("deleteRemote", false) &&
                    !row.optBoolean("deleteDevice", false)) { "Invalid deletion policy version" }
                check(version >= 4 || !row.optBoolean("updateExisting", false)) { "Invalid update policy version" }
                check(version >= 3 || task.mode != NativeSftpSync.Mode.BIDIRECTIONAL) { "Invalid schedule policy version" }
                validate(task)
            }
        }.also { tasks ->
            check(tasks.map { it.id }.distinct().size == tasks.size)
            check(tasks.indices.none { index -> tasks.drop(index + 1).any { overlaps(tasks[index], it) } })
        }
    }

    private fun write(tasks: List<Task>) {
        require(tasks.size <= MAX_TASKS && tasks.map { it.id }.distinct().size == tasks.size)
        tasks.forEach(::validate)
        val rows = tasks.map { task ->
            JSONObject().put("id", task.id).put("name", task.name).put("root", task.root.toString())
                .put("trail", JSONArray(task.trail)).put("identity", task.identity).put("remoteRoot", task.remoteRoot)
                .put("mode", task.mode.name).put("intervalMinutes", task.intervalMinutes)
                .put("verifyContents", task.verifyContents).put("enabled", task.enabled).put("runOnce", task.runOnce)
                .put("updateExisting", task.updateExisting)
                .put("deleteRemote", task.deleteRemote).put("deleteDevice", task.deleteDevice)
                .put("deleteDirectories", task.deleteDirectories)
                .put("restoreMissing", task.restoreMissing)
                .put("nextAt", task.nextAt).put("revision", task.revision).put("result", task.result.name)
                .put("connection", JSONObject().put("id", task.connection.id).put("name", task.connection.name)
                    .put("host", task.connection.host).put("port", task.connection.port).put("user", task.connection.user)
                    .apply { task.connection.jumpId?.let { put("jumpId", it) } })
        }
        // Older apps reject a bidirectional policy instead of treating it as a one-way grant.
        val version = if (tasks.any { it.restoreMissing }) 7
            else if (tasks.any { it.deleteDirectories }) 6
            else if (tasks.any { it.deleteRemote || it.deleteDevice }) 5
            else if (tasks.any { it.updateExisting }) 4
            else if (tasks.any { it.mode == NativeSftpSync.Mode.BIDIRECTIONAL }) 3 else 2
        val payload = JSONObject().put("version", version).put("tasks", JSONArray(rows)).toString()
        val bytes = JSONObject().put("payload", payload).put("sha256", digest(payload)).toString().toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_BYTES)
        checkFiles()
        val storage = AtomicFile(location)
        val output = storage.startWrite()
        try { output.write(bytes); storage.finishWrite(output) }
        catch (error: Exception) { storage.failWrite(output); throw error }
    }

    private fun checkFiles() {
        check(OsConstants.S_ISDIR(Os.lstat(checkNotNull(location.parentFile).absolutePath).st_mode))
        for (suffix in listOf("", ".bak", ".new")) {
            val file = File(location.path + suffix)
            val stat = try { Os.lstat(file.absolutePath) }
            catch (error: android.system.ErrnoException) {
                if (error.errno == OsConstants.ENOENT) continue else throw error
            }
            check(OsConstants.S_ISREG(stat.st_mode) && stat.st_nlink == 1L && stat.st_size in 0..MAX_BYTES.toLong()) {
                "Invalid schedule storage"
            }
        }
    }

    companion object {
        const val MAX_TASKS = 16
        const val MAX_BYTES = 256 * 1024
        val INTERVALS = listOf(15, 60, 360, 1440)
        private val lock = Any()

        fun canInspect(task: Task) =
            !task.enabled && !task.runOnce && task.result != Result.RUNNING

        fun identity(connection: NativeSftpSync.Connection, connections: List<NativeSftpSync.Connection>) =
            digest(NativeSftpBaseline.identity(connection, connections))

        suspend fun requireIdentity(session: RuntimeSession, task: Task, resources: NativeTransferResources): String {
            val identity = NativeSftpBaseline.identity(task.connection, NativeSftpSync.connections(session, resources))
            check(digest(identity) == task.identity) {
                "Scheduled connection changed"
            }
            return identity
        }

        private fun overlaps(first: Task, second: Task): Boolean {
            return NativeSftpScope.overlaps(first.root, first.trail, first.connection, first.remoteRoot,
                second.root, second.trail, second.connection, second.remoteRoot)
        }

        /** Rebuild tree membership from the root after process recreation; never trust a persisted child ID alone. */
        suspend fun resolve(folders: NativeFolders, task: Task): String {
            validate(task)
            folders.requireRead(task.root)
            if (task.mode != NativeSftpSync.Mode.UPLOAD) folders.requireWrite(task.root)
            var parent = task.trail.first()
            check(folders.entry(task.root, parent).directory)
            for (child in task.trail.drop(1)) {
                val listing = folders.children(task.root, parent, NativeFolders.MAX_ENTRIES)
                check(!listing.more && listing.entries.singleOrNull { it.id == child }?.directory == true) {
                    "Scheduled directory moved or disappeared"
                }
                parent = child
            }
            return parent
        }

        fun validate(task: Task) {
            require(UUID.fromString(task.id).toString() == task.id)
            require(task.name.isNotBlank() && task.name.length <= 256 && task.name.none(Char::isISOControl))
            require(task.root.toString().length <= 8192 && task.root.scheme == "content" &&
                !task.root.authority.isNullOrBlank() && task.root.query == null && task.root.fragment == null &&
                DocumentsContract.isTreeUri(task.root))
            require(task.trail.size in 1..NativeSftpSync.MAX_DEPTH && task.trail.distinct().size == task.trail.size &&
                task.trail.all { it.length in 1..8192 } &&
                task.trail.first() == DocumentsContract.getTreeDocumentId(task.root))
            require(task.connection.id > 0 && task.connection.host.isNotBlank() && task.connection.host.length <= 255 &&
                task.connection.port in 1..65535 && task.connection.user.isNotBlank() && task.connection.user.length <= 256 &&
                task.connection.name.length <= 256 && (task.connection.jumpId == null ||
                    task.connection.jumpId > 0 && task.connection.jumpId != task.connection.id))
            require(task.identity.matches(Regex("[a-f0-9]{64}")))
            NativeSftpSync.requireSafeRemotePath(task.remoteRoot)
            require(task.intervalMinutes in INTERVALS && task.nextAt > 0 && task.revision in 1 until Long.MAX_VALUE)
            require(task.result != Result.RUNNING || !task.enabled)
            require(!task.enabled || task.result == Result.READY || task.result == Result.COMPLETE)
            require(!task.runOnce || !task.enabled && task.result in listOf(Result.READY, Result.RUNNING))
            require(!task.updateExisting || task.verifyContents &&
                (task.mode == NativeSftpSync.Mode.UPLOAD || NativeFolderReplacement.supported(task.root)))
            require(!task.deleteRemote || task.verifyContents && task.mode != NativeSftpSync.Mode.DOWNLOAD)
            require(!task.deleteDevice || task.verifyContents && task.mode != NativeSftpSync.Mode.UPLOAD &&
                NativeFolderReplacement.supported(task.root))
            require(!task.deleteDirectories || task.deleteRemote || task.deleteDevice)
            require(!task.restoreMissing || task.verifyContents && !task.deleteRemote && !task.deleteDevice)
        }

        private fun next(now: Long, minutes: Int): Long {
            val duration = minutes * 60000L
            require(now in 1..(Long.MAX_VALUE - duration))
            return now + duration
        }
        private fun increment(revision: Long) = Math.addExact(revision, 1L)
        private fun digest(value: String) = with(NativeSftpContent) {
            MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).toHex()
        }
    }
}
