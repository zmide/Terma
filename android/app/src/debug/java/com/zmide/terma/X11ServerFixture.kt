package com.zmide.terma

import android.content.Context
import java.io.File

/** Owns the real Looper required by upstream Choreographer; lives only in the private process. */
internal class X11ServerFixture {
    private val host = X11EngineHost()

    fun start(context: Context, fixtures: Context, authenticated: Boolean, production: Boolean = false): IntArray {
        val root = X11KeymapFixture.materialize(context, fixtures)
        val library = File(fixtures.applicationInfo.nativeLibraryDir, if (production) "libterma-x11-engine.so" else "libXlorie.so")
        return host.start(root,
            { X11ProcessProbe.startServer(library.absolutePath, it, authenticated) },
            { X11ProcessProbe.awaitServer() })
    }
}
