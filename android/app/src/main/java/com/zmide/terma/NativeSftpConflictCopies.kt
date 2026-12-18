package com.zmide.terma

/** Complete source branches are kept under a new directory, including unchanged descendants. */
internal object NativeSftpConflictCopies {
    private val directoryPattern = Regex("Terma-conflicts-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")
    fun isCopyDirectory(name: String) = directoryPattern.matches(name)

    fun candidates(plan: NativeSftpSync.Plan, upload: Boolean): List<NativeSftpSync.Action> {
        if ((upload && plan.mode == NativeSftpSync.Mode.DOWNLOAD) ||
            (!upload && plan.mode == NativeSftpSync.Mode.UPLOAD)) return emptyList()
        val source = if (upload) plan.localEntries else plan.remoteEntries
        val destination = if (upload) plan.remoteEntries else plan.localEntries
        if (source.size > NativeSftpSync.MAX_ENTRIES || destination.size > NativeSftpSync.MAX_ENTRIES)
            return emptyList()
        val names = plan.actions.filter { (if (upload) it.local else it.remote) != null }
            .map { it.relative.substringBefore('/') }.filter { it in destination }.toSet()
        return names.flatMap { name ->
            val branch = source.filterKeys { it == name || it.startsWith("$name/") }
            val root = branch[name] ?: return@flatMap emptyList()
            if ((!root.directory && branch.size != 1) || branch.any { (path, node) ->
                    (!node.directory && (node.size == null || node.modifiedAtSeconds == null)) ||
                        path.split('/').dropLast(1).indices.any { index ->
                            branch[path.split('/').take(index + 1).joinToString("/")]?.directory != true
                        }
                }) return@flatMap emptyList()
            branch.map { (relative, node) ->
                NativeSftpSync.Action(relative,
                    if (upload) NativeSftpSync.ActionType.UPLOAD else NativeSftpSync.ActionType.DOWNLOAD,
                    NativeSftpSync.Reason.DIRECTION, if (upload) node else null, if (upload) null else node)
            }
        }.sortedWith(compareBy<NativeSftpSync.Action> { it.relative.count { char -> char == '/' } }.thenBy { it.relative })
    }
}
