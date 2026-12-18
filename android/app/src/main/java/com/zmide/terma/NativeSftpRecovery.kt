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

/** Written before mutation, removed only after verified completion or explicit review. Never resumes writes. */
internal class NativeSftpRecovery(private val location: File) {
    constructor(context: Context) : this(File(context.noBackupFilesDir, "sftp-recovery.json"))

    data class Record(val id: String, val root: Uri, val directory: String,
        val connection: NativeSftpSync.Connection, val identity: String, val remoteRoot: String,
        val upload: Boolean, val selection: NativeSftpCopies.Selection, val paths: List<String>,
        val createdAt: Long, val localTrail: List<String>? = null)

    fun list(): List<Record> = synchronized(lock) { read() }

    fun overlapping(root: Uri, connection: NativeSftpSync.Connection, remoteRoot: String,
        localTrail: List<String>? = null): List<Record> =
        list().filter { overlaps(it, root, connection, remoteRoot, localTrail) }

    fun requireClear(root: Uri, connection: NativeSftpSync.Connection, remoteRoot: String,
        ownId: String? = null, localTrail: List<String>? = null) {
        check(overlapping(root, connection, remoteRoot, localTrail).none { it.id != ownId }) {
            "An interrupted copy requires review before writing"
        }
    }

    fun begin(record: Record) = synchronized(lock) {
        validate(record)
        val records = read()
        check(records.size < MAX_RECORDS && records.none {
            it.id == record.id || overlaps(it, record.root, record.connection, record.remoteRoot, record.localTrail)
        }) { "An interrupted copy requires review before writing" }
        write(records + record)
    }

    fun complete(record: Record) = synchronized(lock) {
        val records = read()
        check(records.singleOrNull { it.id == record.id } == record) { "Recovery record changed" }
        write(records.filterNot { it.id == record.id })
    }

    /** A compare/review caller must provide the exact displayed snapshot; stale dialogs cannot clear new work. */
    fun acknowledge(expected: List<Record>, ids: Set<String>, root: Uri, directory: String,
        plan: NativeSftpSync.Plan, localTrail: List<String>? = null) = synchronized(lock) {
        require(ids.isNotEmpty())
        val records = read()
        check(records.filter { overlaps(it, root, plan.connection, plan.remoteRoot, localTrail) } == expected) {
            "Recovery records changed; compare again"
        }
        val reviewed = expected.filter { it.id in ids }
        check(reviewed.size == ids.size && reviewed.all {
            it.root == root && it.directory == directory && it.connection == plan.connection &&
                it.remoteRoot == plan.remoteRoot && it.identity == plan.identity &&
                (it.localTrail == null || it.localTrail == localTrail)
        }) { "Review the original directory and account" }
        val active = NativeSftpCopies.state.value
        check(!active.active || active.operationId !in ids) { "Copy is still active" }
        write(records.filterNot { it.id in ids })
    }

    private fun read(): List<Record> {
        checkFiles()
        if (!location.exists() && !File(location.path + ".bak").exists()) {
            check(!File(location.path + ".new").exists()) { "Incomplete recovery storage" }
            return emptyList()
        }
        val bytes = AtomicFile(location).openRead().use { input ->
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                check(output.size() + count <= MAX_BYTES) { "Recovery storage is too large" }
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        }
        val envelope = JSONObject(bytes.toString(Charsets.UTF_8))
        val payload = envelope.getString("payload")
        check(envelope.getString("sha256") == digest(payload)) { "Recovery storage checksum mismatch" }
        val document = JSONObject(payload)
        val version = document.getInt("version")
        check(version in 1..2)
        val rows = document.getJSONArray("records")
        check(rows.length() <= MAX_RECORDS)
        return List(rows.length()) { index ->
            val row = rows.getJSONObject(index)
            val account = row.getJSONObject("connection")
            val paths = row.getJSONArray("paths")
            check(paths.length() in 1..NativeSftpSync.MAX_ENTRIES)
            val trail = if (version >= 2 && row.has("localTrail") && !row.isNull("localTrail")) {
                val values = row.getJSONArray("localTrail")
                List(values.length()) { values.getString(it) }
            } else null
            Record(row.getString("id"), Uri.parse(row.getString("root")), row.getString("directory"),
                NativeSftpSync.Connection(account.getInt("id"), account.getString("name"),
                    account.getString("host"), account.getInt("port"), account.getString("user"),
                    account.optInt("jumpId", 0).takeIf { it != 0 }),
                row.getString("identity"), row.getString("remoteRoot"), row.getBoolean("upload"),
                NativeSftpCopies.Selection.valueOf(row.getString("selection")),
                List(paths.length()) { paths.getString(it) }, row.getLong("createdAt"), trail).also(::validate)
        }.also { records -> check(records.map { it.id }.distinct().size == records.size) }
    }

