package com.zmide.terma

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** Foreground, in-memory previews. Only explicit read/copy actions access Android's clipboard. */
internal class RdpClipboardState(context: Context, private val session: NativeRdpSession) {
    private val clipboard = context.getSystemService(ClipboardManager::class.java)
    var phone by mutableStateOf<String?>(null); private set
    var remote by mutableStateOf<String?>(null); private set
    var ready by mutableStateOf(false); private set
    var available by mutableStateOf(false); private set
    var pending by mutableStateOf(false); private set
    var disabled by mutableStateOf(false); private set
    var message by mutableStateOf(R.string.rdp_clipboard_hint); private set
    private var phoneDeadline = 0L
    private var remoteDeadline = 0L
    private var offerDeadline = 0L

    fun update() {
        val status = session.clipboardStatus()
        ready = status[0] != 0
        available = status[1] != 0
        pending = status[2] != 0
        disabled = status[4] != 0
        if (!ready) { phone = null; remote = null }
        if (disabled) message = R.string.rdp_clipboard_receive_disabled
        if (status[3] != 0) {
            val chars = session.clipboardTake()
            if (chars != null) try {
                remote = String(chars)
                remoteDeadline = SystemClock.elapsedRealtime() + 30_000
                message = R.string.rdp_clipboard_review
            } finally { chars.fill('\u0000') }
        }
        val now = SystemClock.elapsedRealtime()
        if ((phone != null && now >= phoneDeadline) || (remote != null && now >= remoteDeadline)
            || (offerDeadline != 0L && now >= offerDeadline)) {
            if (now >= phoneDeadline) phone = null
            if (now >= remoteDeadline) remote = null
            if (now >= offerDeadline) offerDeadline = 0
            message = R.string.rdp_clipboard_expired
        }
    }

    fun readPhone() {
        phone = null
        if (!ready) return
        try {
            val clip = clipboard.primaryClip
            val item = if (clip?.itemCount == 1
                && clip.description.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN)) clip.getItemAt(0) else null
            // Never coerce a URI, Intent, HTML or provider into text or load external content.
            val text = item?.takeIf { it.uri == null && it.intent == null }?.text
            if (text == null || text.length > 32767) {
                message = R.string.rdp_clipboard_invalid
                return
            }
            phone = text.toString()
            phoneDeadline = SystemClock.elapsedRealtime() + 30_000
            message = R.string.rdp_clipboard_phone_review
        } catch (_: SecurityException) { message = R.string.rdp_clipboard_os_failed }
        catch (_: IllegalStateException) { message = R.string.rdp_clipboard_os_failed }
    }

    fun send() {
        update()
        val text = phone ?: return
        phone = null
        val accepted = session.clipboardSend(text.toCharArray())
        message = if (accepted) R.string.rdp_clipboard_offered else R.string.rdp_clipboard_invalid
        offerDeadline = if (accepted) SystemClock.elapsedRealtime() + 30_000 else 0
    }

    fun request() {
        update()
        if (!ready || disabled || pending || remote != null) return
        if (session.clipboardRequest()) {
            pending = true
            message = R.string.rdp_clipboard_waiting
        } else message = R.string.rdp_clipboard_unavailable
    }

    fun copyToPhone() {
        update()
        val text = remote ?: return
        try {
            val clip = ClipData.newPlainText("Terma RDP", text)
            clip.description.extras = PersistableBundle().apply {
                // The literal also works on supported API levels before the named API 33 constant.
                putBoolean("android.content.extra.IS_SENSITIVE", true)
            }
            clipboard.setPrimaryClip(clip)
            remote = null
            message = R.string.rdp_clipboard_copied
        } catch (_: SecurityException) { message = R.string.rdp_clipboard_os_failed }
        catch (_: IllegalStateException) { message = R.string.rdp_clipboard_os_failed }
    }

    fun clear() {
        phone = null; remote = null; offerDeadline = 0
        session.clipboardCancel()
        update()
        message = if (disabled) R.string.rdp_clipboard_receive_disabled else R.string.rdp_clipboard_hint
    }
}
