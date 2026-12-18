package com.zmide.terma

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** Native-only credentials. Never published to JavaScript or an Intent. */
data class RuntimeSession(val origin: String, val cookie: String, private val authenticatedAt: Long = android.os.SystemClock.elapsedRealtime()) {
    internal fun request(path: String): HttpURLConnection {
        require(path.startsWith("/api/") && android.net.Uri.parse(path).fragment == null)
        val uri = android.net.Uri.parse(origin + path)
        require(owns(uri))
        return (URL(uri.toString()).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 15000
            readTimeout = 60000
            setRequestProperty("Cookie", cookie.substringBefore(';'))
            setRequestProperty("Origin", origin)
        }
    }

    fun refresh(): RuntimeSession {
        check(NodeRuntime.failure() == null) { "Local runtime exited" }
        if (android.os.SystemClock.elapsedRealtime() - authenticatedAt >= REFRESH_AFTER) {
            return authenticate(android.net.Uri.parse(origin).port)
        }
        val connection = URL("$origin/api/startup-status").openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5000
            connection.readTimeout = 5000
            connection.setRequestProperty("Cookie", cookie.substringBefore(';'))
            if (connection.responseCode == 401) return authenticate(android.net.Uri.parse(origin).port)
            check(connection.responseCode == 200) { "Local runtime is unavailable" }
            connection.inputStream.close()
            return this
        } finally {
            connection.disconnect()
        }
    }
    fun owns(uri: android.net.Uri): Boolean =
        uri.scheme == "http" && uri.host == "127.0.0.1" &&
            uri.port == android.net.Uri.parse(origin).port && uri.userInfo == null

    companion object {
        const val REFRESH_AFTER = 6L * 60 * 60 * 1000
        fun connect(context: Context): RuntimeSession {
            NodeRuntime.start(context)
            val portFile = File(context.filesDir, "terma-node-port")
            repeat(600) {
                NodeRuntime.failure()?.let { throw IllegalStateException(it) }
                check(!File(context.filesDir, "runtime-error").exists()) { "Local runtime failed" }
                val port = if (portFile.isFile) portFile.readText().trim().toIntOrNull() else null
                if (port != null && port in 1..65535) return authenticate(port)
                Thread.sleep(100)
            }
            error("Local runtime did not become ready")
        }

        private fun authenticate(port: Int): RuntimeSession {
            val origin = "http://127.0.0.1:$port"
            val connection = URL("$origin/api/auth/login").openConnection() as HttpURLConnection
            try {
                connection.connectTimeout = 5000
                connection.readTimeout = 5000
                connection.instanceFollowRedirects = false
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setRequestProperty("Origin", origin)
                val payload = JSONObject().put("password", NodeRuntime.token()).toString()
                connection.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
                check(connection.responseCode == 200) { "Local authentication failed" }
                return RuntimeSession(origin, checkNotNull(connection.getHeaderField("Set-Cookie")))
            } finally {
                connection.disconnect()
            }
        }
    }
}
