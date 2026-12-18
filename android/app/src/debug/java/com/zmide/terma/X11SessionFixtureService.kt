package com.zmide.terma

import android.content.Context
import android.content.pm.PackageManager

/** Exercises the real service using the signature-checked instrumentation engine. */
class X11SessionFixtureService : X11SessionService() {
    override fun enginePackage(): Context {
        val fixtures = "$packageName.test"
        check(packageManager.checkSignatures(packageName, fixtures) == PackageManager.SIGNATURE_MATCH)
        return createPackageContext(fixtures, 0)
    }
}

/** Deliberately missing engine; tests the real startup failure/ownership rollback. */
class X11MissingEngineFixtureService : X11SessionService() {
    override fun engineLibrary(source: Context): java.io.File =
        java.io.File(source.applicationInfo.nativeLibraryDir, "missing-terma-x11-engine.so")
}
