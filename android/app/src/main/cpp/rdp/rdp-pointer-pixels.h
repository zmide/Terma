#pragma once

#include <freerdp/graphics.h>
#include <freerdp/codec/color.h>
#include "rdp-cursor.h"

namespace terma {
// Cache-owned decoded pixels. FreeRDP remains the authority for mask validation
// and color conversion; this preserves inversion that RGBA alone cannot encode.
struct RdpPointerPixels {
    std::array<uint8_t, RdpCursor::CAPACITY> rgba{};
    RdpCursor::InversionMask inverted{};
    bool decode(const rdpPointer& pointer, const gdiPalette* palette);
    void clear();
};
}
