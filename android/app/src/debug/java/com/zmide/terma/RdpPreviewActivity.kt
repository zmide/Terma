package com.zmide.terma

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme

/** Instrumentation host only. Not exported, absent from release, accepts no Intent credentials. */
class RdpPreviewActivity : ComponentActivity() {
    companion object { internal var supplied: NativeRdpSession? = null }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val session = supplied.also { supplied = null }
        if (session == null) { finish(); return }
        setContent {
            MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                RdpScreen(session, intent.getBooleanExtra("fullscreen", false)) { finish() }
            }
        }
    }
}
