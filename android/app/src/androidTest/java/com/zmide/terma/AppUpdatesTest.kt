package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

class AppUpdatesTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private fun rejected(file: File) {
        try { verifyUpdatePackage(context, file); fail("An untrusted update was accepted") }
        catch (_: IllegalStateException) { }
    }

    @Test fun sameVersionAndOtherPackagesAreRejected() {
        rejected(File(context.applicationInfo.sourceDir))
        rejected(File(instrumentation.context.applicationInfo.sourceDir))
        val corrupt = File.createTempFile("invalid-update-", ".apk", context.cacheDir)
        try { corrupt.writeText("Not an APK"); rejected(corrupt) }
        finally { assertTrue(corrupt.delete()) }
    }

    @Test fun newerSignedPackageAcceptedButDifferentSignerRejected() {
        val directory = InstrumentationRegistry.getArguments().getString("updateFixtureDir")
        assumeTrue("Optional signed APK fixture is prepared by the host check", directory != null)
        verifyUpdatePackage(context, File(directory!!, "trusted.apk"))
        rejected(File(directory, "untrusted.apk"))
    }
}
