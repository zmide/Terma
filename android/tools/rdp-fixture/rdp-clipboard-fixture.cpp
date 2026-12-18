#include "rdp-clipboard-fixture.h"
#include <freerdp/channels/cliprdr.h>
#include <winpr/clipboard.h>

namespace {
UINT16 word(const BYTE* p) { return static_cast<UINT16>(p[0] | p[1] << 8); }
UINT32 dword(const BYTE* p) { return word(p) | static_cast<UINT32>(word(p + 2)) << 16; }
void word(std::vector<BYTE>& data, UINT16 value) { data.push_back(value & 255); data.push_back(value >> 8); }
void dword(std::vector<BYTE>& data, UINT32 value) { word(data, value & 65535); word(data, value >> 16); }
}
void RdpClipboardFixture::reset() {
    std::lock_guard lock(mutex);
    handle = nullptr; pending = 0; payload.clear(); fragments.clear(); received.clear(); stats.fill(0);
}
bool RdpClipboardFixture::open(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    if (!handle) handle = peer->VirtualChannelOpen(peer, "cliprdr", 0);
    return handle != nullptr;
}
void RdpClipboardFixture::close(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    if (handle) { (void)peer->VirtualChannelClose(peer, handle); handle = nullptr; }
}
void RdpClipboardFixture::command(int value, std::vector<BYTE> data) {
    std::lock_guard lock(mutex); pending = value; payload = std::move(data);
}
bool RdpClipboardFixture::send(freerdp_peer* peer, UINT16 type, UINT16 flags, const std::vector<BYTE>& data) {
    std::vector<BYTE> packet;
    word(packet, type); word(packet, flags); dword(packet, static_cast<UINT32>(data.size()));
    packet.insert(packet.end(), data.begin(), data.end());
    return peer->VirtualChannelWrite(peer, handle, packet.data(), packet.size()) > 0;
}
bool RdpClipboardFixture::pump(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    const auto next = pending; pending = 0;
    if (!next) return true;
    if (!handle) return false;
    if (next == 1) {
        // One general capability; file and lock capabilities deliberately excluded.
        const std::vector<BYTE> caps{1,0,0,0,1,0,12,0,2,0,0,0,2,0,0,0};
        const std::vector<BYTE> formats{13,0,0,0,0,0,0x94,0xc0,0,0,0,0};
        return send(peer, CB_CLIP_CAPS, 0, caps) && send(peer, CB_MONITOR_READY, 0, {})
            && send(peer, CB_FORMAT_LIST, 0, formats);
    }
    if (next == 2 || next == 4) {
        std::vector<BYTE> format;
        dword(format, next == 2 ? CF_UNICODETEXT : 0xc094);
        return send(peer, CB_FORMAT_DATA_REQUEST, 0, format);
    }
    if (next == 3) return send(peer, CB_FORMAT_DATA_RESPONSE, CB_RESPONSE_OK, payload);
    if (next == 5) return send(peer, CB_FORMAT_DATA_RESPONSE, CB_RESPONSE_OK, std::vector<BYTE>(65538, 0));
    if (next == 6) return send(peer, CB_FORMAT_LIST, 0, {0x94,0xc0,0,0,0,0});
    if (next == 7) return send(peer, CB_FILECONTENTS_REQUEST, 0, std::vector<BYTE>(24, 0));
    return false;
}
int RdpClipboardFixture::read(HANDLE channel, const BYTE* data, size_t size) {
    std::lock_guard lock(mutex);
    if (channel != handle || !data || size > 65544 - fragments.size()) return -1;
    fragments.insert(fragments.end(), data, data + size);
    if (fragments.size() < 8) return 1;
    const size_t expected = 8 + dword(fragments.data() + 4);
    if (expected > 65544 || fragments.size() > expected) return -1;
    if (fragments.size() < expected) return 1;
    switch (word(fragments.data())) {
        case CB_CLIP_CAPS: stats[0]++; break;
        case CB_FORMAT_LIST: stats[1]++; break;
        case CB_FORMAT_LIST_RESPONSE: stats[2]++; break;
        case CB_FORMAT_DATA_REQUEST: stats[3]++; break;
        case CB_FORMAT_DATA_RESPONSE:
            stats[4]++; stats[5] = word(fragments.data() + 2);
            received.assign(fragments.begin() + 8, fragments.end()); break;
        default: return -1;
    }
    fragments.clear();
    return 1;
}
std::array<jint, 6> RdpClipboardFixture::inspect() {
    std::lock_guard lock(mutex); return stats;
}
std::vector<BYTE> RdpClipboardFixture::take() {
    std::lock_guard lock(mutex); return received;
}
