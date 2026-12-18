package com.zmide.terma

import org.json.JSONObject

/** Uses the same authenticated loopback session as the APK; no test-only server route. */
internal class RdpTestApi(private val session: RuntimeSession) {
    fun call(path: String, method: String, body: JSONObject? = null,
        origin: String = session.origin): Pair<Int, JSONObject> {
        val connection = session.request(path)
        try {
            connection.requestMethod = method
            connection.setRequestProperty("Origin", origin)
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = connection.responseCode
            val result = (if (code < 400) connection.inputStream else connection.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            return code to if (result.isEmpty()) JSONObject() else JSONObject(result)
        } finally { connection.disconnect() }
    }
}
