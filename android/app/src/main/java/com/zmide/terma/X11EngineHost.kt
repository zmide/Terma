package com.zmide.terma

import android.os.Handler
import android.os.HandlerThread
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The native renderer needs a live Looper. Its owner must end the dedicated process. */
internal class X11EngineHost {
    private val thread = HandlerThread("x11-frames")

    fun start(root: File, initialize: (String) -> Int, await: () -> IntArray): IntArray {
        check(thread.state == Thread.State.NEW)
        thread.start()
        val completed = CountDownLatch(1)
        var result = -100
        var failure: Throwable? = null
        check(Handler(thread.looper).post {
            try { result = initialize(root.absolutePath) }
            catch (error: Throwable) { failure = error }
            finally { completed.countDown() }
        })
        check(completed.await(10, TimeUnit.SECONDS)) { "X11 startup thread did not respond" }
        failure?.let { throw it }
        check(result == 0) { "X11 native startup failed: $result" }
        return await()
    }
}
