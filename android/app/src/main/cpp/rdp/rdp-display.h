#pragma once

#include <cstdint>
#include <cstddef>
#include <deque>
#include <mutex>
#include <vector>
#include "rdp-cursor.h"

namespace terma {
// Input is queued from UI callers and consumed only by the RDP worker.
struct RdpInput {
    enum Kind { MOVE, DOWN, UP, WHEEL, KEY_DOWN, KEY_UP, TEXT_DOWN, TEXT_UP };
    int kind, value, x, y;
};

class RdpDisplay {
public:
    enum class Enqueued { OK, CLOSED, FULL };
    static constexpr size_t MAX_BATCH = 64;
    static constexpr size_t MAX_QUEUED_INPUT = 1024;
    // Shared by the Node binding, launch gate and frame decoder before allocation.
    // One 4K RGBA frame is bounded to 33,177,600 bytes, including portrait layouts.
    static bool dimensions(int width, int height) {
        return width >= 320 && width <= 3840 && height >= 200 && height <= 3840
            && static_cast<uint64_t>(width) * height <= 8294400;
    }
    static bool valid(const RdpInput& input);
    bool reset(int width, int height);
    bool publish(const uint8_t* pixels, int width, int height, uint32_t stride);
    bool pointerShape(uint32_t width, uint32_t height, uint32_t hotX, uint32_t hotY,
        const uint8_t* rgba, size_t length, const RdpCursor::InversionMask* inverted = nullptr);
    bool pointerSystem(bool normal);
    bool pointerMove(uint32_t x, uint32_t y);
    void clear();
    Enqueued enqueue(const std::vector<RdpInput>& batch);
    std::vector<RdpInput> take();

    // Bitmap size and frame identity must be checked while holding this lock.
    std::mutex mutex;
    int width = 0, height = 0;
    int64_t generation = 0;
    std::vector<uint8_t> pixels;
    RdpCursor cursor;

private:
    std::deque<RdpInput> input;
};
}
