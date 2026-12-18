#include "rdp-display.h"
#include <cstring>
#include <limits>
#include <new>
#include <algorithm>

namespace terma {
bool RdpDisplay::valid(const RdpInput& event) {
    switch (event.kind) {
        case RdpInput::MOVE: return event.value == 0 && event.x >= 0 && event.y >= 0;
        case RdpInput::DOWN:
        case RdpInput::UP: return event.value >= 1 && event.value <= 3 && event.x >= 0 && event.y >= 0;
        case RdpInput::WHEEL: return event.value != 0 && event.value >= -120 && event.value <= 120
            && event.x >= 0 && event.y >= 0;
        case RdpInput::KEY_DOWN:
        case RdpInput::KEY_UP: return event.value > 0 && event.value <= 0x1ff
            && (event.value & 0xff) > 0 && (event.value & 0xff) <= 0x7f && event.x == 0 && event.y == 0;
        case RdpInput::TEXT_DOWN:
        case RdpInput::TEXT_UP: return event.value > 0 && event.value <= 0xffff && event.x == 0 && event.y == 0;
        default: return false;
    }
}
bool RdpDisplay::reset(int nextWidth, int nextHeight) {
    if (!dimensions(nextWidth, nextHeight)) return false;
    std::lock_guard lock(mutex);
    if (generation == std::numeric_limits<int64_t>::max()) return false;
    try { pixels.assign(static_cast<size_t>(nextWidth) * nextHeight * 4, 0); }
    catch (const std::bad_alloc&) { return false; }
    // The desktop is opaque, including the initial black frame.
    for (size_t offset = 3; offset < pixels.size(); offset += 4) pixels[offset] = 0xff;
    width = nextWidth; height = nextHeight; generation++;
    cursor.clear();
    // Keep every key/button transition during resize, including key-up. Only
    // coordinates are adjusted to the new desktop bounds.
    for (auto& event : input) if (event.kind <= RdpInput::WHEEL) {
        event.x = std::min(event.x, width - 1);
        event.y = std::min(event.y, height - 1);
    }
    return true;
}
bool RdpDisplay::publish(const uint8_t* source, int sourceWidth, int sourceHeight, uint32_t stride) {
    if (!source || !dimensions(sourceWidth, sourceHeight) || stride < static_cast<uint32_t>(sourceWidth) * 4)
        return false;
    std::lock_guard lock(mutex);
    if (width != sourceWidth || height != sourceHeight || pixels.empty()
        || generation == std::numeric_limits<int64_t>::max()) return false;
    const size_t row = static_cast<size_t>(width) * 4;
    for (int y = 0; y < height; y++) std::memcpy(pixels.data() + y * row, source + y * stride, row);
    for (size_t offset = 3; offset < pixels.size(); offset += 4) pixels[offset] = 0xff;
    generation++;
    return true;
}
bool RdpDisplay::pointerShape(uint32_t width, uint32_t height, uint32_t hotX, uint32_t hotY,
    const uint8_t* rgba, size_t length, const RdpCursor::InversionMask* inverted) {
    std::lock_guard lock(mutex);
    if (pixels.empty() || generation == std::numeric_limits<int64_t>::max()
        || !cursor.set(width, height, hotX, hotY, rgba, length, inverted)) return false;
    generation++;
    return true;
}
bool RdpDisplay::pointerSystem(bool normal) {
    std::lock_guard lock(mutex);
    // FreeRDP calls SetDefault while freeing its cache after display teardown.
    if (pixels.empty()) return true;
    if (generation == std::numeric_limits<int64_t>::max()) return false;
    cursor.system(normal);
    generation++;
    return true;
}
bool RdpDisplay::pointerMove(uint32_t x, uint32_t y) {
    std::lock_guard lock(mutex);
    if (pixels.empty() || generation == std::numeric_limits<int64_t>::max()) return false;
    if (cursor.move(x, y, width, height)) generation++;
    return true;
}
void RdpDisplay::clear() {
    std::lock_guard lock(mutex);
    width = height = 0;
    // A disconnected session retains no desktop image or pending user input.
    std::vector<uint8_t>().swap(pixels);
    input.clear();
    cursor.clear();
}
RdpDisplay::Enqueued RdpDisplay::enqueue(const std::vector<RdpInput>& batch) {
    std::lock_guard lock(mutex);
    if (pixels.empty()) return Enqueued::CLOSED;
    for (const auto& event : batch)
        if (!valid(event) || ((event.kind <= RdpInput::WHEEL) && (event.x >= width || event.y >= height)))
            return Enqueued::CLOSED;
    if (input.size() + batch.size() > MAX_QUEUED_INPUT) return Enqueued::FULL;
    for (const auto& event : batch) {
        if (event.kind == RdpInput::MOVE && !input.empty() && input.back().kind == RdpInput::MOVE)
            input.back() = event; // Coalesce movement only; never discard a key/button transition.
        else input.push_back(event);
    }
    return Enqueued::OK;
}
std::vector<RdpInput> RdpDisplay::take() {
    std::lock_guard lock(mutex);
    std::vector<RdpInput> result;
    result.reserve(MAX_BATCH);
    while (!input.empty() && result.size() < MAX_BATCH) {
        result.push_back(input.front());
        input.pop_front();
    }
    return result;
}
}
