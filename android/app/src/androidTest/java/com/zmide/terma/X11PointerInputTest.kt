package com.zmide.terma

import android.view.InputDevice
import android.view.MotionEvent
import org.junit.Assert.*
import org.junit.Test

class X11PointerInputTest {
    private fun event(action: Int, x: Float = 100f, y: Float = 50f,
        source: Int = InputDevice.SOURCE_TOUCHSCREEN, buttons: Int = 0, count: Int = 1, horizontal: Float = 0f, vertical: Float = 0f): MotionEvent {
        val properties = Array(count) { MotionEvent.PointerProperties().apply {
            id = it; toolType = if (source == InputDevice.SOURCE_MOUSE)
                MotionEvent.TOOL_TYPE_MOUSE else MotionEvent.TOOL_TYPE_FINGER
        } }
        val coordinates = Array(count) { MotionEvent.PointerCoords().apply {
            this.x = x; this.y = y
            setAxisValue(MotionEvent.AXIS_HSCROLL, horizontal)
            setAxisValue(MotionEvent.AXIS_VSCROLL, vertical)
        } }
        return MotionEvent.obtain(1, 2, action, count, properties, coordinates,
            0, buttons, 1f, 1f, 0, 0, source, 0)
    }
    private class Driver(private val reject: (List<Int>) -> Boolean = { false }) {
        val sent = mutableListOf<List<Int>>()
        val input = X11PointerInput { type, code, value, x, y ->
            val packet = listOf(type, code, value, x, y)
            sent.add(packet)
            !reject(packet)
        }
        fun send(event: MotionEvent, width: Int = 200, height: Int = 100): Boolean =
            send(event, RdpViewport().layout(width, height, 1280, 1024))
        fun send(event: MotionEvent, viewport: RdpViewport.Snapshot?): Boolean =
            try { input.event(event, viewport) } finally { event.recycle() }
        val buttons get() = sent.filter { it[0] == 2 }.map { it[1] * if (it[2] == 1) 1 else -1 }
    }
    @Test fun touchMapsCoordinatesAndClampsAnActiveDrag() {
        val driver = Driver()
        assertTrue(driver.send(event(MotionEvent.ACTION_DOWN)))
        assertTrue(driver.send(event(MotionEvent.ACTION_MOVE, 400f, -10f)))
        assertTrue(driver.send(event(MotionEvent.ACTION_UP, 400f, -10f)))
        assertEquals(listOf(1, -1), driver.buttons)
        assertEquals(listOf(1, 0, 0, 640, 512), driver.sent.first())
        assertTrue(driver.sent.filter { it[0] == 1 }.drop(1).all { it[3] == 1279 && it[4] == 0 })
    }
    @Test fun zoomAndPanUseTheDisplayedRemoteCoordinates() {
        val viewport = RdpViewport()
        viewport.layout(640, 512, 1280, 1024)
        assertTrue(viewport.transform(2f, 320f, 256f, 60f, 40f))
        val snapshot = requireNotNull(viewport.snapshot())
        val driver = Driver()
        assertTrue(driver.send(event(MotionEvent.ACTION_DOWN, 100f, 50f), snapshot))
        assertEquals(listOf(1, 0, 0, 360, 266), driver.sent.first())
        assertTrue(driver.send(event(MotionEvent.ACTION_MOVE, 2000f, 2000f), snapshot))
        assertEquals(listOf(1, 0, 0, 1279, 1023), driver.sent.last())
        assertTrue(driver.send(event(MotionEvent.ACTION_UP, 2000f, 2000f), snapshot))
        assertEquals(listOf(1, -1), driver.buttons)
    }
    @Test fun zoomedMouseWheelAndLostViewportKeepInputBoundaries() {
        val viewport = RdpViewport()
        viewport.layout(640, 512, 1280, 1024)
        viewport.transform(2f, 320f, 256f, 60f, 40f)
        val driver = Driver()
        assertTrue(driver.send(event(MotionEvent.ACTION_SCROLL, 200f, 100f,
            source = InputDevice.SOURCE_MOUSE, vertical = .5f), viewport.snapshot()))
        assertEquals(listOf(listOf(1, 0, 0, 460, 316), listOf(4, 0, 0, 0, -60)), driver.sent)
        driver.send(event(MotionEvent.ACTION_BUTTON_PRESS, source = InputDevice.SOURCE_MOUSE,
            buttons = MotionEvent.BUTTON_PRIMARY), viewport.snapshot())
        viewport.clear()
        assertFalse(driver.send(event(MotionEvent.ACTION_MOVE, source = InputDevice.SOURCE_MOUSE), viewport.snapshot()))
        assertEquals(listOf(1, -1), driver.buttons)
    }
    @Test fun orphanTouchAndOutsidePressDoNotClick() {
        val driver = Driver()
        assertFalse(driver.send(event(MotionEvent.ACTION_DOWN, -1f)))
        assertFalse(driver.send(event(MotionEvent.ACTION_MOVE)))
        assertFalse(driver.send(event(MotionEvent.ACTION_UP)))
        assertTrue(driver.sent.isEmpty())
    }
    @Test fun multiplePointersAndCancelReleaseWithoutRepressing() {
        val driver = Driver()
        driver.send(event(MotionEvent.ACTION_DOWN))
        assertTrue(driver.send(event(MotionEvent.ACTION_POINTER_DOWN, count = 2)))
        assertFalse(driver.send(event(MotionEvent.ACTION_UP)))
        driver.send(event(MotionEvent.ACTION_DOWN))
        assertTrue(driver.send(event(MotionEvent.ACTION_CANCEL, Float.NaN)))
        assertEquals(listOf(1, -1, 1, -1), driver.buttons)
    }
    @Test fun mouseUsesX11RightAndMiddleButtonOrder() {
        val driver = Driver()
        for ((android, x11) in listOf(MotionEvent.BUTTON_PRIMARY to 1,
            MotionEvent.BUTTON_SECONDARY to 3, MotionEvent.BUTTON_TERTIARY to 2)) {
            assertTrue(driver.send(event(MotionEvent.ACTION_BUTTON_PRESS,
                source = InputDevice.SOURCE_MOUSE, buttons = android)))
            assertTrue(driver.send(event(MotionEvent.ACTION_BUTTON_RELEASE, source = InputDevice.SOURCE_MOUSE)))
            assertEquals(listOf(x11, -x11), driver.buttons.takeLast(2))
        }
        assertTrue(driver.send(event(MotionEvent.ACTION_HOVER_MOVE, source = InputDevice.SOURCE_MOUSE)))
        assertEquals(6, driver.buttons.size)
    }
    @Test fun focusReleaseIsReverseOrderedAndIdempotent() {
        val driver = Driver()
        driver.send(event(MotionEvent.ACTION_BUTTON_PRESS, source = InputDevice.SOURCE_MOUSE,
            buttons = MotionEvent.BUTTON_PRIMARY or MotionEvent.BUTTON_SECONDARY or MotionEvent.BUTTON_TERTIARY))
        driver.input.release(); driver.input.release()
        assertEquals(listOf(1, 3, 2, -2, -3, -1), driver.buttons)
    }
    @Test fun partialMouseFailureReleasesEveryAcceptedButton() {
        val driver = Driver { it.take(3) == listOf(2, 3, 1) }
        assertFalse(driver.send(event(MotionEvent.ACTION_BUTTON_PRESS, source = InputDevice.SOURCE_MOUSE,
            buttons = MotionEvent.BUTTON_PRIMARY or MotionEvent.BUTTON_SECONDARY)))
        assertEquals(listOf(1, 3, -1), driver.buttons)
        driver.input.release()
        assertEquals(3, driver.buttons.size)
    }
    @Test fun invalidCoordinatesOrDimensionsReleaseExistingInput() {
        for ((x, width) in listOf(Float.NaN to 200, Float.POSITIVE_INFINITY to 200, 100f to 0)) {
            val driver = Driver()
            driver.send(event(MotionEvent.ACTION_DOWN))
            assertFalse(driver.send(event(MotionEvent.ACTION_MOVE, x), width))
            assertEquals(listOf(1, -1), driver.buttons)
        }
    }
    private fun wheel(horizontal: Float, vertical: Float, source: Int = InputDevice.SOURCE_MOUSE): MotionEvent {
        return event(MotionEvent.ACTION_SCROLL, source = source, horizontal = horizontal, vertical = vertical)
    }
    @Test fun wheelKeepsFractionalAxesAndDoesNotPressButtons() {
        val driver = Driver()
        assertTrue(driver.send(wheel(.25f, 1f)))
        assertEquals(listOf(listOf(1, 0, 0, 640, 512), listOf(4, 0, 0, 30, -120)), driver.sent)
        assertTrue(driver.buttons.isEmpty())
    }
    @Test fun wheelBoundsBothAxesAndRejectsInvalidValuesOrSources() {
        val driver = Driver()
        assertTrue(driver.send(wheel(-100f, -100f)))
        assertEquals(listOf(4, 0, 0, -960, 960), driver.sent.last())
        val before = driver.sent.toList()
        for ((x, y) in listOf(Float.NaN to 1f, 1f to Float.POSITIVE_INFINITY, 0f to 0f))
            assertFalse(driver.send(wheel(x, y)))
        assertFalse(driver.send(wheel(0f, 1f, InputDevice.SOURCE_TOUCHSCREEN)))
        assertEquals(before, driver.sent)
    }
    @Test fun wheelFailureReleasesHeldMouseButtons() {
        val driver = Driver { it[0] == 4 }
        driver.send(event(MotionEvent.ACTION_BUTTON_PRESS, source = InputDevice.SOURCE_MOUSE,
            buttons = MotionEvent.BUTTON_PRIMARY))
        assertFalse(driver.send(wheel(0f, 1f)))
        assertEquals(listOf(1, -1), driver.buttons)
        driver.input.release()
        assertEquals(listOf(1, -1), driver.buttons)
    }
    @Test fun unsupportedSourcesAndEmptyWheelDoNotBecomeClicks() {
        val driver = Driver()
        assertFalse(driver.send(event(MotionEvent.ACTION_DOWN, source = InputDevice.SOURCE_JOYSTICK)))
        assertFalse(driver.send(event(MotionEvent.ACTION_SCROLL, source = InputDevice.SOURCE_MOUSE)))
        assertTrue(driver.sent.isEmpty())
    }
}
