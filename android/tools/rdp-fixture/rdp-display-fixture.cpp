#include "rdp-display-fixture.h"
#include <freerdp/channels/wtsvc.h>
#include <cstring>
namespace {
UINT32 value(const BYTE* p, size_t bytes) {
    UINT32 out = 0; for (size_t i = 0; i < bytes; i++) out |= static_cast<UINT32>(p[i]) << (i * 8);
    return out;
}
void dword(std::vector<BYTE>& out, UINT32 value) {
    for (int i = 0; i < 4; i++) out.push_back((value >> (i * 8)) & 255);
}
std::vector<BYTE> caps() {
    std::vector<BYTE> out;
    for (UINT32 value : {5u, 20u, 16u, 8192u, 8192u}) dword(out, value);
    return out;
}
}
void RdpDisplayFixture::reset() { std::lock_guard lock(mutex); handle = nullptr; pending = 0; stats.fill(0); }
bool RdpDisplayFixture::open(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    stats[0] = WTSIsChannelJoinedByName(peer, "drdynvc");
    if (stats[0] && !handle) handle = peer->VirtualChannelOpen(peer, "drdynvc", 0);
    return !stats[0] || handle;
}
void RdpDisplayFixture::close(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    if (handle) { (void)peer->VirtualChannelClose(peer, handle); handle = nullptr; }
}
void RdpDisplayFixture::command(int value) { std::lock_guard lock(mutex); pending = value; }
bool RdpDisplayFixture::send(freerdp_peer* peer, const std::vector<BYTE>& packet) {
    return peer->VirtualChannelWrite(peer, handle, packet.data(), packet.size()) > 0;
}
bool RdpDisplayFixture::pump(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    const auto next = pending; pending = 0;
    if (!next) return true;
    if (!handle) return false;
    if (next == 1) return send(peer, {0x50,0,2,0,0,0,0,0,0,0,0,0});
    if (next == 2 || next == 5) {
        const char* name = next == 2 ? "Microsoft::Windows::RDS::DisplayControl" : "Microsoft::Windows::RDS::Echo";
        std::vector<BYTE> packet{0x11, static_cast<BYTE>(next == 2 ? 0x34 : 0x21),
            static_cast<BYTE>(next == 2 ? 0x12 : 0x43)};
        packet.insert(packet.end(), name, name + std::strlen(name) + 1);
        return send(peer, packet);
    }
    if (next == 6) return send(peer, {0x41,0x34,0x12});
    if (next == 10) return send(peer, {0x29,0x34,0x12,0xff,0xff,0xff,0x7f,5,0});
    if (next == 13) return send(peer, {0x71,0x34,0x12,0});
    auto body = caps();
    if (next == 11) body[12] = body[13] = body[14] = body[15] = 0;
    if (next == 12) body.push_back(0);
    if (next == 14) { body[12] = 100; body[13] = 0; body[16] = 100; body[17] = 0; }
    if (next == 4) {
        std::vector<BYTE> first{0x21,0x34,0x12,20}; first.insert(first.end(), body.begin(), body.begin() + 7);
        std::vector<BYTE> last{0x31,0x34,0x12}; last.insert(last.end(), body.begin() + 7, body.end());
        return send(peer, first) && send(peer, last);
    }
    std::vector<BYTE> packet{0x31,0x34,0x12}; packet.insert(packet.end(), body.begin(), body.end());
    return send(peer, packet);
}
int RdpDisplayFixture::read(HANDLE channel, const BYTE* p, size_t size) {
    std::lock_guard lock(mutex);
    if (channel != handle || !handle) return 0;
    if (!p || size < 1 || size > 1024) return -1;
    const auto command = p[0] >> 4;
    if (command == 5 && size == 4) { stats[1]++; return 1; }
    const auto idBytes = (p[0] & 3) == 0 ? 1u : (p[0] & 3) == 1 ? 2u : 4u;
    const size_t offset = 1 + idBytes;
    if (size < offset) return -1;
    const auto id = value(p + 1, idBytes);
    if (command == 1 && size == offset + 4) {
        if (id == 0x1234 && value(p + offset, 4) == 0) stats[2]++;
        else if (id == 0x4321 && value(p + offset, 4) != 0) stats[7]++;
        else return -1;
        return 1;
    }
    if (command == 4 && id == 0x1234 && size == offset) return 1;
    if (command != 3 || id != 0x1234 || size != offset + 56) return -1;
    p += offset;
    if (value(p,4) != 2 || value(p+4,4) != 56 || value(p+8,4) != 40 || value(p+12,4) != 1
        || value(p+16,4) != 1 || value(p+20,4) || value(p+24,4)
        || value(p+44,4) || value(p+48,4) != 100 || value(p+52,4) != 100) stats[6]++;
    stats[3]++; stats[4] = value(p+28,4); stats[5] = value(p+32,4);
    return 1;
}
std::array<jint, 8> RdpDisplayFixture::inspect() { std::lock_guard lock(mutex); return stats; }
