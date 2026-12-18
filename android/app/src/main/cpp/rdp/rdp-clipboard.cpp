#include "rdp-clipboard.h"
#include "rdp-channel.h"
#include <freerdp/channels/channels.h>
#include <openssl/crypto.h>
#include <winpr/wtypes.h>
#include <winpr/synch.h>
#include <cstring>

extern "C" BOOL VCAPITYPE cliprdr_VirtualChannelEntryEx(PCHANNEL_ENTRY_POINTS_EX, PVOID);

namespace terma {
namespace {
UINT16 word(const BYTE* p) { return static_cast<UINT16>(p[0] | p[1] << 8); }
UINT32 dword(const BYTE* p) { return word(p) | static_cast<UINT32>(word(p + 2)) << 16; }
bool allowed(const std::vector<BYTE>& bytes) {
    if (bytes.size() < 8 || dword(bytes.data() + 4) != bytes.size() - 8) return false;
    switch (word(bytes.data())) {
        case CB_MONITOR_READY: case CB_FORMAT_LIST_RESPONSE: return bytes.size() == 8;
        case CB_FORMAT_DATA_REQUEST: return bytes.size() == 12;
        case CB_FORMAT_DATA_RESPONSE: return bytes.size() <= 8 + 65536;
        case CB_FORMAT_LIST: return bytes.size() <= 8 + 4096;
        case CB_CLIP_CAPS:
            // One general capability has one completion callback. No file / lock features.
            return bytes.size() == 24 && word(bytes.data() + 8) == 1
                && word(bytes.data() + 12) == CB_CAPSTYPE_GENERAL && word(bytes.data() + 14) == 12;
        default: return false;
    }
}
}

RdpClipboard::~RdpClipboard() {
    stop();
    if (!fragments.empty()) OPENSSL_cleanse(fragments.data(), fragments.size());
}
void RdpClipboard::wipe(std::u16string& text) {
    if (!text.empty()) OPENSSL_cleanse(text.data(), text.size() * sizeof(char16_t));
    text.clear();
}
bool RdpClipboard::valid(const std::u16string& value) {
    if (value.size() > MAX_UNITS) return false;
    for (size_t i = 0; i < value.size(); i++) {
        const auto c = value[i];
        if (!c) return false;
        if (c >= 0xd800 && c <= 0xdbff) {
            if (++i == value.size() || value[i] < 0xdc00 || value[i] > 0xdfff) return false;
        } else if (c >= 0xdc00 && c <= 0xdfff) return false;
    }
    return true;
}
void RdpClipboard::clearText() {
    wipe(outgoing); wipe(incoming);
    outgoingPresent = incomingPresent = false;
}
void RdpClipboard::expire() {
    const auto now = Clock::now();
    if (outgoingPresent && now >= outgoingDeadline) {
        wipe(outgoing); outgoingPresent = false; announce = true;
    }
    if (incomingPresent && now >= incomingDeadline) {
        wipe(incoming); incomingPresent = false;
    }
    if (requested && now >= deadline) {
        // CLIPRDR data responses carry no request ID. Disable requests for this
        // connection rather than attributing a late response to another click.
        requested = requestSent = false; failed = true; wipe(incoming); incomingPresent = false;
    }
}
bool RdpClipboard::attach(freerdp* instance) {
    auto* context = instance->context;
    return freerdp_channels_client_load_ex(context->channels, context->settings,
        cliprdr_VirtualChannelEntryEx, nullptr) == 0;
}
void RdpClipboard::bind(CliprdrClientContext* context) {
    // The static interface is published only after VirtualChannelOpenEx, after
    // PostConnect. Bind from ChannelConnected before processing transport data.
    channel = context;
    channel->custom = this;
    channel->ServerCapabilities = capabilities;
    channel->MonitorReady = monitor;
    channel->ServerFormatList = formats;
    channel->ServerFormatListResponse = formatsResponse;
    channel->ServerFormatDataRequest = dataRequest;
    channel->ServerFormatDataResponse = dataResponse;
}
bool RdpClipboard::receive(freerdp* instance, UINT16 id, const BYTE* data, size_t size,
    UINT32 flags, size_t total) {
    if (id != freerdp_channels_get_id_by_name(instance, CLIPRDR_SVC_CHANNEL_NAME)
        || !data || !size || total < 8 || total > 65544 || size > total) return false;
    std::unique_lock lock(mutex);
    if (stopped) return false;
    if (flags & CHANNEL_FLAG_FIRST) {
        if (expected) return false;
        expected = total; fragments.clear();
    }
    if (!expected || expected != total || size > expected - fragments.size()) return false;
    fragments.insert(fragments.end(), data, data + size);
    if (!(flags & CHANNEL_FLAG_LAST)) return fragments.size() < expected;
    expected = 0;
    if (fragments.size() != total || !allowed(fragments)) return false;
    completed = false;
    // Keep at most one complete message queued in the upstream worker. The
    // callback replies by queuing channel writes; it never waits on this thread.
    lock.unlock();
    const bool ok = freerdp_channels_data(instance, id, fragments.data(), fragments.size(),
        CHANNEL_FLAG_FIRST | CHANNEL_FLAG_LAST, fragments.size());
    lock.lock();
    const bool done = ok && processed.wait_for(lock, std::chrono::seconds(2), [&] { return completed || stopped; });
    OPENSSL_cleanse(fragments.data(), fragments.size()); fragments.clear();
    const bool accepted = done && !stopped;
    lock.unlock();
    return accepted && flushRdpReplies(instance);
}
RdpClipboard& RdpClipboard::owner(CliprdrClientContext* context) {
    return *static_cast<RdpClipboard*>(context->custom);
}
RdpClipboard::Completion::~Completion() {
    std::lock_guard lock(owner.mutex);
    owner.completed = true; owner.processed.notify_all();
}
UINT RdpClipboard::capabilities(CliprdrClientContext* context, const CLIPRDR_CAPABILITIES*) {
    Completion done{owner(context)};
    return CHANNEL_RC_OK;
}
UINT RdpClipboard::monitor(CliprdrClientContext* context, const CLIPRDR_MONITOR_READY*) {
    auto& self = owner(context); Completion done{self};
    CLIPRDR_GENERAL_CAPABILITY_SET general{CB_CAPSTYPE_GENERAL, 12, CB_CAPS_VERSION_2, CB_USE_LONG_FORMAT_NAMES};
    CLIPRDR_CAPABILITIES caps{};
    caps.cCapabilitiesSets = 1;
    caps.capabilitySets = reinterpret_cast<CLIPRDR_CAPABILITY_SET*>(&general);
    const auto result = context->ClientCapabilities(context, &caps);
    std::lock_guard lock(self.mutex);
    if (result == CHANNEL_RC_OK && !self.stopped) { self.ready = true; self.announce = true; }
    return result;
}
UINT RdpClipboard::formats(CliprdrClientContext* context, const CLIPRDR_FORMAT_LIST* list) {
    auto& self = owner(context); Completion done{self};
    if (list->numFormats > 64) return ERROR_INVALID_DATA;
    {
        std::lock_guard lock(self.mutex);
        self.remoteText = false;
        for (UINT32 i = 0; i < list->numFormats; i++)
            if (list->formats[i].formatId == CF_UNICODETEXT) self.remoteText = true;
        // No automatic request and no OS clipboard notification.
    }
    CLIPRDR_FORMAT_LIST_RESPONSE response{{CB_FORMAT_LIST_RESPONSE, CB_RESPONSE_OK, 0}};
    return context->ClientFormatListResponse(context, &response);
}
UINT RdpClipboard::formatsResponse(CliprdrClientContext* context, const CLIPRDR_FORMAT_LIST_RESPONSE* response) {
    auto& self = owner(context); Completion done{self};
    if (response->common.msgFlags & CB_RESPONSE_FAIL) {
        std::lock_guard lock(self.mutex);
        self.wipe(self.outgoing); self.outgoingPresent = false;
    }
    return CHANNEL_RC_OK;
}
UINT RdpClipboard::dataRequest(CliprdrClientContext* context, const CLIPRDR_FORMAT_DATA_REQUEST* request) {
    auto& self = owner(context); Completion done{self};
    std::vector<BYTE> bytes;
    {
        std::lock_guard lock(self.mutex); self.expire();
        if (!self.stopped && self.outgoingPresent && request->requestedFormatId == CF_UNICODETEXT) {
            bytes.resize((self.outgoing.size() + 1) * 2, 0);
            for (size_t i = 0; i < self.outgoing.size(); i++) {
                bytes[i * 2] = self.outgoing[i] & 255; bytes[i * 2 + 1] = self.outgoing[i] >> 8;
            }
            self.wipe(self.outgoing); self.outgoingPresent = false;
        }
    }
    CLIPRDR_FORMAT_DATA_RESPONSE response{{CB_FORMAT_DATA_RESPONSE,
        static_cast<UINT16>(bytes.empty() ? CB_RESPONSE_FAIL : CB_RESPONSE_OK),
        static_cast<UINT32>(bytes.size())}, bytes.empty() ? nullptr : bytes.data()};
    const auto result = context->ClientFormatDataResponse(context, &response);
    if (!bytes.empty()) OPENSSL_cleanse(bytes.data(), bytes.size());
    return result;
}
UINT RdpClipboard::dataResponse(CliprdrClientContext* context, const CLIPRDR_FORMAT_DATA_RESPONSE* response) {
    auto& self = owner(context); Completion done{self};
    std::lock_guard lock(self.mutex); self.expire();
    if (self.stopped || !self.requested || !self.requestSent || self.failed) return CHANNEL_RC_OK;
    self.requested = self.requestSent = false;
    const auto length = response->common.dataLen;
    const auto* bytes = response->requestedFormatData;
    if (response->common.msgFlags != CB_RESPONSE_OK || !bytes || length < 2
        || length > 65536 || length % 2 || word(bytes + length - 2) != 0) {
        self.failed = true; return CHANNEL_RC_OK;
    }
    std::u16string value(length / 2 - 1, 0);
    for (size_t i = 0; i < value.size(); i++) value[i] = word(bytes + i * 2);
    if (!valid(value)) { wipe(value); self.failed = true; return CHANNEL_RC_OK; }
    wipe(self.incoming); self.incoming.swap(value); self.incomingPresent = true; wipe(value);
    self.incomingDeadline = Clock::now() + std::chrono::seconds(30);
    return CHANNEL_RC_OK;
}
bool RdpClipboard::pump() {
    std::lock_guard lock(mutex); expire();
    if (stopped || !ready) return true;
    if (announce) {
        CLIPRDR_FORMAT format{CF_UNICODETEXT, nullptr};
        CLIPRDR_FORMAT_LIST list{};
        list.numFormats = outgoingPresent ? 1 : 0; list.formats = outgoingPresent ? &format : nullptr;
        if (channel->ClientFormatList(channel, &list) != CHANNEL_RC_OK) return false;
        announce = false;
    }
    if (requested && !requestSent) {
        CLIPRDR_FORMAT_DATA_REQUEST request{{}, CF_UNICODETEXT};
        if (channel->ClientFormatDataRequest(channel, &request) != CHANNEL_RC_OK) return false;
        requestSent = true;
    }
    return true;
}
bool RdpClipboard::send(const std::u16string& value) {
    if (!valid(value)) return false;
    std::lock_guard lock(mutex); expire();
    if (stopped || !ready) return false;
    wipe(outgoing); outgoing = value; outgoingPresent = true; announce = true;
    outgoingDeadline = Clock::now() + std::chrono::seconds(30);
    return true;
}
bool RdpClipboard::request() {
    std::lock_guard lock(mutex); expire();
    if (stopped || !ready || !remoteText || requested || failed || incomingPresent) return false;
    requested = true; requestSent = false;
    deadline = Clock::now() + std::chrono::seconds(10);
    return true;
}
void RdpClipboard::cancel() {
    std::lock_guard lock(mutex);
    if (requested && requestSent) failed = true; // No wire request ID: late data must never be reused.
    requested = requestSent = false; clearText(); announce = true;
}
void RdpClipboard::stop() {
    std::lock_guard lock(mutex);
    stopped = true; ready = remoteText = false;
    requested = requestSent = false; clearText(); processed.notify_all();
}
std::array<int, 5> RdpClipboard::status() {
    std::lock_guard lock(mutex); expire();
    return {ready && !stopped, remoteText && !stopped, requested, incomingPresent, failed};
}
bool RdpClipboard::take(std::u16string& value) {
    std::lock_guard lock(mutex); expire();
    if (stopped || !incomingPresent) return false;
    value.swap(incoming); incomingPresent = false;
    return true;
}
}
