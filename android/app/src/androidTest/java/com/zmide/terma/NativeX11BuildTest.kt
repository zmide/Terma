package com.zmide.terma

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test

/** Linker compatibility only; it deliberately does not initialize upstream JNI or start listeners. */
internal object X11BuildFixture {
    init {
        val context = InstrumentationRegistry.getInstrumentation().context
        System.load(File(context.applicationInfo.nativeLibraryDir, "libterma-x11-probe.so").absolutePath)
    }
    external fun probe(library: String): String
}

class NativeX11BuildTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    @Test fun auditedEngineLoadsInMainButProtocolProbesRemainTestOnly() {
        val directory = instrumentation.context.applicationInfo.nativeLibraryDir
        val engine = File(directory, "libXlorie.so")
        assertTrue("Prepare the pinned X11 fixture first", engine.isFile)
        repeat(3) { assertEquals("Android linker rejected the pinned engine", "", X11BuildFixture.probe(engine.absolutePath)) }
        val privateEngine = File(directory, "libterma-x11-engine.so")
        assertTrue("Build the private production engine first", privateEngine.isFile)
        repeat(3) { assertEquals("Production ABI rejected", "", X11ProcessProbe.probeProduction(privateEngine.absolutePath)) }
        val production = File(instrumentation.targetContext.applicationInfo.nativeLibraryDir)
        assertFalse("An unaudited X11 engine must not enter the production APK", File(production, engine.name).exists())
        assertFalse(File(production, "libterma-x11-probe.so").exists())
        assertTrue(File(production, privateEngine.name).isFile)
        assertEquals("", X11ProcessProbe.probeProduction(File(production, privateEngine.name).absolutePath))
    }

    @Test fun rejectedLoadDoesNotBreakTheNextProbeAndSourcesAreRecorded() {
        val directory = instrumentation.context.applicationInfo.nativeLibraryDir
        assertTrue(X11BuildFixture.probe(File(directory, "missing-x11.so").absolutePath).isNotBlank())
        assertEquals("", X11BuildFixture.probe(File(directory, "libXlorie.so").absolutePath))
        val assets = instrumentation.context.assets
        val manifest = assets.open("x11-licenses/source-manifest.json").bufferedReader().use { it.readText() }
        assertTrue(manifest.contains("1a7f6db789323674bcc80e989601d304bb490001"))
        val license = assets.open("x11-licenses/termux-x11/LICENSE").bufferedReader().use { it.readText() }
        assertTrue(license.contains("GNU GENERAL PUBLIC LICENSE"))
        assertTrue(license.contains("Version 3, 29 June 2007"))
    }
}
