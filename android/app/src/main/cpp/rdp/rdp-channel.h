#pragma once
#include <freerdp/channels/channels.h>
#include <winpr/synch.h>

namespace terma {
/** Drain bounded replies before accepting another remote channel message. */
inline bool flushRdpReplies(freerdp* instance) {
    const auto event = freerdp_channels_get_event_handle(instance);
    for (int i = 0; i < 4 && WaitForSingleObject(event, 0) == WAIT_OBJECT_0; i++)
        if (freerdp_channels_process_pending_messages(instance) < 0) return false;
    return WaitForSingleObject(event, 0) == WAIT_TIMEOUT;
}
}
