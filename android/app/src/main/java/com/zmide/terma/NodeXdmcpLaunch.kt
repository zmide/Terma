package com.zmide.terma

import android.app.Application
import android.content.Context
import android.os.SystemClock
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import org.json.JSONObject

/** Private native confirmation and exclusive display owner. It never opens SSH or a network listener. */
internal object NodeXdmcpLaunch {
    enum class Phase(val code: Int) { CONFIRM(0), AUTHENTICATING(1), STARTING(2), READY(3), RUNNING(4), CLOSED(5) }
    enum class Result { STOPPED, ENDED, FAILED, TIMEOUT, BACKGROUND }
    data class State(val phase: Phase, val result: Result = Result.STOPPED)
    data class Target(val profileId: Int, val name: String, val host: String, val port: Int,
        val sshId: Int, val sshName: String, val sshHost: String, val sshPort: Int, val username: String,
        val geometry: X11Geometry, val windowMode: String)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var owner: Any? = null
    private var foreground = false
    private var workspace = false
    private var context: Application? = null
    private val mutableCurrent = MutableStateFlow<Launch?>(null)
    val current = mutableCurrent.asStateFlow()

    class Launch internal constructor(val target: Target) {
        internal val id = UUID.randomUUID().toString()
        private var deadline = SystemClock.elapsedRealtime() + 60_000
        private var expiration: Job? = null
        private val mutableState = MutableStateFlow(State(Phase.CONFIRM))
        val state = mutableState.asStateFlow()
        private val mutableDisplay = MutableStateFlow<NativeX11Session?>(null)
        val display = mutableDisplay.asStateFlow()

        internal fun phase() = mutableState.value.phase
        internal fun expired() = phase() !in setOf(Phase.RUNNING, Phase.CLOSED) &&
            SystemClock.elapsedRealtime() >= deadline
        private fun transition(phase: Phase, timeout: Long) {
            deadline = SystemClock.elapsedRealtime() + timeout
            mutableState.value = State(phase)
            armExpiration(timeout)
        }
        fun confirm(): Boolean = synchronized(NodeXdmcpLaunch) {
            if (!valid(this) || phase() != Phase.CONFIRM) return false
            transition(Phase.AUTHENTICATING, 120_000)
            true
        }
        internal fun prepare(): Boolean {
            if (!valid(this) || phase() != Phase.AUTHENTICATING || !NativeX11Session.idle()) return false
            val session = NativeX11Session(checkNotNull(context), geometry = target.geometry)
            mutableDisplay.value = session
            transition(Phase.STARTING, 25_000)
            session.start()
            scope.launch {
                try {
                    val state = withTimeout(25_000) { session.state.first {
                        it.stage == NativeX11Session.Stage.READY || it.stage == NativeX11Session.Stage.FAILED ||
                            it.stage == NativeX11Session.Stage.STOPPED
                    } }
                    synchronized(NodeXdmcpLaunch) {
                        if (valid(this@Launch) && phase() == Phase.STARTING &&
                            state.stage == NativeX11Session.Stage.READY) {
                            NodeX11Authorization.install(session, id)
                            transition(Phase.READY, 30_000)
                        } else close(Result.FAILED)
                    }
                    session.awaitClosed()
                } catch (_: Exception) {
                    synchronized(NodeXdmcpLaunch) { close(Result.FAILED) }
                } finally {
                    synchronized(NodeXdmcpLaunch) {
                        NodeX11Authorization.remove(session)
                        session.close()
                        if (phase() != Phase.CLOSED) close(Result.ENDED)
                    }
                }
            }
            return true
        }
        internal fun connected(): Boolean {
            if (!valid(this) || phase() != Phase.READY || mutableDisplay.value?.active() != true) return false
            expiration?.cancel(); expiration = null
            mutableState.value = State(Phase.RUNNING)
            return true
        }
        fun close(result: Result = Result.STOPPED): Unit = synchronized(NodeXdmcpLaunch) {
            if (phase() == Phase.CLOSED) return
            expiration?.cancel(); expiration = null
            mutableState.value = State(Phase.CLOSED, result)
            mutableDisplay.value?.let { NodeX11Authorization.remove(it); it.close() }
        }
        internal fun armExpiration(timeout: Long = 60_000) {
            expiration?.cancel()
            expiration = scope.launch {
                delay(timeout)
                synchronized(NodeXdmcpLaunch) { if (expired()) close(Result.TIMEOUT) }
            }
        }
    }

