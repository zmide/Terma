#include "rdp-audio-fixture.h"
#include <freerdp/freerdp.h>
#include <freerdp/channels/rdpsnd.h>
#include <freerdp/channels/wtsvc.h>

namespace {
UINT16 word(const BYTE* p) { return p[0] | static_cast<UINT16>(p[1]) << 8; }
void word(std::vector<BYTE>& out, UINT16 value) { out.push_back(value & 255); out.push_back(value >> 8); }
void dword(std::vector<BYTE>& out, UINT32 value) { word(out, value & 65535); word(out, value >> 16); }
void format(std::vector<BYTE>& out, UINT16 tag, UINT16 channels, UINT32 rate, UINT16 bits) {
    word(out, tag); word(out, channels); dword(out, rate); dword(out, rate * channels * bits / 8);
    word(out, channels * bits / 8); word(out, bits); word(out, 0);
}
}
void RdpAudioFixture::reset() {
    std::lock_guard lock(mutex); handle = nullptr; pending = 0; stats.fill(0); fragments.clear();
}
bool RdpAudioFixture::open(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    stats[0] = WTSIsChannelJoinedByName(peer, "rdpsnd");
    stats[1] = freerdp_settings_get_bool(peer->context->settings, FreeRDP_AudioPlayback);
    stats[2] = freerdp_settings_get_bool(peer->context->settings, FreeRDP_RemoteConsoleAudio);
    stats[3] = WTSIsChannelJoinedByName(peer, "rdpdr");
    stats[4] = WTSIsChannelJoinedByName(peer, "drdynvc");
    if (stats[0] && !handle) handle = peer->VirtualChannelOpen(peer, "rdpsnd", 0);
    return !stats[0] || handle;
}
void RdpAudioFixture::close(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    if (handle) { (void)peer->VirtualChannelClose(peer, handle); handle = nullptr; }
}
void RdpAudioFixture::command(int value) { std::lock_guard lock(mutex); pending = value; }
bool RdpAudioFixture::send(freerdp_peer* peer, BYTE type, const std::vector<BYTE>& body, int declared) {
    std::vector<BYTE> packet{type, 0};
    word(packet, declared < 0 ? body.size() : declared);
    packet.insert(packet.end(), body.begin(), body.end());
    return peer->VirtualChannelWrite(peer, handle, packet.data(), packet.size()) > 0;
}
bool RdpAudioFixture::pump(freerdp_peer* peer) {
    std::lock_guard lock(mutex);
    const int next = pending; pending = 0;
    if (!next) return true;
    if (!handle) return false;
    if (next == 1 || next == 4 || next == 7) {
        std::vector<BYTE> body;
        dword(body, 3); dword(body, 0xffffffff); dword(body, 0); word(body, 0);
        word(body, next == 4 ? 65 : next == 7 ? 1 : 4);
        body.push_back(0); word(body, 8); body.push_back(0);
        format(body, 1, 2, 48000, 8); // Unsupported PCM8 must not be echoed.
        if (next != 7) {
            format(body, 1, 2, 48000, 16);
            format(body, 2, 2, 44100, 4); // No compressed codecs.
            format(body, 1, 1, 22050, 16);
        }
        return send(peer, SNDC_FORMATS, body);
    }
    if (next == 8) return send(peer, SNDC_TRAINING, {0x34,0x12,0,0});
    if (next == 6) {
        const auto ok = send(peer, SNDC_SETVOLUME, {0,0,0,0});
        if (ok) stats[13]++;
        return ok;
    }
    if (next == 9) return send(peer, SNDC_CLOSE, {});
    if (next == 2 || next == 3 || next == 5 || next == 10) {
        const bool legacy = next == 3;
        const bool mono = next == 10;
        std::vector<BYTE> pcm(legacy || mono ? 1600 : 3200);
        for (size_t i = 0; i < pcm.size(); i += 2) {
            const INT16 value = ((i / 2) % 80 < 40) ? 1800 : -1800;
            pcm[i] = value & 255; pcm[i + 1] = static_cast<UINT16>(value) >> 8;
        }
        std::vector<BYTE> body;
        word(body, 1000); word(body, next == 5 ? 64 : mono || legacy ? 1 : 0);
        body.insert(body.end(), {static_cast<BYTE>(next), 0,0,0});
        if (legacy) {
            body.insert(body.end(), pcm.begin(), pcm.begin() + 4);
            if (!send(peer, SNDC_WAVE, body, 8 + pcm.size())) return false;
            std::fill(pcm.begin(), pcm.begin() + 4, 0);
            return peer->VirtualChannelWrite(peer, handle, pcm.data(), pcm.size()) > 0;
        }
        dword(body, 1000);
        body.insert(body.end(), pcm.begin(), pcm.end());
        return send(peer, SNDC_WAVE2, body);
    }
    return false;
}
int RdpAudioFixture::read(HANDLE channel, const BYTE* data, size_t size) {
    std::lock_guard lock(mutex);
    if (channel != handle) return 0;
    if (!data || size > 65539 - fragments.size()) return -1;
    fragments.insert(fragments.end(), data, data + size);
    if (fragments.size() < 4) return 1;
    const size_t expected = 4 + word(fragments.data() + 2);
    if (fragments.size() > expected) return -1;
    if (fragments.size() < expected) return 1;
    const auto* p = fragments.data();
    if (p[0] == SNDC_FORMATS && expected >= 24) {
        stats[5] = word(p + 18);
        if (expected != 24 + static_cast<size_t>(stats[5]) * 18) return -1;
        for (int i = 0; i < stats[5]; i++) {
            const auto* f = p + 24 + i * 18;
            if (word(f) != 1 || word(f + 14) != 16 || word(f + 16) != 0) stats[12]++;
            stats[10] = f[4] | f[5] << 8 | f[6] << 16 | f[7] << 24;
            stats[11] = word(f + 2);
        }
    } else if (p[0] == SNDC_QUALITYMODE && expected == 8) stats[6]++;
    else if (p[0] == SNDC_TRAINING && expected == 8) {
        stats[7]++; if (word(p + 4) != 0x1234) stats[12]++;
    } else if (p[0] == SNDC_WAVECONFIRM && expected == 8) { stats[8]++; stats[9] = p[6]; }
    else stats[12]++;
    fragments.clear();
    return 1;
}
std::array<jint, 14> RdpAudioFixture::inspect() { std::lock_guard lock(mutex); return stats; }
