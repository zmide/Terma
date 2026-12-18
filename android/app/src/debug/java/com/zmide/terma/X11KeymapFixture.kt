package com.zmide.terma

import android.content.Context
import java.io.File

/** Fixed, signed assets only; no page-supplied path, layout or command. */
internal object X11KeymapFixture {
    fun compile(context: Context, fixtures: Context, variant: Int): Pair<Int, ByteArray> {
        require(variant in 0..8)
        val root = materialize(context, fixtures)
        try {
            val library = File(fixtures.applicationInfo.nativeLibraryDir, "libXlorie.so")
            val result = X11ProcessProbe.compile(library.absolutePath, root.absolutePath, variant)
            val output = File(root, "result.xkm")
            if (result != 0) { check(!output.exists()); return result to ByteArray(0) }
            check(output.isFile && output.length() in 16..131072)
            return result to output.readBytes()
        } finally {
            check(root.deleteRecursively()) { "Fixture keymap cleanup failed" }
        }
    }

    fun materialize(context: Context, fixtures: Context): File =
        X11KeyboardAssets.extract(context, fixtures.assets, File(context.cacheDir, "x11-keymap-fixture"))
}
