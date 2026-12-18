package com.zmide.terma

import android.view.InputDevice
import android.view.MotionEvent
import kotlin.math.roundToInt

/** Android pointer events translated into the existing bounded X11 input protocol. */
internal class X11PointerInput(private val send: (Int, Int, Int, Int, Int) -> Boolean) {
    private val held = linkedSetOf<Int>()
    private var touch = false

    fun release() {
        for (button in held.toList().asReversed()) send(2, button, 0, 0, 0)
        held.clear()
        touch = false
    }

    private fun buttons(next: Set<Int>): Boolean {
        for (button in held.toList().asReversed()) if (button !in next) {
            if (!send(2, button, 0, 0, 0)) { release(); return false }
            held.remove(button)
        }
        for (button in next) if (button !in held) {
            if (!send(2, button, 1, 0, 0)) { release(); return false }
            held.add(button)
        }
        return true
    }

    fun event(event: MotionEvent, viewport: RdpViewport.Snapshot?): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_CANCEL) { release(); return true }
        if (viewport == null || !event.x.isFinite() || !event.y.isFinite()) {
            release()
            return false
        }
        if (event.pointerCount != 1) { release(); return true }
        val mouse = event.isFromSource(InputDevice.SOURCE_MOUSE)
        if (!mouse && !event.isFromSource(InputDevice.SOURCE_TOUCHSCREEN) &&
            !event.isFromSource(InputDevice.SOURCE_STYLUS)) return false
        val remoteX = (event.x - viewport.left) / viewport.scale
        val remoteY = (event.y - viewport.top) / viewport.scale
        if (!remoteX.isFinite() || !remoteY.isFinite()) { release(); return false }
        val inside = remoteX >= 0 && remoteY >= 0 && remoteX < viewport.width && remoteY < viewport.height
        if (!inside && held.isEmpty()) return false
        val x = remoteX.toInt().coerceIn(0, viewport.width - 1)
        val y = remoteY.toInt().coerceIn(0, viewport.height - 1)
        fun move() = send(1, 0, 0, x, y)
        if (mouse) {
            if (touch) release()
            return when (event.actionMasked) {
                MotionEvent.ACTION_SCROLL -> {
                    val horizontal = event.getAxisValue(MotionEvent.AXIS_HSCROLL)
                    val vertical = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
                    if (!horizontal.isFinite() || !vertical.isFinite()) return false
                    // Android vertical-positive is up; the engine's scroll valuator is down.
                    // Preserve fractional detents and bound each event to eight detents.
                    val dx = (horizontal.coerceIn(-8f, 8f) * 120).roundToInt()
                    val dy = (-vertical.coerceIn(-8f, 8f) * 120).roundToInt()
                    if (dx == 0 && dy == 0) false
                    else (move() && send(4, 0, 0, dx, dy)).also { if (!it) release() }
                }
                MotionEvent.ACTION_DOWN, MotionEvent.ACTION_BUTTON_PRESS,
                MotionEvent.ACTION_UP, MotionEvent.ACTION_BUTTON_RELEASE -> {
                    if (!move()) { release(); false } else buttons(mouseButtons.filter {
                        event.buttonState and it.first != 0
                    }.mapTo(linkedSetOf()) { it.second })
                }
                MotionEvent.ACTION_MOVE, MotionEvent.ACTION_HOVER_ENTER, MotionEvent.ACTION_HOVER_MOVE ->
                    move().also { if (!it) release() }
                else -> false
            }
        }
        return when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                release()
                if (!move() || !buttons(setOf(1))) false else { touch = true; true }
            }
            MotionEvent.ACTION_MOVE -> if (!touch) false else move().also { if (!it) release() }
            MotionEvent.ACTION_UP -> if (!touch) false else {
                val moved = move()
                val released = buttons(emptySet())
                touch = false
                moved && released
            }
            else -> false
        }
    }

    private companion object {
        // X button order is left/middle/right; RDP's right/middle codes differ.
        val mouseButtons = listOf(MotionEvent.BUTTON_PRIMARY to 1,
            MotionEvent.BUTTON_SECONDARY to 3, MotionEvent.BUTTON_TERTIARY to 2)
    }
}
