package com.zmide.terma

import android.view.Surface

/** Loaded only by the private X11 process, never by the Node/application process. */
internal object X11NativeEngine {
    init { System.loadLibrary("terma-x11-runtime") }
    external fun start(library: String, directory: String, width: Int, height: Int): Int
    external fun await(): IntArray
    external fun surface(surface: Surface?): Int
    external fun grant(mode: Int): ByteArray?
    external fun revoke(id: Long): Int
    external fun input(type: Int, code: Int, value: Int, x: Int, y: Int): Int
}
