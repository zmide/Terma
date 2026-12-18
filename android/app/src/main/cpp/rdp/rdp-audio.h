#pragma once
#include <freerdp/freerdp.h>
#include <vector>

namespace terma {
/** Worker-owned, bounded PCM16 output only. No microphone, device or dynamic channel. */
class RdpAudio {
public:
    ~RdpAudio();
    bool attach(freerdp* instance);
    bool receive(freerdp* instance, UINT16 id, const BYTE* data, size_t size, UINT32 flags, size_t total);
private:
    std::vector<BYTE> fragments;
    std::vector<UINT16> alignments;
    size_t expected = 0, waveBytes = 0;
    bool formats = false;
    char name[7] = "rdpsnd", output[11] = "sys:aaudio", pcm[11] = "format:pcm", latency[12] = "latency:100";
    char* argv[4] = {name, output, pcm, latency};
    ADDIN_ARGV args{4, argv}; // FreeRDP retains pExtendedData until connection teardown.
    bool validate();
};
}
