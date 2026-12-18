#include "rdp-addins.h"
#include <freerdp/addin.h>
#include <freerdp/dvc.h>
#include <freerdp/client/rdpsnd.h>
#include <cstring>

extern "C" UINT VCAPITYPE aaudio_freerdp_rdpsnd_client_subsystem_entry(PFREERDP_RDPSND_DEVICE_ENTRY_POINTS);
extern "C" UINT VCAPITYPE disp_DVCPluginEntry(IDRDYNVC_ENTRY_POINTS*);
namespace terma {
namespace {
PVIRTUALCHANNELENTRY backend(LPCSTR name, LPCSTR subsystem, LPCSTR type, DWORD flags) {
    // Fixed compiled entries only. No filesystem addin or user-supplied name.
    if (!name || type) return nullptr;
    if (!std::strcmp(name, "disp") && !subsystem && flags == FREERDP_ADDIN_CHANNEL_DYNAMIC)
        return reinterpret_cast<PVIRTUALCHANNELENTRY>(disp_DVCPluginEntry);
    if (!std::strcmp(name, "rdpsnd") && subsystem && !std::strcmp(subsystem, "aaudio")
        && flags == (FREERDP_ADDIN_CHANNEL_STATIC | FREERDP_ADDIN_CHANNEL_ENTRYEX))
        return reinterpret_cast<PVIRTUALCHANNELENTRY>(aaudio_freerdp_rdpsnd_client_subsystem_entry);
    return nullptr;
}
}
void registerRdpAddins() { (void)freerdp_register_addin_provider(backend, 0); }
}
