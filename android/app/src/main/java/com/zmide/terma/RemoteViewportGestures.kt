package com.zmide.terma

import android.content.Context
import android.view.InputDevice
import android.view.MotionEvent
import android.view.ScaleGestureDetector

/** Shared local two-finger navigation. Remaining fingers never become a remote drag. */
internal class RemoteViewportGestures(context: Context, private val viewport: RdpViewport,
    private val releasePointer: () -> Unit, private val changed: () -> Unit) {
    private var transforming = false
    private var focusX = 0f
    private var focusY = 0f
    private val scaler = ScaleGestureDetector(context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                viewport.transform(detector.scaleFactor, focusX, focusY,
                    detector.focusX - focusX, detector.focusY - focusY)
                changed()
                return true
            }
        }).apply { isQuickScaleEnabled = false; isStylusScaleEnabled = false }

    fun reset() { transforming = false }

    fun consume(event: MotionEvent): Boolean {
        if (!event.isFromSource(InputDevice.SOURCE_TOUCHSCREEN)) return false
        if (event.pointerCount >= 2 && !transforming) {
            releasePointer()
            transforming = true
            focusX = (event.getX(0) + event.getX(1)) / 2
            focusY = (event.getY(0) + event.getY(1)) / 2
        }
        scaler.onTouchEvent(event)
        if (!transforming) return false
        if (event.actionMasked == MotionEvent.ACTION_MOVE && event.pointerCount >= 2) {
            val x = (event.getX(0) + event.getX(1)) / 2
            val y = (event.getY(0) + event.getY(1)) / 2
            if (!scaler.isInProgress) {
                viewport.transform(1f, x, y, x - focusX, y - focusY)
                changed()
            }
            focusX = x; focusY = y
        }
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL)
            transforming = false
        return true
    }
}
