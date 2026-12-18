package com.zmide.terma

import android.net.Uri

/** Opaque provider IDs cannot prove ancestry across independently granted trees. */
internal object NativeSftpScope {
    fun overlaps(firstRoot: Uri, firstTrail: List<String>?, firstConnection: NativeSftpSync.Connection,
        firstRemote: String, secondRoot: Uri, secondTrail: List<String>?,
        secondConnection: NativeSftpSync.Connection, secondRemote: String): Boolean {
        fun prefix(left: List<String>, right: List<String>) =
            left.size <= right.size && right.take(left.size) == left
        val local = firstRoot.authority == secondRoot.authority &&
            (firstRoot != secondRoot || firstTrail == null || secondTrail == null ||
                prefix(firstTrail, secondTrail) || prefix(secondTrail, firstTrail))
        fun ancestor(left: String, right: String) =
            left == "/" || left == right || right.startsWith("$left/")
        val host = firstConnection.host.equals(secondConnection.host, ignoreCase = true) &&
            firstConnection.port == secondConnection.port
        return local || host && (ancestor(firstRemote, secondRemote) || ancestor(secondRemote, firstRemote))
    }
}
