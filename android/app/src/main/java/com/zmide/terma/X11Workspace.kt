package com.zmide.terma

import android.content.Context
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first

/** Native foreground owner. No Web request can start a display, supply a path or install a host. */
internal class X11Workspace(context: Context) : AutoCloseable {
    private val context = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val mutableSession = MutableStateFlow<NativeX11Session?>(null)
    val session = mutableSession.asStateFlow()
    private var workspace: RuntimeSession? = null
    private var disposed = false

    @Synchronized fun access(value: RuntimeSession?) {
        if (workspace !== value) stop()
        workspace = if (disposed) null else value
    }
    @Synchronized fun open(): Boolean {
        if (disposed || workspace == null) return false
        mutableSession.value?.let { current ->
            if (current.state.value.stage != NativeX11Session.Stage.STOPPED &&
                current.state.value.stage != NativeX11Session.Stage.FAILED) return true
            // SSH lease release or native death can finish without the page's Stop action.
            // Only an explicit open replaces that finished owner; never retry in the background.
            stop()
        }
        val opened = NativeX11Session(context)
        mutableSession.value = opened
        opened.start()
        scope.launch {
            try {
                val state = opened.state.first {
                    it.stage == NativeX11Session.Stage.READY || it.stage == NativeX11Session.Stage.FAILED ||
                        it.stage == NativeX11Session.Stage.STOPPED
                }
                synchronized(this@X11Workspace) {
                    if (state.stage == NativeX11Session.Stage.READY && !disposed && workspace != null &&
                        mutableSession.value === opened) NodeX11Authorization.install(opened)
                    else opened.close()
                }
                opened.awaitClosed()
            } catch (_: IllegalStateException) {
                // A simultaneous private owner or a closing session cannot become a Web host.
                opened.close()
            } finally { NodeX11Authorization.remove(opened); opened.close() }
        }
        return true
    }
    @Synchronized fun stop() {
        val previous = mutableSession.value
        mutableSession.value = null
        if (previous != null) { NodeX11Authorization.remove(previous); previous.close() }
    }
    @Synchronized override fun close() {
        disposed = true
        workspace = null
        stop()
        scope.cancel()
    }
}
