#pragma once
#include <jni.h>
#include <freerdp/peer.h>
#include <array>
#include <mutex>
#include <vector>
/** Independent raw DRDYNVC/DISP encoder, confined to the instrumentation APK. */
class RdpDisplayFixture {
public:
    void reset();
    bool open(freerdp_peer* peer);
    void close(freerdp_peer* peer);
    void command(int value);
    bool pump(freerdp_peer* peer);
    int read(HANDLE channel, const BYTE* data, size_t size);
    std::array<jint, 8> inspect();
private:
    std::mutex mutex;
    HANDLE handle = nullptr;
    int pending = 0;
    std::array<jint, 8> stats{};
    bool send(freerdp_peer* peer, const std::vector<BYTE>& packet);
};
