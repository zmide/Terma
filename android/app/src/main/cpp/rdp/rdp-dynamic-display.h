#pragma once
#include <freerdp/freerdp.h>
#include <freerdp/client/disp.h>
#include <array>
#include <chrono>
#include <mutex>
#include <vector>

namespace terma {
/** UI callers only replace one bounded request; all protocol calls belong to the worker. */
class RdpDynamicDisplay {
public:
    bool attach(freerdp* instance);
    void bind(DispClientContext* context);
    void unbind();
    bool receive(freerdp* instance, UINT16 id, const BYTE* data, size_t size, UINT32 flags, size_t total);
    bool request(int width, int height);
    int status(); // 0 disabled/stopped, 1 waiting for server, 2 ready.
    bool pump();
    void stop();
private:
    enum class Packet { INVALID, FORWARD, DISCARD };
    Packet validate(const BYTE* data, size_t size);
    bool capsBytes();
    static UINT caps(DispClientContext* context, UINT32 monitors, UINT32 a, UINT32 b);
    std::mutex mutex;
    DispClientContext* context = nullptr; // Accessed only by the worker.
    int state = 0, pendingWidth = 0, pendingHeight = 0, sentWidth = 0, sentHeight = 0;
    uint64_t maxArea = 0;
    std::chrono::steady_clock::time_point lastSent{};
    std::vector<BYTE> fragments;
    std::array<BYTE, 20> capability{};
    size_t expected = 0, capabilityBytes = 0;
    UINT32 channel = 0;
    bool active = false, capabilitySeen = false;
};
}
