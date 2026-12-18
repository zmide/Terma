#include "rdp-dynamic-display.h"
#include "rdp-display.h"
#include "rdp-channel.h"
#include <freerdp/client/cmdline.h>
#include <freerdp/settings.h>
#include <cstring>

extern "C" BOOL VCAPITYPE drdynvc_VirtualChannelEntryEx(PCHANNEL_ENTRY_POINTS_EX, PVOID);
namespace terma {
namespace {
UINT32 value(const BYTE* p, size_t bytes) {
    UINT32 out = 0;
    for (size_t i = 0; i < bytes; i++) out |= static_cast<UINT32>(p[i]) << (i * 8);
    return out;
}
size_t fieldBytes(BYTE code) { return code == 0 ? 1 : code == 1 ? 2 : 4; }
}
bool RdpDynamicDisplay::attach(freerdp* instance) {
    auto* settings = instance->context->settings;
    char name[] = "disp";
    char* argv[] = {name};
    const auto sync = freerdp_settings_get_bool(settings, FreeRDP_SynchronousStaticChannels);
    if (!freerdp_client_add_dynamic_channel(settings, 1, argv)
        || !freerdp_settings_set_bool(settings, FreeRDP_SynchronousDynamicChannels, TRUE)
        || !freerdp_settings_set_bool(settings, FreeRDP_SynchronousStaticChannels, TRUE)) return false;
    const bool ok = freerdp_channels_client_load_ex(instance->context->channels, settings,
        drdynvc_VirtualChannelEntryEx, settings) == CHANNEL_RC_OK;
    const bool restored = freerdp_settings_set_bool(settings, FreeRDP_SynchronousStaticChannels, sync);
    std::lock_guard lock(mutex);
    state = ok && restored ? 1 : 0;
    return ok && restored;
}
void RdpDynamicDisplay::bind(DispClientContext* next) {
    context = next;
    if (context) { context->custom = this; context->DisplayControlCaps = caps; }
}
void RdpDynamicDisplay::unbind() {
    context = nullptr;
    std::lock_guard lock(mutex);
    state = state ? 1 : 0; pendingWidth = pendingHeight = 0; maxArea = 0;
    sentWidth = sentHeight = 0;
    lastSent = {};
}
UINT RdpDynamicDisplay::caps(DispClientContext* ctx, UINT32 monitors, UINT32 a, UINT32 b) {
    if (!ctx || !ctx->custom || !monitors || !a || !b) return ERROR_INVALID_DATA;
    auto* self = static_cast<RdpDynamicDisplay*>(ctx->custom);
    std::lock_guard lock(self->mutex);
    self->maxArea = static_cast<uint64_t>(a) * b;
    self->state = 2;
    return CHANNEL_RC_OK;
}
bool RdpDynamicDisplay::capsBytes() {
    return value(capability.data(), 4) == 5 && value(capability.data() + 4, 4) == 20
        && value(capability.data() + 8, 4) && value(capability.data() + 12, 4)
        && value(capability.data() + 16, 4);
}
RdpDynamicDisplay::Packet RdpDynamicDisplay::validate(const BYTE* p, size_t size) {
    if (!p || size < 1) return Packet::INVALID;
    const auto command = p[0] >> 4;
    const auto lengthCode = (p[0] >> 2) & 3;
    if (command == 5) {
        if (p[0] != 0x50 || size < 4 || p[1] || !value(p + 2, 2)) return Packet::INVALID;
        const auto version = value(p + 2, 2);
        return size == ((version == 2 || version == 3) ? 12u : 4u) ? Packet::FORWARD : Packet::INVALID;
    }
    const size_t idBytes = fieldBytes(p[0] & 3), start = 1 + idBytes;
    if (size < start) return Packet::INVALID;
    const auto id = value(p + 1, idBytes);
    if (command == 1) {
        if (lengthCode || size <= start || size - start > 128 || p[size - 1] != 0
            || std::memchr(p + start, 0, size - start - 1)) return Packet::INVALID;
        if (active && id == channel) return Packet::INVALID;
        if (!std::strcmp(reinterpret_cast<const char*>(p + start), DISP_DVC_CHANNEL_NAME)) {
            if (active) return Packet::INVALID; // Exactly one display, never unbounded listeners.
            channel = id; active = true; capabilitySeen = false; capabilityBytes = 0;
        }
        return Packet::FORWARD; // The sole registered plugin rejects other names normally.
    }
    if (command == 4) {
        if (lengthCode || size != start) return Packet::INVALID;
        if (active && id == channel) { active = false; capabilityBytes = 0; unbind(); }
        return Packet::FORWARD;
    }
    if (command != 2 && command != 3) return Packet::INVALID; // No compression or alternate transport.
    if (!active || id != channel) return Packet::DISCARD; // No allocation for an unopened channel.
    size_t offset = start;
    if (command == 2) {
        const auto bytes = fieldBytes(lengthCode);
        if (capabilitySeen || capabilityBytes || size < offset + bytes
            || value(p + offset, bytes) != capability.size()) return Packet::INVALID;
        offset += bytes;
    } else if (lengthCode || capabilitySeen) return Packet::INVALID;
    const size_t count = size - offset;
    if (!count || count > capability.size() - capabilityBytes) return Packet::INVALID;
    if (command == 2 && count == capability.size()) return Packet::INVALID;
    std::memcpy(capability.data() + capabilityBytes, p + offset, count);
    capabilityBytes += count;
    if (capabilityBytes == capability.size()) {
        if (!capsBytes()) return Packet::INVALID;
        capabilitySeen = true;
    } else if (command == 3 && capabilityBytes == count) return Packet::INVALID;
    return Packet::FORWARD;
}
bool RdpDynamicDisplay::receive(freerdp* instance, UINT16 id, const BYTE* data, size_t size,
    UINT32 flags, size_t total) {
    // Bound before entering FreeRDP: in particular DATA_FIRST must never allocate a remote length.
    if (!data || !size || !total || total > 1024 || size > total
        || id != freerdp_channels_get_id_by_name(instance, "drdynvc")) return false;
    if (flags & CHANNEL_FLAG_FIRST) {
        if (expected) return false;
        expected = total; fragments.clear();
    }
    if (!expected || expected != total || size > expected - fragments.size()) return false;
    fragments.insert(fragments.end(), data, data + size);
    if (!(flags & CHANNEL_FLAG_LAST)) return fragments.size() < expected;
    expected = 0;
    if (fragments.size() != total) return false;
    const auto packet = validate(fragments.data(), fragments.size());
    if (packet == Packet::INVALID) return false;
    const bool ok = packet == Packet::DISCARD || freerdp_channels_data(instance, id,
        fragments.data(), fragments.size(), CHANNEL_FLAG_FIRST | CHANNEL_FLAG_LAST, fragments.size());
    fragments.clear();
    return ok && flushRdpReplies(instance);
}
bool RdpDynamicDisplay::request(int width, int height) {
    if (!RdpDisplay::dimensions(width, height) || width % 2) return false;
    std::lock_guard lock(mutex);
    if (state != 2 || static_cast<uint64_t>(width) * height > maxArea) return false;
    if (width == sentWidth && height == sentHeight) { pendingWidth = pendingHeight = 0; return true; }
    pendingWidth = width; pendingHeight = height;
    return true;
}
int RdpDynamicDisplay::status() { std::lock_guard lock(mutex); return state; }
bool RdpDynamicDisplay::pump() {
    int width = 0, height = 0;
    {
        std::lock_guard lock(mutex);
        const auto now = std::chrono::steady_clock::now();
        if (state != 2 || !pendingWidth || now - lastSent < std::chrono::milliseconds(100)) return true;
        width = pendingWidth; height = pendingHeight; pendingWidth = pendingHeight = 0;
        sentWidth = width; sentHeight = height; lastSent = now;
    }
    if (!context || !context->SendMonitorLayout) return false;
    DISPLAY_CONTROL_MONITOR_LAYOUT monitor{};
    monitor.Flags = DISPLAY_CONTROL_MONITOR_PRIMARY;
    monitor.Width = width; monitor.Height = height;
    // Nominal 96-DPI physical size, bounded by the protocol; no device metrics are disclosed.
    monitor.PhysicalWidth = width * 254 / 960; monitor.PhysicalHeight = height * 254 / 960;
    monitor.DesktopScaleFactor = monitor.DeviceScaleFactor = 100;
    return context->SendMonitorLayout(context, 1, &monitor) == CHANNEL_RC_OK;
}
void RdpDynamicDisplay::stop() {
    context = nullptr;
    std::lock_guard lock(mutex);
    state = pendingWidth = pendingHeight = 0;
    sentWidth = sentHeight = 0;
    maxArea = 0;
    lastSent = {};
}
}
