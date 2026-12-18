package com.zmide.terma

/** One immutable screen size shared by private IPC, rendering and input. */
internal data class X11Geometry(val width: Int = 1280, val height: Int = 1024) {
    init {
        require(width in 640..8192 && height in 480..8192 &&
            width.toLong() * height <= 16_777_216) { "X11_GEOMETRY" }
    }
    val aspect: Float get() = width.toFloat() / height
    fun metadata() = intArrayOf(0, width, height, 8, 255)
}
