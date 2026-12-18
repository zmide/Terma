package com.zmide.terma

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Rect
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.PointerIcon
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.ViewConfiguration
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs

/** Software canvas on a dedicated thread. A bitmap is never mutated while it is being drawn. */
@android.annotation.SuppressLint("ViewConstructor") // Compose supplies a required session; this view cannot be inflated from XML.
internal class RdpDesktopView(context: Context, private val session: NativeRdpSession,
    private val onZoomChanged: (Float) -> Unit = {}) :
    SurfaceView(context), SurfaceHolder.Callback {
    internal val viewport = RdpViewport()
    private var rendering: AtomicBoolean? = null
    private var worker: Thread? = null
    private var pressed = false
    private var lastX = 0
    private var lastY = 0
    private var mouseButtons = 0
    private val keyboard = RdpHardwareInput(session::input)
    private var touchPending = false
    private var touchX = 0f
    private var touchY = 0f
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val gestures = RemoteViewportGestures(context, viewport, ::releasePointer, ::publishZoom)
    @Volatile private var publishedZoom = 1f

    init {
        holder.addCallback(this)
        contentDescription = context.getString(R.string.rdp_desktop)
        isFocusable = true
        isFocusableInTouchMode = true
        pointerIcon = PointerIcon.getSystemIcon(context, PointerIcon.TYPE_NULL)
    }
    override fun surfaceCreated(holder: SurfaceHolder) {
        if (worker?.isAlive == true) { session.stop(); return }
        val active = AtomicBoolean(true)
        rendering = active
        worker = Thread({ render(active) }, "terma-rdp-display").apply { start() }
    }
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
    override fun surfaceDestroyed(holder: SurfaceHolder) {
        releaseInput()
        rendering?.set(false)
        worker?.join(1500)
        if (worker?.isAlive == true) session.stop() else worker = null
        rendering = null
        viewport.clear()
    }
    private fun render(active: AtomicBoolean) {
        var bitmap: Bitmap? = null
        var generation = 0L
        val paint = Paint(Paint.FILTER_BITMAP_FLAG)
        try {
            while (active.get()) {
                val info = session.frameInfo()
                if (info[0] > 0 && info[1] > 0) {
                    val width = info[0].toInt()
                    val height = info[1].toInt()
                    if (bitmap?.width != width || bitmap.height != height) {
                        bitmap?.recycle()
                        bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                        generation = 0
                    }
                    val updated = session.readFrame(bitmap, generation)
                    if (updated > 0) generation = updated
                    if (updated == -1L) { Thread.sleep(33); continue }
                } else {
                    bitmap?.recycle()
                    bitmap = null
                    generation = 0
                    viewport.clear()
                }
                val canvas = holder.lockCanvas()
                if (canvas != null) try {
                    canvas.drawColor(Color.BLACK)
                    val image = bitmap
                    if (image != null && generation > 0) {
                        val view = viewport.layout(canvas.width, canvas.height, image.width, image.height)
                        if (view != null) canvas.drawBitmap(image, null, RectF(view.left, view.top,
                            view.left + image.width * view.scale, view.top + image.height * view.scale), paint)
                        publishZoom()
                    }
                } finally { holder.unlockCanvasAndPost(canvas) }
                Thread.sleep(33)
            }
        } catch (_: OutOfMemoryError) {
            session.stop()
        } catch (_: Exception) {
            // Rendering failure closes this connection; no stale desktop or input is reused.
            session.stop()
        } finally {
            bitmap?.recycle()
            viewport.clear()
        }
    }
    override fun performClick(): Boolean { super.performClick(); return true }
    private fun releasePointer() {
        if (pressed) session.input(intArrayOf(2, 1, lastX, lastY))
        pressed = false
        touchPending = false
        updateMouseButtons(0)
    }
    private fun releaseInput() { releasePointer(); gestures.reset(); keyboard.release() }
    private fun publishZoom() {
        val zoom = viewport.snapshot()?.zoom ?: 1f
        if (zoom != publishedZoom) { publishedZoom = zoom; post { onZoomChanged(zoom) } }
    }
    fun zoomBy(factor: Float) {
        releasePointer()
        val view = viewport.snapshot() ?: return
        viewport.transform(factor, view.canvasWidth / 2f, view.canvasHeight / 2f)
        publishZoom()
    }
    fun fit() { releasePointer(); viewport.reset(); publishZoom() }
    fun command(command: RdpKeyCommand): Boolean {
        // Tool actions must not inherit a physical modifier or a dragging pointer.
        releaseInput()
        return session.command(command)
    }
    private fun updateMouseButtons(next: Int) {
        for ((androidButton, remoteButton) in mouseButtonMap) {
            if ((next xor mouseButtons) and androidButton != 0)
                session.input(intArrayOf(if (next and androidButton != 0) 1 else 2,
                    remoteButton, lastX, lastY))
        }
        mouseButtons = next
    }
    private fun mousePosition(localX: Float, localY: Float): Boolean {
        val view = viewport.snapshot() ?: return false
        val x = (localX - view.left) / view.scale
        val y = (localY - view.top) / view.scale
        if (!x.isFinite() || !y.isFinite()) return false
        val inside = x >= 0 && y >= 0 && x < view.width && y < view.height
        if (!inside && mouseButtons == 0) return false
        lastX = x.toInt().coerceIn(0, view.width - 1)
        lastY = y.toInt().coerceIn(0, view.height - 1)
        return true
    }
    /** Compose owns wheel dispatch; AndroidView interop can consume generic scroll events. */
    fun scroll(localX: Float, localY: Float, delta: Float): Boolean {
        if (!delta.isFinite() || !mousePosition(localX, localY)) return false
        val rotation = (delta.coerceIn(-1f, 1f) * 120).toInt()
        return rotation == 0 || session.input(intArrayOf(3, rotation, lastX, lastY))
    }
    private fun mouse(event: MotionEvent): Boolean {
        if (!mousePosition(event.x, event.y)) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_BUTTON_PRESS -> {
                requestFocus()
                parent?.requestDisallowInterceptTouchEvent(true)
                updateMouseButtons(event.buttonState and supportedMouseButtons)
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_BUTTON_RELEASE ->
                updateMouseButtons(event.buttonState and supportedMouseButtons)
            MotionEvent.ACTION_MOVE, MotionEvent.ACTION_HOVER_ENTER, MotionEvent.ACTION_HOVER_MOVE ->
                session.input(intArrayOf(0, 0, lastX, lastY))
            MotionEvent.ACTION_CANCEL -> releasePointer()
            else -> return false
        }
        return true
    }
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.isFromSource(InputDevice.SOURCE_MOUSE)) return mouse(event)
        if (gestures.consume(event)) return true
        val view = viewport.snapshot() ?: return false
        val remoteX = (event.x - view.left) / view.scale
        val remoteY = (event.y - view.top) / view.scale
        if (!remoteX.isFinite() || !remoteY.isFinite()) return false
        val x = remoteX.toInt()
        val y = remoteY.toInt()
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            if (remoteX < 0 || remoteY < 0 || x !in 0 until view.width || y !in 0 until view.height) return false
            requestFocus()
            parent?.requestDisallowInterceptTouchEvent(true)
            lastX = x; lastY = y
            touchX = event.x; touchY = event.y
            touchPending = true
            return true
        }
        if (!pressed && !touchPending) return false
        if (event.actionMasked == MotionEvent.ACTION_MOVE && touchPending) {
            if (abs(event.x - touchX) < touchSlop && abs(event.y - touchY) < touchSlop) return true
            pressed = session.input(intArrayOf(0, 0, lastX, lastY, 1, 1, lastX, lastY))
            touchPending = false
        }
        lastX = x.coerceIn(0, view.width - 1); lastY = y.coerceIn(0, view.height - 1)
        when (event.actionMasked) {
            MotionEvent.ACTION_MOVE -> session.input(intArrayOf(0, 0, lastX, lastY))
            MotionEvent.ACTION_UP -> {
                if (touchPending) session.input(intArrayOf(0, 0, lastX, lastY,
                    1, 1, lastX, lastY, 2, 1, lastX, lastY))
                releasePointer()
                performClick()
            }
            MotionEvent.ACTION_CANCEL -> releasePointer()
        }
        return true
    }
    override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
        if (!hasWindowFocus) releaseInput()
        super.onWindowFocusChanged(hasWindowFocus)
    }
    override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        if (!gainFocus) releaseInput()
        super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
    }
    override fun onGenericMotionEvent(event: MotionEvent): Boolean =
        if (event.isFromSource(InputDevice.SOURCE_MOUSE) && mouse(event)) true else super.onGenericMotionEvent(event)

    override fun onHoverEvent(event: MotionEvent): Boolean =
        if (event.isFromSource(InputDevice.SOURCE_MOUSE) && mouse(event)) true else super.onHoverEvent(event)

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean =
        keyboard.key(event) || super.onKeyDown(keyCode, event)
    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean =
        keyboard.key(event) || super.onKeyUp(keyCode, event)

    private companion object {
        const val supportedMouseButtons = MotionEvent.BUTTON_PRIMARY or MotionEvent.BUTTON_SECONDARY or MotionEvent.BUTTON_TERTIARY
        val mouseButtonMap = listOf(MotionEvent.BUTTON_PRIMARY to 1,
            MotionEvent.BUTTON_SECONDARY to 2, MotionEvent.BUTTON_TERTIARY to 3)
    }
}
