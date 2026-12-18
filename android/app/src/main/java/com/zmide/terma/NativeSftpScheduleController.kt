package com.zmide.terma

import android.content.Context
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Runs only inside the user-started foreground runtime. No alarms, boot receiver or remote bridge. */
internal object NativeSftpScheduleController {
    data class Snapshot(val tasks: List<NativeSftpSchedules.Task> = emptyList(), val failed: Boolean = false)
    private data class Active(val task: NativeSftpSchedules.Task, val run: NativeSftpScheduleRunner.Run, val job: Deferred<Unit>)
    private val mutex = Mutex()
    private val mutableState = MutableStateFlow(Snapshot())
    val state = mutableState.asStateFlow()
    private var worker: Job? = null
    private var active: Active? = null

    suspend fun refresh(context: Context) = withContext(Dispatchers.IO) {
        mutex.withLock { publish(NativeSftpSchedules(context)) }
    }

    suspend fun add(context: Context, task: NativeSftpSchedules.Task) = withContext(Dispatchers.IO) {
        mutex.withLock {
            val store = NativeSftpSchedules(context)
            store.add(task)
            publish(store)
        }
    }

    suspend fun enable(context: Context, expected: NativeSftpSchedules.Task, enabled: Boolean) = withContext(Dispatchers.IO) {
        mutex.withLock {
            val store = NativeSftpSchedules(context)
            store.enable(expected, enabled, System.currentTimeMillis())
            if (!enabled) cancelActive(expected.id)
            publish(store)
        }
    }

    suspend fun remove(context: Context, expected: NativeSftpSchedules.Task) = withContext(Dispatchers.IO) {
        mutex.withLock {
            val store = NativeSftpSchedules(context)
            store.remove(expected)
            cancelActive(expected.id)
            publish(store)
        }
    }

    suspend fun edit(context: Context, expected: NativeSftpSchedules.Task, name: String, intervalMinutes: Int) =
        withContext(Dispatchers.IO) {
            mutex.withLock {
                val store = NativeSftpSchedules(context)
                store.edit(expected, name, intervalMinutes, System.currentTimeMillis())
                publish(store)
            }
        }

    suspend fun runOnce(context: Context, expected: NativeSftpSchedules.Task) = withContext(Dispatchers.IO) {
        mutex.withLock {
            val store = NativeSftpSchedules(context)
            store.runOnce(expected, System.currentTimeMillis())
            publish(store)
        }
    }

    @Synchronized
    fun start(context: Context, scope: CoroutineScope, session: () -> RuntimeSession?) {
        if (worker?.isCompleted == false) return
        val app = context.applicationContext
        worker = scope.launch(Dispatchers.IO) {
            val store = NativeSftpSchedules(app)
            var recovered = false
            while (isActive) {
                var waitMillis = 15000L
                try {
                    if (!recovered) mutex.withLock {
                        store.recoverInterrupted()
                        publish(store)
                        recovered = true
                    }
                    val current = session()
                    if (current != null && !NativeSftpCopies.state.value.active) runDue(app, store, current)
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    mutableState.value = mutableState.value.copy(failed = true)
                    // A storage/session read failure must not permanently kill the
                    // foreground worker; transfer failures still pause their task.
                    waitMillis = 60000L
                }
                delay(waitMillis)
            }
        }
    }

    private suspend fun runDue(context: Context, store: NativeSftpSchedules, session: RuntimeSession) = supervisorScope {
        val selected = mutex.withLock {
            val task = store.claimDue(System.currentTimeMillis()) ?: return@withLock null
            val run = NativeSftpScheduleRunner.Run()
            val copy = async(start = CoroutineStart.LAZY) {
                withTimeout(10 * 60 * 1000L) { NativeSftpScheduleRunner(context).execute(session, task, run) }
            }
            Active(task, run, copy).also { active = it; publish(store) }
        } ?: return@supervisorScope
        var success = false
        try {
            selected.job.start()
            selected.job.await()
            success = true
        } catch (error: Exception) {
            if (!currentCoroutineContext().isActive) throw error
            // Pausing cancels only this child; it must not terminate the foreground scheduler.
            selected.run.cancel()
        } finally {
            selected.run.cancel()
            selected.run.resources.close()
            withContext(NonCancellable + Dispatchers.IO) {
                mutex.withLock {
                    try {
                        store.finish(selected.task, success, System.currentTimeMillis())
                        publish(store)
                    } catch (_: Exception) { mutableState.value = Snapshot(failed = true) }
                    finally { if (active === selected) active = null }
                }
            }
        }
    }

    private fun cancelActive(id: String) {
        active?.takeIf { it.task.id == id }?.let { it.run.cancel(); it.job.cancel() }
    }

    private fun publish(store: NativeSftpSchedules) { mutableState.value = Snapshot(store.list()) }

    suspend fun stopAndWait() {
        val current = synchronized(this) { worker }
        current?.cancelAndJoin()
    }
}
