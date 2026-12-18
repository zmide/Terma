package com.zmide.terma

import android.app.ActivityManager
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.Process
import android.view.Surface
import java.io.File

/** Debug-only private lifecycle and surface experiment. No web bridge. */
class X11ProcessFixtureService : Service() {
    private var production = false
    private var prepared = false
    private var compiled = false
    private var server: X11ServerFixture? = null

    override fun onCreate() {
        super.onCreate()
        check(BuildConfig.DEBUG)
        val name = getSystemService(ActivityManager::class.java).runningAppProcesses
            .firstOrNull { it.pid == Process.myPid() }?.processName
        check(name == "$packageName:x11_preflight") { "A native exit must not reach the application process" }
    }

    private fun loadProbe(): String {
        val fixtures = "$packageName.test"
        check(packageManager.checkSignatures(packageName, fixtures) == PackageManager.SIGNATURE_MATCH)
        val context = createPackageContext(fixtures, 0)
        val directory = File(context.applicationInfo.nativeLibraryDir)
        val engine = File(directory, if (production) "libterma-x11-engine.so" else "libXlorie.so")
        check(engine.isFile)
        if (!prepared) {
            System.load(File(directory, "libterma-x11-probe.so").absolutePath)
            prepared = true
        }
        return if (production) X11ProcessProbe.probeProduction(engine.absolutePath) else X11ProcessProbe.probe(engine.absolutePath)
    }

    private val endpoint = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (Binder.getCallingUid() != Process.myUid()) throw SecurityException("Private fixture")
            if (code == IBinder.INTERFACE_TRANSACTION) {
                reply?.writeString(DESCRIPTOR)
                return true
            }
            if (code !in LOAD..INPUT) return false
            data.enforceInterface(DESCRIPTOR)
            if (code == INPUT) {
                require(flags and IBinder.FLAG_ONEWAY == 0 && reply != null && data.dataAvail() == 20)
                val type = data.readInt(); val key = data.readInt(); val value = data.readInt()
                val x = data.readInt(); val y = data.readInt()
                synchronized(this@X11ProcessFixtureService) {
                    check(server != null)
                    reply.writeNoException()
                    reply.writeInt(X11ProcessProbe.input(type, key, value, x, y))
                }
                return true
            }
            if (code == GRANT) {
                require(flags and IBinder.FLAG_ONEWAY == 0 && reply != null && data.dataAvail() == 4)
                val mode = data.readInt()
                require(mode in 0..1)
                synchronized(this@X11ProcessFixtureService) {
                    check(server != null)
                    val bytes = checkNotNull(X11ProcessProbe.authorization(mode))
                    try { reply.writeNoException(); reply.writeByteArray(bytes) } finally { bytes.fill(0) }
                }
                return true
            }
            if (code == SURFACE) {
                require(flags and IBinder.FLAG_ONEWAY == 0 && reply != null &&
                    data.dataAvail() in 4..1024) { "Invalid surface request" }
                val present = data.readInt()
                require(present in 0..1)
                val surface = if (present == 1) Surface.CREATOR.createFromParcel(data) else null
                try {
                    require(data.dataAvail() == 0 && (surface == null || surface.isValid))
                    synchronized(this@X11ProcessFixtureService) {
                        check(server != null)
                        reply.writeNoException()
                        reply.writeInt(X11ProcessProbe.surface(surface))
                    }
                } finally { surface?.release() }
                return true
            }
            require(flags and IBinder.FLAG_ONEWAY == 0 && reply != null &&
                data.dataAvail() == if (code == COMPILE || code == CHECK_AUTH) 4 else 0) { "Invalid fixture request" }
            val variant = if (code == COMPILE || code == CHECK_AUTH) data.readInt() else -1
            synchronized(this@X11ProcessFixtureService) {
                if (code == TERMINATE) {
                    check(prepared)
                    X11ProcessProbe.terminate()
                    error("Native termination unexpectedly returned")
                }
                if (code == COMPILE) {
                    require(variant in 0..8)
                    check(prepared && !compiled)
                    compiled = true
                    val fixtures = "$packageName.test"
                    check(packageManager.checkSignatures(packageName, fixtures) == PackageManager.SIGNATURE_MATCH)
                    val (result, bytes) = X11KeymapFixture.compile(this@X11ProcessFixtureService,
                        createPackageContext(fixtures, 0), variant)
                    reply.writeNoException()
                    reply.writeInt(result)
                    reply.writeByteArray(bytes)
                    return true
                }
                if (code == CHECK_AUTH) {
                    require(variant in 0..6)
                    check(server != null)
                    reply.writeNoException()
                    reply.writeInt(X11ProcessProbe.checkAuthorization(variant))
                    return true
                }
                if (code == START || code == START_AUTH) {
                    check(prepared && !compiled && server == null)
                    compiled = true
                    val fixtures = "$packageName.test"
                    check(packageManager.checkSignatures(packageName, fixtures) == PackageManager.SIGNATURE_MATCH)
                    val fixture = X11ServerFixture()
                    server = fixture
                    val result = fixture.start(this@X11ProcessFixtureService,
                        createPackageContext(fixtures, 0), code == START_AUTH, production)
                    reply.writeNoException()
                    reply.writeIntArray(result)
                    return true
                }
                if (code == LOAD_PRODUCTION) { check(!prepared); production = true }
                val result = loadProbe()
                reply.writeNoException()
                reply.writeInt(Process.myPid())
                reply.writeInt(Process.myUid())
                reply.writeString(result)
            }
            return true
        }
    }

    override fun onBind(intent: Intent?): IBinder = endpoint

    override fun onDestroy() {
        if (server != null) X11ProcessProbe.terminate()
        super.onDestroy()
    }

    companion object {
        const val DESCRIPTOR = "com.zmide.terma.X11ProcessFixture"
        const val LOAD = IBinder.FIRST_CALL_TRANSACTION
        const val TERMINATE = IBinder.FIRST_CALL_TRANSACTION + 1
        const val COMPILE = IBinder.FIRST_CALL_TRANSACTION + 2
        const val START = IBinder.FIRST_CALL_TRANSACTION + 3
        const val START_AUTH = IBinder.FIRST_CALL_TRANSACTION + 4
        const val CHECK_AUTH = IBinder.FIRST_CALL_TRANSACTION + 5
        const val SURFACE = IBinder.FIRST_CALL_TRANSACTION + 6
        const val GRANT = IBinder.FIRST_CALL_TRANSACTION + 7
        const val LOAD_PRODUCTION = IBinder.FIRST_CALL_TRANSACTION + 8
        const val INPUT = IBinder.FIRST_CALL_TRANSACTION + 9
    }
}

internal object X11ProcessProbe {
    external fun probe(library: String): String
    external fun probeProduction(library: String): String
    external fun terminate()
    external fun compile(library: String, directory: String, variant: Int): Int
    external fun startServer(library: String, directory: String, authenticated: Boolean): Int
    external fun awaitServer(): IntArray
    external fun checkAuthorization(variant: Int): Int
    external fun surface(surface: Surface?): Int
    external fun authorization(mode: Int): ByteArray?
    external fun input(type: Int, code: Int, value: Int, x: Int, y: Int): Int
}
