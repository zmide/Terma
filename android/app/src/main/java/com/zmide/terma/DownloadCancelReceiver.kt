package com.zmide.terma

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.*

/** Only immutable, app-created notification intents can reach this private receiver. */
class DownloadCancelReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != NativeDownloads.CANCEL) return
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try { NativeDownloads.cancel(intent.getIntExtra(NativeDownloads.TRANSFER_ID, -1)) }
            finally { pending.finish() }
        }
    }
}