    private fun write(records: List<Record>) {
        require(records.size <= MAX_RECORDS)
        records.forEach(::validate)
        val rows = records.map { record ->
            JSONObject().put("id", record.id).put("root", record.root.toString())
                .put("directory", record.directory).put("identity", record.identity)
                .put("remoteRoot", record.remoteRoot).put("upload", record.upload)
                .put("selection", record.selection.name).put("paths", JSONArray(record.paths))
                .put("createdAt", record.createdAt).put("connection",
                    JSONObject().put("id", record.connection.id).put("name", record.connection.name)
                        .put("host", record.connection.host).put("port", record.connection.port)
                        .put("user", record.connection.user).apply {
                            record.connection.jumpId?.let { put("jumpId", it) }
                        })
                .apply { record.localTrail?.let { put("localTrail", JSONArray(it)) } }
        }
        val payload = JSONObject().put("version", 2).put("records", JSONArray(rows)).toString()
        val bytes = JSONObject().put("payload", payload).put("sha256", digest(payload))
            .toString().toByteArray(Charsets.UTF_8)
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
            val stat = try { Os.lstat(location.path + suffix) }
            catch (error: android.system.ErrnoException) {
                if (error.errno == OsConstants.ENOENT) continue else throw error
            }
            check(OsConstants.S_ISREG(stat.st_mode) && stat.st_nlink == 1L &&
                stat.st_size in 0..MAX_BYTES.toLong()) { "Invalid recovery storage" }
        }
    }

    companion object {
        const val MAX_RECORDS = 16
        const val MAX_BYTES = 1024 * 1024
        private val lock = Any()
        private fun digest(text: String) = MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
        private fun overlaps(record: Record, root: Uri, connection: NativeSftpSync.Connection,
            remote: String, localTrail: List<String>?) =
            NativeSftpScope.overlaps(record.root, record.localTrail, record.connection, record.remoteRoot,
                root, localTrail, connection, remote)
        private fun validate(record: Record) {
            require(UUID.fromString(record.id).toString() == record.id)
            require(record.root.scheme == "content" && DocumentsContract.isTreeUri(record.root) &&
                !record.root.authority.isNullOrBlank() && record.root.query == null && record.root.fragment == null &&
                record.root.toString().length <= 8192)
            require(record.directory.isNotEmpty() && record.directory.length <= 8192)
            record.localTrail?.let { trail ->
                require(trail.size in 1..NativeSftpSync.MAX_DEPTH && trail.distinct().size == trail.size)
                trail.forEach { require(it.isNotEmpty() && it.length <= 8192) }
                require(trail.first() == DocumentsContract.getTreeDocumentId(record.root) &&
                    trail.last() == record.directory)
            }
            require(record.identity.matches(Regex("[a-f0-9]{64}")))
            require(record.connection.id > 0 && record.connection.host.isNotBlank() &&
                record.connection.host.length <= 256 && record.connection.port in 1..65535 &&
                record.connection.name.length <= 256 && record.connection.user.length <= 256)
            NativeSftpSync.requireSafeRemotePath(record.remoteRoot)
            require(record.createdAt > 0 && record.paths.size in 1..NativeSftpSync.MAX_ENTRIES &&
                record.paths.distinct().size == record.paths.size)
            record.paths.forEach { path ->
                require(path.length <= 4096)
                val parts = path.split('/')
                require(parts.size <= NativeSftpSync.MAX_DEPTH)
                parts.forEach(WorkspaceFileImports::requireName)
            }
        }
    }
}
