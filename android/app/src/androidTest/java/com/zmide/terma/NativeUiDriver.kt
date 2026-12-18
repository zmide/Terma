package com.zmide.terma

import android.app.Instrumentation
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Context
import android.graphics.Point
import android.graphics.Rect
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import org.junit.Assert.assertTrue

/** Real accessibility lookup and touch input shared by native screen checks. */
internal class NativeUiDriver(private val instrumentation: Instrumentation) {
    init {
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        }
    }

    fun waitText(text: String) = waitFor { it.text?.toString() == text }
    fun waitDescription(text: String, checked: Boolean? = null) = waitFor {
        it.contentDescription?.toString() == text && (checked == null || it.isChecked == checked)
    }
    fun waitTextChecked(text: String, checked: Boolean, enabled: Boolean? = null) = waitFor {
        it.isCheckable && it.isChecked == checked && (enabled == null || it.isEnabled == enabled) &&
            (it.text?.toString() == text || find(it) { child -> child.text?.toString() == text } != null)
    }
    fun waitForScrollableOrRoot(): AccessibilityNodeInfo {
        repeat(60) {
            val root = instrumentation.uiAutomation.rootInActiveWindow
            find(root) { it.isScrollable }?.let { return it }
            if (root != null && root.packageName?.toString() == "com.zmide.terma" && root.childCount > 0) return root
            SystemClock.sleep(100)
        }
        error("Native UI root did not become visible")
    }
    fun revealText(text: String, container: AccessibilityNodeInfo) =
        reveal(container, predicate = { it.text?.toString() == text })
    fun revealDescription(text: String, container: AccessibilityNodeInfo) =
        reveal(container, predicate = { it.contentDescription?.toString() == text })
    fun revealTextAction(text: String, container: AccessibilityNodeInfo): AccessibilityNodeInfo =
        reveal(container, { it.text?.toString() == text && clickableAncestor(it) != null }) {
            requireNotNull(clickableAncestor(it))
        }

    private fun reveal(container: AccessibilityNodeInfo,
        predicate: (AccessibilityNodeInfo) -> Boolean,
        target: (AccessibilityNodeInfo) -> AccessibilityNodeInfo = { it }): AccessibilityNodeInfo {
        var lastBounds = ""
        var settledBounds = ""
        var searchDown = true
        repeat(60) { attempt ->
            instrumentation.uiAutomation.waitForIdle(100, 5000)
            assertTrue(container.refresh())
            val viewport = Rect().also(container::getBoundsInScreen)
            val actions = container.actionList.map { it.id }
            val forward = AccessibilityNodeInfo.ACTION_SCROLL_FORWARD in actions
            val backward = AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD in actions
            var above: Boolean? = null
            for (window in instrumentation.uiAutomation.windows) {
                find(window.root, predicate)?.let(target)?.let { node ->
                    val bounds = Rect().also(node::getBoundsInScreen)
                    lastBounds = "$bounds within $viewport"
                    // Compose may expand a checkbox's accessible touch bounds past
                    // the horizontal content padding. Its tap center must remain
                    // inside the list, and the full vertical extent must be visible.
                    val margin = viewport.height() / 8
                    val nearTop = bounds.centerY() < viewport.top + margin && backward
                    val nearBottom = bounds.centerY() > viewport.bottom - margin && forward
                    if (!bounds.isEmpty && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom &&
                        bounds.centerX() in viewport.left until viewport.right && !nearTop && !nearBottom) {
                        val position = "$lastBounds/${node.isEnabled}"
                        if (settledBounds == position) return node
                        settledBounds = position
                        SystemClock.sleep(250)
                        return@repeat
                    }
                    above = bounds.exactCenterY() < viewport.exactCenterY()
                }
            }
            if (settledBounds.isNotEmpty()) {
                // A candidate was found but its scroll/measurement is still
                // settling. Re-read it instead of injecting another swipe.
                settledBounds = ""
                SystemClock.sleep(250)
                return@repeat
            }
            // Offscreen Compose text may be absent from accessibility altogether.
            // Turn around at the real scroll boundary, rather than repeatedly
            // swiping down when a previous policy or interval is above us.
            if (above != null) searchDown = !above
            else if (forward != backward) searchDown = forward
            else if (attempt == 30) searchDown = !searchDown
            swipe(container, if (searchDown) .2f else -.2f)
        }
        error("Native list item did not become visible: $lastBounds")
    }
    fun waitTextAction(text: String, enabled: Boolean? = null): AccessibilityNodeInfo {
        val label = waitFor { it.text?.toString() == text &&
            clickableAncestor(it)?.let { action -> enabled == null || action.isEnabled == enabled } == true }
        return requireNotNull(clickableAncestor(label))
    }

    private fun clickableAncestor(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var candidate: AccessibilityNodeInfo? = node
        while (candidate != null) {
            if (candidate.refresh() && candidate.isClickable) return candidate
            candidate = candidate.parent
        }
        return candidate
    }

    private fun waitFor(predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        repeat(60) {
            find(instrumentation.uiAutomation.rootInActiveWindow, predicate)?.let { return it }
            for (window in instrumentation.uiAutomation.windows) {
                find(window.root, predicate)?.let { return it }
            }
            SystemClock.sleep(100)
        }
        error("Native control did not become visible; windows=" +
            instrumentation.uiAutomation.windows.joinToString { window ->
                val root = window.root
                "${window.id}/${window.isFocused}/${root?.packageName}/${root?.text}"
            })
    }

    private fun find(node: AccessibilityNodeInfo?, predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        if (node == null) return null
        if (!node.refresh()) return null
        if (node.isVisibleToUser && predicate(node)) return node
        for (index in 0 until node.childCount) find(node.getChild(index), predicate)?.let { return it }
        return null
    }

    fun assertVisible(node: AccessibilityNodeInfo) {
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        // Accessibility bounds use physical screen coordinates, including system bars.
        @Suppress("DEPRECATION")
        val display = Point().also {
            (instrumentation.targetContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager)
                .defaultDisplay.getRealSize(it)
        }
        assertTrue("Native control is clipped: $bounds", bounds.width() > 0 && bounds.height() > 0 &&
            bounds.left >= 0 && bounds.top >= 0 && bounds.right <= display.x && bounds.bottom <= display.y &&
            instrumentation.uiAutomation.windows.any { window ->
                window.root?.let { Rect().also(it::getBoundsInScreen).contains(bounds) } == true
            })
    }

    fun tap(node: AccessibilityNodeInfo) {
        instrumentation.uiAutomation.waitForIdle(100, 5000)
        assertTrue("Native control disappeared before touch", node.refresh())
        assertVisible(node)
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        val downTime = SystemClock.uptimeMillis()
        for (type in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            if (type == MotionEvent.ACTION_UP) SystemClock.sleep(70)
            val event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), type,
                bounds.exactCenterX(), bounds.exactCenterY(), 0)
            event.source = InputDevice.SOURCE_TOUCHSCREEN
            try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
            finally { event.recycle() }
        }
        SystemClock.sleep(200)
    }

    fun swipeUp(node: AccessibilityNodeInfo) = swipe(node, .6f)

    private fun swipe(node: AccessibilityNodeInfo, fraction: Float) {
        assertTrue(node.refresh())
        assertVisible(node)
        val bounds = Rect().also(node::getBoundsInScreen)
        val down = SystemClock.uptimeMillis()
        for (step in 0..10) {
            val action = when (step) { 0 -> MotionEvent.ACTION_DOWN; 10 -> MotionEvent.ACTION_UP; else -> MotionEvent.ACTION_MOVE }
            val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action,
                bounds.exactCenterX(), bounds.top + bounds.height() * (.5f + fraction / 2 - fraction * step / 10), 0)
                .apply { source = InputDevice.SOURCE_TOUCHSCREEN }
            try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) }
            finally { event.recycle() }
            SystemClock.sleep(25)
        }
        SystemClock.sleep(200)
    }
}
