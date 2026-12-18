package com.zmide.terma

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper

internal enum class RdpAudioMode(val wire: Int) {
    OFF(0), LOCAL(1), REMOTE(2);
    companion object {
        fun parse(value: String): RdpAudioMode = entries.firstOrNull { it.name.lowercase() == value }
            ?: throw IllegalArgumentException("RDP_INVALID")
    }
}

/** Output focus only; never changes phone volume or requests microphone access. */
internal class RdpAudioFocus(context: Context, onLoss: () -> Unit) : AutoCloseable {
    private val manager = context.getSystemService(AudioManager::class.java)
    private var closed = false
    private var granted = false
    private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
        .setAcceptsDelayedFocusGain(false)
        .setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener({ change ->
            if (!closed && change != AudioManager.AUDIOFOCUS_GAIN) onLoss()
        }, Handler(Looper.getMainLooper())).build()

    fun acquire(): Boolean {
        check(!closed)
        granted = manager?.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        return granted
    }
    override fun close() {
        if (closed) return
        closed = true
        if (granted) manager?.abandonAudioFocusRequest(request)
        granted = false
    }
}
