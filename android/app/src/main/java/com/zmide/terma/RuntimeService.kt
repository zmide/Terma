package com.zmide.terma

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.Process
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

sealed interface RuntimeState {
    data object Starting : RuntimeState
    data class Ready(val session: RuntimeSession) : RuntimeState
    data object Failed : RuntimeState
}

/** Keeps user-started sessions alive while another app or the file picker is in front. */
class RuntimeService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var launching = false
    private var refreshing = false
    private var stopping = false

    override fun onCreate() {
        super.onCreate()
        val notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.service_channel), NotificationManager.IMPORTANCE_LOW)
        )
        startForeground(1, notification(R.string.service_starting))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            if (!stopping) {
                stopping = true
                scope.launch {
                    // Give app-owned copy tasks a bounded opportunity to remove
                    // incomplete files before deliberately ending the process.
                    val cleanup = scope.launch(Dispatchers.IO) {
                        coroutineScope {
                            launch { NativeDownloads.cancelAndWait() }
                            launch { WorkspaceFileExports.cancelAndWait() }
                            launch { WorkspaceFileImports.cancelAndWait() }
                            launch { NativeSftpCopies.cancelAndWait() }
                            launch { NativeSftpScheduleController.stopAndWait() }
                        }
                    }
                    withTimeoutOrNull(5000) { cleanup.join() }
                    cleanup.cancel()
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                    // Node can only be initialized once in one process.
                    Process.killProcess(Process.myPid())
                }
            }
            return START_NOT_STICKY
        }
        if (!launching) {
            launching = true
            scope.launch {
                mutableState.value = try {
                    RuntimeState.Ready(withContext(Dispatchers.IO) { RuntimeSession.connect(applicationContext) })
                } catch (error: Exception) {
                    if (error is kotlinx.coroutines.CancellationException) throw error
                    if (error is InterruptedException) Thread.currentThread().interrupt()
                    RuntimeState.Failed
                }
                val message = if (mutableState.value is RuntimeState.Ready) R.string.service_ready else R.string.start_failed
                getSystemService(NotificationManager::class.java).notify(1, notification(message))
                if (mutableState.value is RuntimeState.Ready) {
                    NativeSftpScheduleController.start(applicationContext, scope) {
                        (mutableState.value as? RuntimeState.Ready)?.session
                    }
                }
                while (isActive && mutableState.value is RuntimeState.Ready) {
                    delay(60000)
                    refreshSession()
                }
            }
        }
        if (intent?.action == ACTION_REFRESH) scope.launch { refreshSession() }
        return START_STICKY
    }

    private suspend fun refreshSession() {
        val current = (mutableState.value as? RuntimeState.Ready)?.session ?: return
        if (refreshing) return
        refreshing = true
        try { mutableState.value = RuntimeState.Ready(withContext(Dispatchers.IO) { current.refresh() }) }
        catch (error: Exception) {
            if (error is kotlinx.coroutines.CancellationException) throw error
            mutableState.value = RuntimeState.Failed
            getSystemService(NotificationManager::class.java).notify(1, notification(R.string.start_failed))
        } finally { refreshing = false }
    }

    private fun notification(message: Int): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, RuntimeService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_service)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(message))
            .setContentIntent(open).setOngoing(true)
            .addAction(Notification.Action.Builder(null, getString(R.string.exit_app), stop).build())
            .build()
    }

    override fun onBind(intent: Intent?): IBinder? = null
    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        const val ACTION_STOP = "com.zmide.terma.STOP"
        const val ACTION_REFRESH = "com.zmide.terma.REFRESH"
        private const val CHANNEL = "terma_runtime"
        private val mutableState = MutableStateFlow<RuntimeState>(RuntimeState.Starting)
        val state = mutableState.asStateFlow()
    }
}
