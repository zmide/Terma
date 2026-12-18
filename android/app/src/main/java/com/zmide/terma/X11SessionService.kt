package com.zmide.terma

import android.app.ActivityManager
import android.app.Service
import android.content.Intent
import android.content.Context
import android.os.Binder
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.Process
import android.view.Surface
import java.io.File
import java.util.UUID

/**
 * One native server per disposable process. No Intent payload, path, command or network target.
 * The main-process session owner cleans its known cache directory after Binder death.
 */
open class X11SessionService : Service() {
    private val lock = Any()
    private var started = false
    private var stopping = false
    private var owner: IBinder? = null
    private val ownerDied = IBinder.DeathRecipient { terminate() }

    override fun onCreate() {
        super.onCreate()
        val process = getSystemService(ActivityManager::class.java).runningAppProcesses
            .firstOrNull { it.pid == Process.myPid() }?.processName
        check(process == "$packageName:x11") { "X11 must not share the application process" }
    }

    private fun terminate() {
        synchronized(lock) {
            if (stopping) return
            stopping = true
            owner?.unlinkToDeath(ownerDied, 0)
            owner = null
        }
        // Native libraries own process-global workers; unbind/rebind cannot safely reset them.
        Handler(Looper.getMainLooper()).post { Process.killProcess(Process.myPid()) }
    }

    protected open fun enginePackage(): Context = this

    protected open fun engineLibrary(source: Context): File =
        File(source.applicationInfo.nativeLibraryDir, "libterma-x11-engine.so")

    private fun start(id: String, client: IBinder, geometry: X11Geometry, reply: Parcel) {
        require(UUID.fromString(id).toString() == id)
        check(!started && !stopping)
        started = true
        try {
            client.linkToDeath(ownerDied, 0)
            owner = client
            val source = enginePackage()
            val library = engineLibrary(source)
            check(library.isFile && library.canonicalFile == library.absoluteFile) { "X11_UNAVAILABLE" }
            val root = X11KeyboardAssets.extract(this, source.assets, File(cacheDir, "x11-$id"))
            val metadata = X11EngineHost().start(root,
                { X11NativeEngine.start(library.absolutePath, it, geometry.width, geometry.height) },
                { X11NativeEngine.await() })
            check(metadata.contentEquals(geometry.metadata()))
            reply.writeNoException()
            reply.writeInt(Process.myPid())
            reply.writeInt(Process.myUid())
            reply.writeIntArray(metadata)
        } catch (error: Throwable) {
            terminate()
            throw error
        }
    }

    private val endpoint = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (Binder.getCallingUid() != Process.myUid()) throw SecurityException("Private X11 session")
            if (code == IBinder.INTERFACE_TRANSACTION) { reply?.writeString(DESCRIPTOR); return true }
            if (code !in START..REVOKE) return false
            require(flags and IBinder.FLAG_ONEWAY == 0 && reply != null)
            data.enforceInterface(DESCRIPTOR)
            synchronized(lock) {
                if (code == START) {
                    require(data.dataAvail() in 8..168)
                    val id = requireNotNull(data.readString())
                    val client = requireNotNull(data.readStrongBinder())
                    // Legacy internal callers retain the original X11 size.
                    val geometry = when (data.dataAvail()) {
                        0 -> X11Geometry()
                        8 -> X11Geometry(data.readInt(), data.readInt())
                        else -> throw IllegalArgumentException("X11_GEOMETRY")
                    }
                    require(data.dataAvail() == 0)
                    start(id, client, geometry, reply)
                    return true
                }
                check(started && !stopping)
                when (code) {
                    SURFACE -> {
                        require(data.dataAvail() in 4..1024)
                        val present = data.readInt()
                        require(present in 0..1)
                        val surface = if (present == 1) Surface.CREATOR.createFromParcel(data) else null
                        try {
                            require(data.dataAvail() == 0 && (surface == null || surface.isValid))
                            reply.writeNoException()
                            reply.writeInt(X11NativeEngine.surface(surface))
                        } finally { surface?.release() }
                    }
                    GRANT -> {
                        require(data.dataAvail() == 4)
                        val mode = data.readInt()
                        require(mode in 0..1)
                        val bytes = checkNotNull(X11NativeEngine.grant(mode))
                        try { reply.writeNoException(); reply.writeByteArray(bytes) }
                        finally { bytes.fill(0) }
                    }
                    INPUT -> {
                        require(data.dataAvail() == 20)
                        val type = data.readInt(); val key = data.readInt(); val value = data.readInt()
                        val x = data.readInt(); val y = data.readInt()
                        reply.writeNoException()
                        reply.writeInt(X11NativeEngine.input(type, key, value, x, y))
                    }
                    REVOKE -> {
                        require(data.dataAvail() == 8)
                        val id = data.readLong()
                        require(id in 1..0xffffffffL)
                        reply.writeNoException()
                        reply.writeInt(X11NativeEngine.revoke(id))
                    }
                    STOP -> {
                        require(data.dataAvail() == 0)
                        reply.writeNoException()
                        terminate()
                    }
                }
            }
            return true
        }
    }

    override fun onBind(intent: Intent?): IBinder = endpoint
    override fun onUnbind(intent: Intent?): Boolean { terminate(); return false }
    override fun onDestroy() { terminate(); super.onDestroy() }

    companion object {
        const val DESCRIPTOR = "com.zmide.terma.X11Session"
        const val START = IBinder.FIRST_CALL_TRANSACTION
        const val SURFACE = START + 1
        const val GRANT = START + 2
        const val INPUT = START + 3
        const val STOP = START + 4
        const val REVOKE = START + 5
    }
}
