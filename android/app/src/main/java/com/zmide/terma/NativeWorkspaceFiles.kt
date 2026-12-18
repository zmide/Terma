package com.zmide.terma

import android.net.Uri
import org.json.JSONObject
import java.net.HttpURLConnection

/** The same authenticated virtual workspace used by the shared file manager. */
internal object NativeWorkspaceFiles {
    data class Entry(val path: String, val name: String, val directory: Boolean, val size: Long)
    data class Listing(val entries: List<Entry>, val page: Int, val pages: Int)

    fun root(session: RuntimeSession, track: (HttpURLConnection) -> Unit = {}): String {
        val request = session.request("/api/server-files")
        track(request)
        try {
            check(request.responseCode == 200)
            val entries = json(request).getJSONArray("entries")
            val roots = (0 until entries.length()).map { entries.getJSONObject(it) }
                .filter { it.optString("root_kind") == "workspace" }
            check(roots.size == 1)
            return roots.single().getString("path").also { require(it.matches(Regex("/[a-f0-9]{16}"))) }
        } finally { request.disconnect() }
    }

    fun list(session: RuntimeSession, directory: String, page: Int = 1,
        track: (HttpURLConnection) -> Unit = {}): Listing {
        requirePath(directory)
        require(page in 1..10000)
        val url = Uri.Builder().path("/api/server-files").appendQueryParameter("path", directory)
            .appendQueryParameter("page_size", "100").appendQueryParameter("page", page.toString()).build().toString()
        val request = session.request(url)
        track(request)
        try {
            check(request.responseCode == 200)
            val body = json(request, 1024 * 1024)
            val rows = body.getJSONArray("entries")
            require(rows.length() <= 100)
            val entries = (0 until rows.length()).map { index ->
                val row = rows.getJSONObject(index)
                val name = row.getString("name")
                WorkspaceFileImports.requireName(name)
                val path = row.getString("path")
                require(path == "$directory/$name")
                val type = row.getString("type")
                require(type in listOf("file", "dir"))
                Entry(path, name, type == "dir", row.getLong("size").also { require(it >= 0) })
            }
            return Listing(entries, body.getInt("page"), body.getInt("total_pages").coerceAtLeast(1))
        } finally { request.disconnect() }
    }

    fun requirePath(path: String) {
        val segments = path.split('/')
        require(segments.size in 2..34 && segments[0].isEmpty() && segments[1].matches(Regex("[a-f0-9]{16}")))
        segments.drop(2).forEach(WorkspaceFileImports::requireName)
    }

    fun json(request: HttpURLConnection, limit: Int = 65536): JSONObject {
        val text = request.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
            val output = StringBuilder()
            val buffer = CharArray(2048)
            while (true) {
                val count = reader.read(buffer)
                if (count < 0) break
                check(output.length + count <= limit)
                output.append(buffer, 0, count)
            }
            output.toString()
        }
        return JSONObject(text)
    }
}
