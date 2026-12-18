#pragma once

#include <freerdp/freerdp.h>
#include <freerdp/client/cliprdr.h>
#include <array>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <string>
#include <vector>

namespace terma {
/** Explicit, session-owned Unicode text exchange. Never accesses an OS clipboard. */
class RdpClipboard {
public:
    ~RdpClipboard();
    static constexpr size_t MAX_UNITS = 32767; // 64 KiB UTF-16LE including terminator.
    bool attach(freerdp* instance);
    void bind(CliprdrClientContext* context);
    bool receive(freerdp* instance, UINT16 channelId, const BYTE* data, size_t size,
        UINT32 flags, size_t total);
    bool pump();
    bool send(const std::u16string& value);
    bool request();
    void cancel();
    void stop();
    std::array<int, 5> status();
    bool take(std::u16string& output);
    static bool valid(const std::u16string& value);

private:
    using Clock = std::chrono::steady_clock;
    std::mutex mutex;
    std::condition_variable processed;
    CliprdrClientContext* channel = nullptr; // Only connection / plugin workers dereference.
    bool stopped = false, ready = false, remoteText = false, completed = false;
    bool announce = false, outgoingPresent = false, incomingPresent = false;
    bool requested = false, requestSent = false, failed = false;
    Clock::time_point deadline{}, outgoingDeadline{}, incomingDeadline{};
    std::u16string outgoing, incoming;
    std::vector<BYTE> fragments;
    size_t expected = 0;
    void expire();
    void clearText();
    static void wipe(std::u16string& text);
    struct Completion {
        RdpClipboard& owner;
        ~Completion();
    };
    static RdpClipboard& owner(CliprdrClientContext* context);
    static UINT capabilities(CliprdrClientContext*, const CLIPRDR_CAPABILITIES*);
    static UINT monitor(CliprdrClientContext*, const CLIPRDR_MONITOR_READY*);
    static UINT formats(CliprdrClientContext*, const CLIPRDR_FORMAT_LIST*);
    static UINT formatsResponse(CliprdrClientContext*, const CLIPRDR_FORMAT_LIST_RESPONSE*);
    static UINT dataRequest(CliprdrClientContext*, const CLIPRDR_FORMAT_DATA_REQUEST*);
    static UINT dataResponse(CliprdrClientContext*, const CLIPRDR_FORMAT_DATA_RESPONSE*);
};
}
