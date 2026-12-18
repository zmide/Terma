#pragma once
#include <jni.h>
#include <freerdp/peer.h>
#include <mutex>
#include <vector>
#include <array>

/** Test-only independent wire peer, deliberately does not use the client adapter. */
class RdpClipboardFixture {
public:
    void reset();
    bool open(freerdp_peer* peer);
    void close(freerdp_peer* peer);
    void command(int command, std::vector<BYTE> data);
    bool pump(freerdp_peer* peer);
    int read(HANDLE handle, const BYTE* data, size_t length);
    std::array<jint, 6> inspect();
    std::vector<BYTE> take();
private:
    std::mutex mutex;
    HANDLE handle = nullptr;
    int pending = 0;
    std::vector<BYTE> payload, fragments, received;
    std::array<jint, 6> stats{}; // caps, lists, list ack, data requests, data replies, last reply flags.
    bool send(freerdp_peer*, UINT16 type, UINT16 flags, const std::vector<BYTE>& bytes);
};
