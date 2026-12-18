package com.zmide.terma

import android.system.Os
import android.system.OsConstants
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import org.junit.Assert.*
import org.junit.Test

/** Asset ownership and rollback checks; the real compiler/process suite reuses this loader. */
class NativeX11AssetsTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private fun root() = File(context.cacheDir, "x11-${UUID.randomUUID()}")
    private fun rejected(action: () -> Unit) {
        try { action(); fail("Unsafe asset operation must be rejected") }
        catch (_: Exception) { /* Owned contents are asserted by each caller. */ }
    }

    @Test fun signedCopiesHaveIndependentPrivateOwnership() {
        val first = root(); val second = root()
        try {
            for (directory in arrayOf(first, second)) {
                assertSame(directory, X11KeyboardAssets.extract(context, instrumentation.context.assets, directory))
                assertEquals(448, Os.lstat(directory.absolutePath).st_mode and 511)
                val layout = File(directory, "symbols/us")
                assertTrue(layout.isFile && layout.length() > 1024)
                assertEquals(384, Os.lstat(layout.absolutePath).st_mode and 511)
                assertEquals(Os.getuid(), Os.lstat(layout.absolutePath).st_uid)
                assertTrue(OsConstants.S_ISREG(Os.lstat(layout.absolutePath).st_mode))
            }
            assertTrue(first.deleteRecursively())
            assertTrue(File(second, "symbols/us").isFile)
        } finally {
            for (directory in arrayOf(first, second)) if (directory.exists()) check(directory.deleteRecursively())
        }
    }

    @Test fun cleanupRejectsChildLinksAndPreservesOtherCacheContents() {
        val directory = root(); val target = root()
        check(directory.mkdir() && target.mkdir())
        val sentinel = File(target, "keep.txt").apply { writeText("preserve") }
        val linked = File(directory, "linked")
        try {
            Os.symlink(target.absolutePath, linked.absolutePath)
            rejected { X11KeyboardAssets.remove(context, directory) }
            assertEquals("preserve", sentinel.readText())
            assertTrue(linked.delete())
            X11KeyboardAssets.remove(context, directory)
            assertFalse(directory.exists())
            assertEquals("preserve", sentinel.readText())
        } finally {
            if (linked.exists()) check(linked.delete())
            if (directory.exists()) check(directory.deleteRecursively())
            check(target.deleteRecursively())
        }
    }

    @Test fun existingDirectoryIsNeverChangedOrRemoved() {
        val directory = root()
        check(directory.mkdir())
        val sentinel = File(directory, "keep.txt").apply { writeText("preserve") }
        try {
            rejected { X11KeyboardAssets.extract(context, instrumentation.context.assets, directory) }
            assertEquals("preserve", sentinel.readText())
            assertEquals(listOf("keep.txt"), directory.list()!!.toList())
        } finally { check(directory.deleteRecursively()) }
    }

    @Test fun wrongOwnerLinkedRootAndMissingAssetsFailWithoutResidue() {
        val outside = File(instrumentation.context.cacheDir, "x11-${UUID.randomUUID()}")
        val inside = root(); val linked = root(); val target = root()
        check(target.mkdir())
        val sentinel = File(target, "keep.txt").apply { writeText("preserve") }
        try {
            rejected { X11KeyboardAssets.extract(context, instrumentation.context.assets, outside) }
            assertFalse(outside.exists())
            Os.symlink(target.absolutePath, linked.absolutePath)
            rejected { X11KeyboardAssets.extract(context, instrumentation.context.assets, linked) }
            assertEquals("preserve", sentinel.readText())
            assertTrue(linked.delete())
            // A fresh empty manager genuinely omits keyboard assets. Instrumented package contexts
            // can inherit the target assets and cannot model an absent bundle anymore.
            android.content.res.AssetManager::class.java.getDeclaredConstructor().newInstance().use { absent ->
                rejected { X11KeyboardAssets.extract(context, absent, inside) }
            }
            assertFalse(inside.exists())
            assertTrue(context.cacheDir.isDirectory)
        } finally {
            if (outside.exists()) check(outside.deleteRecursively())
            if (linked.exists()) check(linked.delete())
            if (target.exists()) check(target.deleteRecursively())
            if (inside.exists()) check(inside.deleteRecursively())
        }
    }
}