    private fun valid(launch: Launch): Boolean {
        if (launch.expired()) launch.close(Result.TIMEOUT)
        return mutableCurrent.value === launch && foreground && workspace && launch.phase() != Phase.CLOSED
    }
    @Synchronized fun foreground(activity: Any, active: Boolean) {
        if (active) {
            if (owner !== activity) clear()
            owner = activity; foreground = true
        } else if (owner === activity) {
            foreground = false; workspace = false
            mutableCurrent.value?.close(Result.BACKGROUND)
        }
    }
    @Synchronized fun workspace(activity: Any, application: Context, available: Boolean) {
        if (owner !== activity) return
        context = application.applicationContext as Application
        workspace = available && foreground
        if (!workspace) mutableCurrent.value?.close(Result.BACKGROUND)
    }
    @Synchronized fun detach(activity: Any) {
        if (owner !== activity) return
        dispose(); owner = null; context = null
    }
    @Synchronized fun dispose() {
        foreground = false; workspace = false
        clear()
    }
    private fun clear() {
        mutableCurrent.value?.let { it.close(); NativeRemoteLaunchOwnership.release(it) }
        mutableCurrent.value = null
    }
    @Synchronized fun dismiss(launch: Launch) {
        launch.close()
        if (mutableCurrent.value === launch) { mutableCurrent.value = null; NativeRemoteLaunchOwnership.release(launch) }
    }
    @Synchronized fun request(source: String): String {
        if (!foreground || !workspace || context == null) return "foreground"
        if (mutableCurrent.value != null || !NativeX11Session.idle()) return "busy"
        return try {
            require(source.length <= 4096)
            val value = JSONObject(source)
            require(value.keys().asSequence().toSet() == setOf("profileId", "name", "host", "port",
                "sshId", "sshName", "sshHost", "sshPort", "username", "width", "height", "windowMode"))
            fun text(key: String, maximum: Int): String {
                val text = value.get(key) as? String ?: error("XDMCP_INVALID")
                require(text.toByteArray(Charsets.UTF_8).size <= maximum &&
                    text.none { it == '\u0000' || it == '\r' || it == '\n' })
                return text
            }
            fun integer(key: String) = (value.get(key) as? Int)?.also { require(it > 0) }
                ?: error("XDMCP_INVALID")
            val target = Target(integer("profileId"), text("name", 1024), text("host", 253), integer("port"),
                integer("sshId"), text("sshName", 1024), text("sshHost", 253), integer("sshPort"), text("username", 1024),
                X11Geometry(integer("width"), integer("height")), text("windowMode", 16))
            require(target.host.isNotEmpty() && target.host.none { it.isWhitespace() || it in "/\\?#@[]" }
                && target.host.equals(target.sshHost, ignoreCase = true)
                && target.port <= 65535 && target.sshPort <= 65535 &&
                target.windowMode in setOf("resizable", "fixed", "fullscreen"))
            val launch = Launch(target)
            if (!NativeRemoteLaunchOwnership.acquire(launch)) return "busy"
            mutableCurrent.value = launch
            launch.armExpiration()
            launch.id
        } catch (_: Exception) { "invalid" }
    }
    @Synchronized fun status(id: String): Int {
        val launch = mutableCurrent.value?.takeIf { it.id == id } ?: return -1
        valid(launch)
        return launch.phase().code
    }
    @Synchronized fun prepare(id: String) = mutableCurrent.value?.takeIf { it.id == id }?.prepare() == true
    @Synchronized fun connected(id: String) = mutableCurrent.value?.takeIf { it.id == id }?.connected() == true
    @Synchronized fun finish(id: String, result: Int) {
        require(result in 0..3)
        mutableCurrent.value?.takeIf { it.id == id }?.close(Result.entries[result])
    }
}
