package com.zmide.terma

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri

/** The target URI is shared only by a user-selected notification action. */
internal class NativeDownloadNotifications(private val app: Context, private val id: Int,
    private val target: Uri, private val mime: String) {
    private val notifications = app.getSystemService(NotificationManager::class.java)
    init {
        notifications.createNotificationChannel(NotificationChannel(CHANNEL,
            app.getString(R.string.download_channel), NotificationManager.IMPORTANCE_LOW))
    }

    fun show(message: Int, running: Boolean = false, complete: Boolean = false) {
        val builder = Notification.Builder(app, CHANNEL).setSmallIcon(R.drawable.ic_service)
            .setContentTitle(app.getString(R.string.app_name)).setContentText(app.getString(message))
            .setOngoing(running).setAutoCancel(complete)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        if (running) {
            builder.setProgress(0, 0, true)
            val stop = PendingIntent.getBroadcast(app, id, Intent(app, DownloadCancelReceiver::class.java)
                .setAction(NativeDownloads.CANCEL).putExtra(NativeDownloads.TRANSFER_ID, id), flags)
            builder.addAction(Notification.Action.Builder(null, app.getString(R.string.folder_stop), stop).build())
        }
        if (complete) {
            val open = Intent(Intent.ACTION_VIEW).setDataAndType(target, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            val share = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, target)
                .apply { clipData = ClipData.newRawUri("Terma", target) }
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            builder.setContentIntent(PendingIntent.getActivity(app, id * 2, open, flags))
            builder.addAction(Notification.Action.Builder(null, app.getString(R.string.share_file),
                PendingIntent.getActivity(app, id * 2 + 1,
                    Intent.createChooser(share, app.getString(R.string.share_file))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags)).build())
        }
        notifications.notify(id, builder.build())
    }

    companion object { const val CHANNEL = "terma_downloads" }
}
