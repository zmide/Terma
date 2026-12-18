package com.zmide.terma

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/** Owns one task created through this authenticated session, never a supplied task ID. */
internal class NativeSftpTask(private val session: RuntimeSession, private val resources: NativeTransferResources) {
    var id: String? = null
        private set

    fun create(path: String, body: JSONObject, expected: Int): JSONObject {
        check(id == null)
        return json(path, "POST", body, expected).also { response ->
            id = response.getString("id").also {
                require(it.matches(Regex("[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")))
            }
        }
    }

    fun status(): JSONObject {
        val request = session.request("/api/sftp/jobs")
        resources.track(request)
        try {
            check(request.responseCode == 200)
            val rows = JSONArray(request.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val result = StringBuilder()
                val buffer = CharArray(2048)
                while (true) {
                    val count = reader.read(buffer)
                    if (count < 0) break
                    check(result.length + count <= 2 * 1024 * 1024)
                    result.append(buffer, 0, count)
                }
                result.toString()
            })
            require(rows.length() <= 10000)
            val matches = (0 until rows.length()).map { rows.getJSONObject(it) }.filter { it.optString("id") == id }
            check(matches.size == 1) { "SFTP task disappeared" }
            return matches.single()
        } finally { resources.disconnect(request) }
    }

    /** Separate bounded requests remain usable after the transfer was cancelled. */
    fun cleanup(): Boolean {
        val currentId = id ?: return true
        return try {
            json("/api/sftp/jobs/$currentId/cancel", "POST", JSONObject(), 200, cleanup = true)
            json("/api/sftp/jobs/$currentId", "DELETE", null, 200, cleanup = true)
            id = null
            true
        } catch (_: Exception) {
            Log.w("TermaTransfers", "Could not remove a temporary SFTP task")
            false
        }
    }

    private fun json(path: String, method: String, body: JSONObject?, expected: Int, cleanup: Boolean = false): JSONObject {
        val request = session.request(path)
        if (!cleanup) resources.track(request)
        try {
            if (cleanup) { request.connectTimeout = 2000; request.readTimeout = 2000 }
            request.requestMethod = method
            if (body != null) {
                request.doOutput = true
                request.setRequestProperty("Content-Type", "application/json")
                request.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            check(request.responseCode == expected) { "SFTP task request failed" }
            return NativeWorkspaceFiles.json(request)
        } finally { if (cleanup) request.disconnect() else resources.disconnect(request) }
    }
}
