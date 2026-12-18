#include "rdp-pointer-pixels.h"

namespace terma {
void RdpPointerPixels::clear() {
    rgba.fill(0);
    inverted.fill(0);
}
bool RdpPointerPixels::decode(const rdpPointer& pointer, const gdiPalette* palette) {
    clear();
    if (!RdpCursor::dimensions(pointer.width, pointer.height, pointer.xPos, pointer.yPos)
        || !pointer.xorMaskData || pointer.lengthXorMask > rgba.size()
        || pointer.lengthAndMask > inverted.size()
        || (pointer.lengthAndMask && !pointer.andMaskData)) return false;
    // The upstream decoder validates supported formats and both padded mask
    // lengths before we inspect any mask bytes.
    if (!freerdp_image_copy_from_pointer_data(rgba.data(), PIXEL_FORMAT_RGBA32, 0, 0, 0,
        pointer.width, pointer.height, pointer.xorMaskData, pointer.lengthXorMask,
        pointer.andMaskData, pointer.lengthAndMask, pointer.xorBpp, palette)) return false;
    if (!pointer.andMaskData) return true;
    const size_t bitStride = ((pointer.width + 7) / 8 + 1) & ~size_t{1};
    const size_t bytesPerPixel = pointer.xorBpp / 8;
    const size_t xorStride = pointer.xorBpp == 1 ? bitStride
        : (pointer.width * bytesPerPixel + 1) & ~size_t{1};
    for (uint32_t y = 0; y < pointer.height; y++) {
        const size_t row = pointer.xorBpp == 1 ? y : pointer.height - y - 1;
        for (uint32_t x = 0; x < pointer.width; x++) {
            const auto bit = static_cast<uint8_t>(0x80 >> (x % 8));
            if (!(pointer.andMaskData[row * bitStride + x / 8] & bit)) continue;
            bool invert = false;
            if (pointer.xorBpp == 1) invert = pointer.xorMaskData[row * xorStride + x / 8] & bit;
            else {
                const auto* source = pointer.xorMaskData + row * xorStride + x * bytesPerPixel;
                const auto format = pointer.xorBpp == 32 ? PIXEL_FORMAT_BGRA32
                    : pointer.xorBpp == 16 ? PIXEL_FORMAT_RGB15
                    : pointer.xorBpp == 8 ? palette->format : PIXEL_FORMAT_BGR24;
                const auto pixel = pointer.xorBpp == 8 ? palette->palette[*source] : FreeRDPReadColor(source, format);
                invert = FreeRDPConvertColor(pixel, format, PIXEL_FORMAT_ARGB32, palette) == 0xffffffff;
            }
            inverted[y * pointer.width + x] = invert ? 1 : 0;
        }
    }
    return true;
}
}
