package com.zmide.terma

import android.content.Context
import android.graphics.Color
import android.graphics.Rect
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.ViewConfiguration
import android.widget.FrameLayout
import kotlin.math.abs

/** Clipped native surface and input share the existing bounded remote viewport. */
@android.annotation.SuppressLint("ViewConstructor")
internal class X11DesktopView(context: Context, private val session: NativeX11Session,
    private val onZoomChanged: (Float) -> Unit = {}) :
    FrameLayout(context), SurfaceHolder.Callback {
    internal val viewport = RdpViewport()
    private val display = SurfaceView(context)
    private var attached = false
    private val pointer = X11PointerInput(::send)
    private val keyboard = X11HardwareInput { code -> send(3, abs(code), if (code > 0) 1 else 0) }
    private var pendingDown: MotionEvent? = null
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val gestures = RemoteViewportGestures(context, viewport, ::releasePointer, ::applyTransform)
    private var publishedZoom = 1f

    init {
        contentDescription = context.getString(R.string.x11_desktop)
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
        isFocusable = true
        isFocusableInTouchMode = true
        isClickable = true
        clipChildren = true
        clipToPadding = true
        setBackgroundColor(Color.BLACK)
        display.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        display.isFocusable = false
        display.pivotX = 0f
        display.pivotY = 0f
        display.holder.setFixedSize(session.geometry.width, session.geometry.height)
        display.holder.addCallback(this)
        addView(display, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    }
    private fun send(type: Int, code: Int, value: Int, x: Int = 0, y: Int = 0): Boolean {
        if (!attached || !session.active()) return false
        return try {
            val accepted = session.input(type, code, value, x, y) == 0
            if (!accepted) session.close()
            accepted
        } catch (_: Exception) { session.close(); false }
    }
    private fun clearPending() { pendingDown?.recycle(); pendingDown = null }
    private fun releasePointer() { clearPending(); pointer.release() }
    private fun releaseInput() { releasePointer(); gestures.reset(); keyboard.release() }
    private fun applyTransform() {
        val view = viewport.snapshot() ?: return
        if (width <= 0 || height <= 0) return
        display.scaleX = view.width * view.scale / width
        display.scaleY = view.height * view.scale / height
        display.translationX = view.left
        display.translationY = view.top
        if (view.zoom != publishedZoom) { publishedZoom = view.zoom; onZoomChanged(view.zoom) }
    }
    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        releasePointer()
        viewport.layout(w, h, session.geometry.width, session.geometry.height)
        applyTransform()
    }
    fun zoomBy(factor: Float) {
        releasePointer(); gestures.reset()
        val view = viewport.snapshot() ?: return
        viewport.transform(factor, view.canvasWidth / 2f, view.canvasHeight / 2f)
        applyTransform()
    }
    fun fit() { releasePointer(); gestures.reset(); viewport.reset(); applyTransform() }
    fun text(value: String): Boolean {
        releaseInput()
        return X11TextInput { point -> send(5, point, 0) }.text(value)
    }
    fun command(scanCodes: IntArray): Boolean { releasePointer(); return keyboard.command(scanCodes) }
    private fun attach(holder: SurfaceHolder) {
        if (!session.active()) return
        try { attached = session.surface(holder.surface) == 0; if (!attached) session.close() }
        catch (_: Exception) { attached = false; session.close() }
    }
    override fun surfaceCreated(holder: SurfaceHolder) = attach(holder)
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = attach(holder)
    override fun surfaceDestroyed(holder: SurfaceHolder) {
        releaseInput()
        if (attached && session.active()) try { if (session.surface(null) != 0) session.close() }
        catch (_: Exception) { session.close() }
        attached = false
    }
    override fun onDetachedFromWindow() {
        releaseInput(); viewport.clear()
        super.onDetachedFromWindow()
    }
    override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
        if (!hasWindowFocus) releaseInput()
        super.onWindowFocusChanged(hasWindowFocus)
    }
    override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
        if (!gainFocus) releaseInput()
        super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
    }
    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean =
        keyboard.key(event) || super.onKeyDown(keyCode, event)
    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean =
        keyboard.key(event) || super.onKeyUp(keyCode, event)
    override fun performClick(): Boolean { super.performClick(); return true }
    override fun onInterceptTouchEvent(event: MotionEvent) = true
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (!attached || !session.active()) { releasePointer(); return false }
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            requestFocus()
            parent?.requestDisallowInterceptTouchEvent(true)
        }
        if (gestures.consume(event)) return true
        // Delay a finger's first remote press until a drag or tap is known. Pinching must not click.
        if (event.isFromSource(InputDevice.SOURCE_TOUCHSCREEN) && event.pointerCount == 1) {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    clearPending()
                    pendingDown = MotionEvent.obtain(event)
                    return true
                }
                MotionEvent.ACTION_CANCEL -> clearPending()
                MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
                    val down = pendingDown
                    if (down != null) {
                        if (event.actionMasked == MotionEvent.ACTION_MOVE &&
                            abs(event.x - down.x) < touchSlop && abs(event.y - down.y) < touchSlop) return true
                        val accepted = pointer.event(down, viewport.snapshot())
                        clearPending()
                        if (!accepted) return false
                    }
                }
            }
        }
        val accepted = pointer.event(event, viewport.snapshot())
        if (accepted && event.actionMasked == MotionEvent.ACTION_UP &&
            !event.isFromSource(InputDevice.SOURCE_MOUSE)) performClick()
        return accepted
    }
    override fun onGenericMotionEvent(event: MotionEvent): Boolean =
        if (attached && session.active() && event.isFromSource(InputDevice.SOURCE_MOUSE) &&
            pointer.event(event, viewport.snapshot())) true else super.onGenericMotionEvent(event)
    override fun onHoverEvent(event: MotionEvent): Boolean =
        if (attached && session.active() && event.isFromSource(InputDevice.SOURCE_MOUSE) &&
            pointer.event(event, viewport.snapshot())) true else super.onHoverEvent(event)
}
