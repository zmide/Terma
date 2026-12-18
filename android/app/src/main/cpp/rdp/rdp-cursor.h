#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace terma {
/** Session-owned cursor. The display mutex owns all reads and writes. */
class RdpCursor {
public:
    static constexpr uint32_t MAX_SIZE = 96;
    static constexpr size_t CAPACITY = MAX_SIZE * MAX_SIZE * 4;
    using InversionMask = std::array<uint8_t, MAX_SIZE * MAX_SIZE>;
    static bool dimensions(uint32_t width, uint32_t height, uint32_t hotX, uint32_t hotY);
    bool set(uint32_t width, uint32_t height, uint32_t hotX, uint32_t hotY,
        const uint8_t* rgba, size_t length, const InversionMask* inverted = nullptr);
    void system(bool normal);
    bool move(uint32_t x, uint32_t y, int desktopWidth, int desktopHeight);
    void clear();
    void composite(uint8_t* target, uint32_t stride, int desktopWidth, int desktopHeight) const;

private:
    std::array<uint8_t, CAPACITY> pixels{};
    InversionMask inverted{};
    uint32_t width = 0, height = 0, hotX = 0, hotY = 0, x = 0, y = 0;
    bool visible = false, positioned = false, chosen = false;
};
}
