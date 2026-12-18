#include "rdp-cursor.h"
#include <algorithm>
#include <cstring>

namespace terma {
bool RdpCursor::dimensions(uint32_t width, uint32_t height, uint32_t hotX, uint32_t hotY) {
    return width > 0 && height > 0 && width <= MAX_SIZE && height <= MAX_SIZE
        && hotX < width && hotY < height;
}
bool RdpCursor::set(uint32_t nextWidth, uint32_t nextHeight, uint32_t nextHotX, uint32_t nextHotY,
    const uint8_t* rgba, size_t length, const InversionMask* nextInverted) {
    if (!dimensions(nextWidth, nextHeight, nextHotX, nextHotY) || !rgba
        || length != static_cast<size_t>(nextWidth) * nextHeight * 4) return false;
    pixels.fill(0);
    std::memcpy(pixels.data(), rgba, length);
    if (nextInverted) inverted = *nextInverted;
    else inverted.fill(0);
    width = nextWidth; height = nextHeight; hotX = nextHotX; hotY = nextHotY;
    visible = chosen = true;
    return true;
}
void RdpCursor::system(bool normal) {
    chosen = true;
    if (!normal) { visible = false; return; }
    // A neutral, outlined local arrow for the protocol's default system pointer.
    // Custom shapes continue to come from FreeRDP's decoded pointer cache.
    pixels.fill(0);
    inverted.fill(0);
    width = 12; height = 18; hotX = hotY = 0;
    for (uint32_t row = 0; row < height; row++) {
        const uint32_t edge = std::min(row / 2, width - 1);
        for (uint32_t column = 0; column <= edge; column++) {
            const size_t offset = (row * width + column) * 4;
            const uint8_t shade = column == 0 || column == edge || row == height - 1 ? 0 : 255;
            pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = shade;
            pixels[offset + 3] = 255;
        }
    }
    visible = true;
}
bool RdpCursor::move(uint32_t nextX, uint32_t nextY, int desktopWidth, int desktopHeight) {
    if (desktopWidth <= 0 || desktopHeight <= 0) return false;
    nextX = std::min(nextX, static_cast<uint32_t>(desktopWidth - 1));
    nextY = std::min(nextY, static_cast<uint32_t>(desktopHeight - 1));
    if (positioned && x == nextX && y == nextY) return false;
    x = nextX; y = nextY; positioned = true;
    // Before any server shape, mouse input uses the standard system arrow.
    if (!chosen) system(true);
    return true;
}
void RdpCursor::clear() {
    pixels.fill(0);
    inverted.fill(0);
    width = height = hotX = hotY = x = y = 0;
    visible = positioned = chosen = false;
}
void RdpCursor::composite(uint8_t* target, uint32_t stride, int desktopWidth, int desktopHeight) const {
    if (!visible || !positioned || !target || desktopWidth <= 0 || desktopHeight <= 0
        || stride < static_cast<uint32_t>(desktopWidth) * 4) return;
    const int left = static_cast<int>(x) - static_cast<int>(hotX);
    const int top = static_cast<int>(y) - static_cast<int>(hotY);
    for (uint32_t row = 0; row < height; row++) {
        const int destY = top + static_cast<int>(row);
        if (destY < 0 || destY >= desktopHeight) continue;
        for (uint32_t column = 0; column < width; column++) {
            const int destX = left + static_cast<int>(column);
            if (destX < 0 || destX >= desktopWidth) continue;
            const auto* source = pixels.data() + (row * width + column) * 4;
            auto* destination = target + static_cast<size_t>(destY) * stride + destX * 4;
            if (inverted[row * width + column]) {
                for (int channel = 0; channel < 3; channel++) destination[channel] ^= 0xff;
                destination[3] = 255;
                continue;
            }
            const uint32_t alpha = source[3];
            for (int channel = 0; channel < 3; channel++)
                destination[channel] = (source[channel] * alpha + destination[channel] * (255 - alpha) + 127) / 255;
            destination[3] = 255;
        }
    }
}
}
