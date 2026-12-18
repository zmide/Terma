#include "rdp-audio.h"
#include "rdp-channel.h"
#include <freerdp/client/rdpsnd.h>
#include <freerdp/settings.h>
#include <openssl/crypto.h>
#include <cstring>

extern "C" BOOL VCAPITYPE rdpsnd_VirtualChannelEntryEx(PCHANNEL_ENTRY_POINTS_EX, PVOID);

namespace terma {
namespace {
UINT16 word(const BYTE* p) { return static_cast<UINT16>(p[0] | p[1] << 8); }
UINT32 dword(const BYTE* p) { return word(p) | static_cast<UINT32>(word(p + 2)) << 16; }
}
RdpAudio::~RdpAudio() {
    if (!fragments.empty()) OPENSSL_cleanse(fragments.data(), fragments.size());
}
bool RdpAudio::attach(freerdp* instance) {
    auto* context = instance->context;
    // Only RDPSND is synchronous. Keep the existing clipboard worker semantics.
    const auto synchronous = freerdp_settings_get_bool(context->settings, FreeRDP_SynchronousStaticChannels);
    if (!freerdp_settings_set_bool(context->settings, FreeRDP_SynchronousStaticChannels, TRUE)) return false;
    const bool ok = freerdp_channels_client_load_ex(context->channels, context->settings,
        rdpsnd_VirtualChannelEntryEx, &args) == 0;
    return freerdp_settings_set_bool(context->settings, FreeRDP_SynchronousStaticChannels, synchronous) && ok;
}
bool RdpAudio::validate() {
    const auto* p = fragments.data();
    const size_t size = fragments.size();
    if (waveBytes) {
        const auto length = waveBytes; waveBytes = 0;
        return size == length;
    }
    if (size < 4) return false;
    const size_t body = word(p + 2);
    // Legacy WAVE_INFO carries four PCM bytes but declares the following wave's size.
    if (p[0] != SNDC_WAVE && body != size - 4) return false;
    switch (p[0]) {
        case SNDC_FORMATS: {
            if (formats || size < 42 || word(p + 18) == 0 || word(p + 18) > 64) return false;
            size_t offset = 24;
            for (UINT16 i = 0; i < word(p + 18); i++) {
                if (size - offset < 18) return false;
                auto* format = fragments.data() + offset;
                const auto channels = word(format + 2), bits = word(format + 14), extra = word(format + 16);
                const auto rate = dword(format + 4), average = dword(format + 8);
                const auto align = word(format + 12);
                if (extra > 256 || size - offset - 18 < extra) return false;
                const bool supported = word(format) == WAVE_FORMAT_PCM && (channels == 1 || channels == 2)
                    && bits == 16 && rate >= 8000 && rate <= 48000 && extra == 0
                    && align == channels * 2 && average == rate * align;
                if (supported) alignments.push_back(align);
                else {
                    // FreeRDP's DSP path accepts more than the output backend.
                    // Keep a valid, non-PCM placeholder in the private copy.
                    // UNKNOWN aborts FreeRDP's parser before its PCM filter runs.
                    // The fixed format:pcm gate excludes this entry before DSP
                    // or playback; its data is never decoded or advertised.
                    format[0] = WAVE_FORMAT_ALAW; format[1] = 0;
                    if (bits == 0) format[14] = 8;
                }
                offset += 18 + extra;
            }
            formats = true;
            return offset == size;
        }
        case SNDC_TRAINING: return formats && size >= 8 && size <= 1024;
        case SNDC_SETVOLUME: return formats && size == 8;
        case SNDC_CLOSE: return formats && size == 4;
        case SNDC_WAVE:
        case SNDC_WAVE2: {
            if (!formats || size < 16 || word(p + 6) >= alignments.size()) return false;
            const auto align = alignments[word(p + 6)];
            const size_t bytes = p[0] == SNDC_WAVE ? body >= 8 ? body - 8 : 0 : body >= 12 ? body - 12 : 0;
            if (bytes < 4 || bytes > 19200 || bytes % align) return false; // Bounded samples, no unbounded playback queue.
            if (p[0] == SNDC_WAVE) { if (size != 16) return false; waveBytes = bytes; }
            return true;
        }
        default: return false;
    }
}
bool RdpAudio::receive(freerdp* instance, UINT16 id, const BYTE* data, size_t size, UINT32 flags, size_t total) {
    if (!data || !size || total < 4 || total > 65539 || size > total
        || id != freerdp_channels_get_id_by_name(instance, "rdpsnd")) return false;
    if (flags & CHANNEL_FLAG_FIRST) {
        if (expected) return false;
        expected = total; fragments.clear();
    }
    if (!expected || expected != total || size > expected - fragments.size()) return false;
    fragments.insert(fragments.end(), data, data + size);
    if (!(flags & CHANNEL_FLAG_LAST)) return fragments.size() < expected;
    expected = 0;
    if (fragments.size() != total || !validate()) return false;
    const bool ok = freerdp_channels_data(instance, id, fragments.data(), fragments.size(),
        CHANNEL_FLAG_FIRST | CHANNEL_FLAG_LAST, fragments.size());
    OPENSSL_cleanse(fragments.data(), fragments.size()); fragments.clear();
    return ok && flushRdpReplies(instance);
}
}
