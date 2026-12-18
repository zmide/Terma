package com.zmide.terma

import android.os.Build
import android.os.Bundle
import android.graphics.PixelFormat
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.basic.TextButton
import top.yukonga.miuix.kmp.theme.MiuixTheme
import top.yukonga.miuix.kmp.theme.darkColorScheme
import top.yukonga.miuix.kmp.theme.lightColorScheme

/** Private window experiment. Only an in-process test can supply the already-authorized host. */
class X11PreviewActivity : ComponentActivity() {
    internal interface Host {
        fun surface(surface: Surface?): Boolean
        fun stop()
    }
    companion object {
        internal var supplied: Host? = null
        internal var suppliedSession: NativeX11Session? = null
    }
    private var product: NativeX11Session? = null
    private var showProduct by mutableStateOf(true)
    private var host: Host? = null
    private var status by mutableIntStateOf(R.string.x11_fixture_waiting)
    internal var desktop: SurfaceView? = null
        private set
    internal val stopped get() = host == null
    internal var backgroundColor = 0
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        product = suppliedSession.also { suppliedSession = null }
        if (product != null) {
            enableEdgeToEdge()
            val session = checkNotNull(product)
            setContent {
                MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                    if (showProduct) X11Screen(session, onWorkspace = { showProduct = false },
                        onStop = { session.close(); showProduct = false })
                    else Column(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.background).safeDrawingPadding()) {
                        TextButton("X11", onClick = { showProduct = true })
                    }
                }
            }
            return
        }
        host = supplied.also { supplied = null }
        if (host == null) { finish(); return }
        setContent {
            MiuixTheme(colors = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) {
                val background = MiuixTheme.colorScheme.background
                SideEffect { backgroundColor = background.toArgb() and 0xffffff }
                Column(Modifier.fillMaxSize().background(background)) {
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text("X11", modifier = Modifier.weight(1f))
                        Text(getString(status))
                        TextButton(text = getString(android.R.string.cancel), onClick = { finish() })
                    }
                    Spacer(Modifier.fillMaxWidth().height(1.dp).background(MiuixTheme.colorScheme.outline))
                    // Reuse the API 26-30 SurfaceView clipping boundary already required by RDP.
                    AndroidView(modifier = Modifier.fillMaxWidth().weight(1f)
                        .then(if (Build.VERSION.SDK_INT <= 30) Modifier.clipToBounds() else Modifier), factory = { context ->
                        SurfaceView(context).apply {
                            contentDescription = "X11"
                            holder.setFormat(PixelFormat.RGBX_8888)
                            holder.setFixedSize(640, 512)
                            holder.addCallback(object : SurfaceHolder.Callback {
                                override fun surfaceCreated(holder: SurfaceHolder) = Unit
                                override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
                                    updateSurface(holder.surface)
                                }
                                override fun surfaceDestroyed(holder: SurfaceHolder) { updateSurface(null) }
                            })
                            desktop = this
                        }
                    })
                }
            }
        }
    }
    private fun updateSurface(surface: Surface?) {
        val current = host ?: return
        status = if (current.surface(surface)) {
            if (surface == null) R.string.x11_fixture_waiting else R.string.x11_fixture_active
        } else R.string.x11_fixture_failed
    }
    override fun onStop() {
        product?.close()
        val current = host
        host = null
        if (current != null) try { current.surface(null) } finally { current.stop() }
        status = R.string.x11_fixture_stopped
        super.onStop()
    }
}
