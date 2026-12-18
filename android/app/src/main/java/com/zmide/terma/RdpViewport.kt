package com.zmide.terma

/** One bounded transform shared by rendering and all input coordinate conversion. */
internal class RdpViewport {
    data class Snapshot(val left: Float, val top: Float, val scale: Float, val zoom: Float,
        val width: Int, val height: Int, val canvasWidth: Int, val canvasHeight: Int)
    private var current: Snapshot? = null

    @Synchronized fun snapshot(): Snapshot? = current
    @Synchronized fun clear() { current = null }

    // Only a dimensions change allocates a snapshot; steady render frames return the existing one.
    @android.annotation.SuppressLint("DrawAllocation")
    @Synchronized fun layout(canvasWidth: Int, canvasHeight: Int, width: Int, height: Int): Snapshot? {
        if (canvasWidth <= 0 || canvasHeight <= 0 || width <= 0 || height <= 0) {
            current = null
            return null
        }
        val previous = current
        if (previous != null && previous.width == width && previous.height == height
            && previous.canvasWidth == canvasWidth && previous.canvasHeight == canvasHeight) return previous
        val sameDesktop = previous != null && previous.width == width && previous.height == height
        val zoom = if (sameDesktop) requireNotNull(previous).zoom else 1f
        val scale = minOf(canvasWidth.toFloat() / width, canvasHeight.toFloat() / height) * zoom
        // Preserve the remote point at the viewport centre across keyboard/window changes.
        val centreX = if (sameDesktop) (requireNotNull(previous).canvasWidth / 2f - previous.left) / previous.scale else width / 2f
        val centreY = if (sameDesktop) (requireNotNull(previous).canvasHeight / 2f - previous.top) / previous.scale else height / 2f
        return bounded(Snapshot(canvasWidth / 2f - centreX * scale, canvasHeight / 2f - centreY * scale,
            scale, zoom, width, height, canvasWidth, canvasHeight)).also { current = it }
    }

    @Synchronized fun transform(factor: Float, focusX: Float, focusY: Float, panX: Float = 0f, panY: Float = 0f): Boolean {
        val before = current ?: return false
        if (!factor.isFinite() || factor <= 0 || !focusX.isFinite() || !focusY.isFinite()
            || !panX.isFinite() || !panY.isFinite()) return false
        val zoom = (before.zoom * factor.coerceIn(.25f, 4f)).coerceIn(1f, 4f)
        val scale = before.scale / before.zoom * zoom
        val left = focusX - (focusX - before.left) / before.scale * scale + panX.coerceIn(-before.canvasWidth.toFloat(), before.canvasWidth.toFloat())
        val top = focusY - (focusY - before.top) / before.scale * scale + panY.coerceIn(-before.canvasHeight.toFloat(), before.canvasHeight.toFloat())
        current = bounded(before.copy(left = left, top = top, scale = scale, zoom = zoom))
        return true
    }

    @Synchronized fun reset() {
        val before = current ?: return
        val scale = before.scale / before.zoom
        current = bounded(before.copy(scale = scale, zoom = 1f))
    }

    private fun bounded(value: Snapshot): Snapshot {
        fun edge(position: Float, content: Float, canvas: Int) =
            if (content <= canvas) (canvas - content) / 2 else position.coerceIn(canvas - content, 0f)
        return value.copy(left = edge(value.left, value.width * value.scale, value.canvasWidth),
            top = edge(value.top, value.height * value.scale, value.canvasHeight))
    }
}
