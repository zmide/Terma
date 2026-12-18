#pragma once
#include <jni.h>
#include <freerdp/peer.h>
#include <array>
#include <mutex>
#include <vector>

/** Instrumentation-only independent RDPSND encoder and reply decoder. */
class RdpAudioFixture {
public:
    void reset();
    bool open(freerdp_peer* peer);
    void close(freerdp_peer* peer);
    void command(int value);
    bool pump(freerdp_peer* peer);
    int read(HANDLE channel, const BYTE* data, size_t size);
    std::array<jint, 14> inspect();
private:
    std::mutex mutex;
    HANDLE handle = nullptr;
    int pending = 0;
    std::array<jint, 14> stats{};
    std::vector<BYTE> fragments;
    bool send(freerdp_peer* peer, BYTE type, const std::vector<BYTE>& body, int declared = -1);
};
