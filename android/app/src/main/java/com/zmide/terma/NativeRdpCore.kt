package com.zmide.terma

/** Private native client, never exported as a JavaScript bridge or Android component. */
internal object NativeRdpCore {
    init { System.loadLibrary("terma-rdp") }
    external fun validDimensions(width: Int, height: Int): Boolean
    external fun create(host: ByteArray, port: Int, username: ByteArray, password: ByteArray,
        domain: ByteArray, width: Int, height: Int, adminSession: Boolean = false, clipboard: Boolean = true,
        audioMode: Int = 0, dynamicDisplay: Boolean = false): Long
    /** Blocking worker entry. Must never run on the main thread. */
    external fun run(id: Long)
    external fun snapshot(id: Long): String
    /** Width, height and monotonically increasing frame identity; zero size after disconnect. */
    external fun frameInfo(id: Long): LongArray
    /** Copy an opaque RGBA frame: 0 unchanged, -1 geometry changed, positive frame identity. */
    external fun readFrame(id: Long, target: android.graphics.Bitmap, after: Long): Long
    /** Bounded [kind, value, x, y] batches, consumed only by the connection worker. */
    external fun input(id: Long, events: IntArray): Boolean
    external fun displayStatus(id: Long): Int
    external fun resize(id: Long, width: Int, height: Int): Boolean
    external fun confirm(id: Long, fingerprint: String, accept: Boolean): Boolean
    external fun stop(id: Long)
    /** Ready, remote Unicode text available, request pending, result pending, receive disabled. */
    external fun clipboardStatus(id: Long): IntArray
    external fun clipboardSend(id: Long, text: CharArray): Boolean
    external fun clipboardRequest(id: Long): Boolean
    external fun clipboardTake(id: Long): CharArray?
    external fun clipboardCancel(id: Long)
    /** False while a stopped connection still owns native resources. */
    external fun release(id: Long): Boolean
}
