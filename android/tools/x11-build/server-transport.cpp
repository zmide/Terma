// Private authenticated Unix transport shared by the native session and instrumentation. Never binds IP or abstract sockets.
#include <dix-config.h>
#include <X11/Xauth.h>
#include <X11/Xproto.h>
#include <X11/X.h>
#include <X11/extensions/securproto.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <initializer_list>
#include <array>
extern "C" {
#include <os.h>
}

static char authority[192], socketPath[sizeof(sockaddr_un::sun_path)];

int preparePrivateX11Transport(const char* run) {
    if (snprintf(socketPath, sizeof(socketPath), "%s/client.sock", run) >= static_cast<int>(sizeof(socketPath)) ||
        snprintf(authority, sizeof(authority), "%s/authority", run) >= static_cast<int>(sizeof(authority))) return -30;
    unsigned char cookie[16];
    int random = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (random < 0) return -31;
    const ssize_t received = read(random, cookie, sizeof(cookie));
    close(random);
    if (received != sizeof(cookie)) return -32;
    int fd = open(authority, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) return -33;
    FILE* output = fdopen(fd, "wb");
    if (!output) { close(fd); return -34; }
    Xauth record{};
    record.family = FamilyWild;
    record.number_length = 2; record.number = const_cast<char*>("91");
    record.name_length = 18; record.name = const_cast<char*>("MIT-MAGIC-COOKIE-1");
    record.data_length = sizeof(cookie); record.data = reinterpret_cast<char*>(cookie);
    const bool written = XauWriteAuth(output, &record) != 0;
    memset(cookie, 0, sizeof(cookie));
    const int closed = fclose(output);
    if (!written || closed != 0) return -35;
    // CheckAuthorization loads this record and disables local-host authorization fallback.
    InitAuthorization(authority);
    return 0;
}

int installPrivateX11Transport() {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -36;
    sockaddr_un address{};
    address.sun_family = AF_UNIX;
    memcpy(address.sun_path, socketPath, strlen(socketPath) + 1);
    if (bind(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0 ||
        chmod(socketPath, 0600) != 0 || listen(fd, 4) != 0) {
        close(fd); return -37;
    }
    // Reuse Xtrans's normal client authorization. AddClientOnOpenFD would bypass cookies.
    if (unsetenv("DISPLAY") != 0) { close(fd); return -38; }
    ListenOnOpenFD(fd, 0);
    return 0;
}

static bool transfer(int fd, void* bytes, size_t count, bool sending) {
    auto* data = static_cast<unsigned char*>(bytes);
    while (count) {
        ssize_t result = sending ? send(fd, data, count, MSG_NOSIGNAL) : recv(fd, data, count, 0);
        if (result <= 0) return false;
        data += result;
        count -= result;
    }
    return true;
}

static uint16_t little16(const unsigned char* bytes) {
    return static_cast<uint16_t>(bytes[0]) | static_cast<uint16_t>(bytes[1]) << 8;
}

static int setupClient(int fd, int variant, const Xauth* auth, unsigned char* setup, size_t& root) {
    unsigned char request[48] = {'l', 0, 11, 0};
    size_t size = 12;
    if (variant != 0) {
        request[6] = 18; request[8] = 16;
        memcpy(request + 12, "MIT-MAGIC-COOKIE-1", 18);
        memcpy(request + 32, auth->data, 16);
        if (variant == 1) request[32] ^= 0xff;
        size = sizeof(request);
    }
    if (!transfer(fd, request, size, true)) return -40;
    unsigned char prefix[8];
    if (!transfer(fd, prefix, sizeof(prefix), false)) return -41;
    const size_t length = static_cast<size_t>(little16(prefix + 6)) * 4;
    if (length > 65536 || little16(prefix + 2) != 11 || little16(prefix + 4) != 0) return -42;
    if (!transfer(fd, setup, length, false)) return -43;
    if (prefix[0] == 0) return 0;
    if (prefix[0] != 1 || length < 32 || setup[20] != 1) return -44;
    root = 32 + ((little16(setup + 16) + 3u) & ~3u) + setup[21] * 8u;
    if (root + 40 > length) return -45;
    return 1;
}

static int connectPrivateClient() {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    timeval timeout{3, 0};
    sockaddr_un address{};
    address.sun_family = AF_UNIX;
    memcpy(address.sun_path, socketPath, strlen(socketPath) + 1);
    if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) != 0 ||
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout)) != 0 ||
        connect(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) {
        close(fd); return -1;
    }
    return fd;
}

// Use the wire protocol so the test proves actual server policy, not build macros.
static int queryExtension(int fd, const char* name, xQueryExtensionReply& reply) {
    struct { xQueryExtensionReq request; char name[12]; } message{};
    const size_t length = strlen(name);
    if (length > sizeof(message.name)) return -90;
    message.request.reqType = X_QueryExtension;
    message.request.length = (sizeof(message.request) + ((length + 3) & ~3u)) / 4;
    message.request.nbytes = length;
    memcpy(message.name, name, length);
    return transfer(fd, &message, message.request.length * 4, true) &&
        transfer(fd, &reply, sizeof(reply), false) && reply.type == 1 ? 0 : -91;
}

#ifdef TERMA_X11_TESTING
#include "server-protocol-checks.inc"
#endif

// The single display owner may hold bounded, independently revocable SSH grants.
// These IDs stay in the native bridge; never return the server master cookie.
static std::array<CARD32, 8> grants{};

static int authenticatedOwner() {
    int input = open(authority, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (input < 0) return -112;
    FILE* stream = fdopen(input, "rb");
    if (!stream) { close(input); return -113; }
    Xauth* record = XauReadAuth(stream);
    const bool complete = fgetc(stream) == EOF && !ferror(stream);
    fclose(stream);
    if (!record) return -114;
    if (!complete || record->data_length != 16 || record->name_length != 18 ||
        memcmp(record->name, "MIT-MAGIC-COOKIE-1", 18)) {
        memset(record->data, 0, record->data_length);
        XauDisposeAuth(record); return -115;
    }
    const int fd = connectPrivateClient();
    unsigned char setup[65536]; size_t root = 0;
    const int connected = fd >= 0 ? setupClient(fd, 2, record, setup, root) : -1;
    memset(record->data, 0, record->data_length); XauDisposeAuth(record);
    if (connected != 1) { if (fd >= 0) close(fd); return -116; }
    return fd;
}

extern "C" __attribute__((visibility("default")))
int termaX11Grant(int trusted, unsigned char* output, size_t capacity) {
    if (trusted < 0 || trusted > 1 || !output) return -110;
    CARD32* slot = nullptr;
    for (auto& id : grants) if (!id) { slot = &id; break; }
    if (!slot) return -119;
    const size_t pathLength = strlen(socketPath);
    if (!pathLength || pathLength > 106 || capacity < pathLength + 22) return -111;
    const int fd = authenticatedOwner();
    if (fd < 0) return fd;
    xQueryExtensionReply extension{};
    if (queryExtension(fd, SECURITY_EXTENSION_NAME, extension) != 0 || !extension.present) {
        close(fd); return -117;
    }
    struct { xSecurityGenerateAuthorizationReq request; char name[20]; CARD32 timeout, trust; } generate{};
    generate.request.reqType = extension.major_opcode;
    generate.request.securityReqType = X_SecurityGenerateAuthorization;
    generate.request.length = sizeof(generate) / 4;
    generate.request.nbytesAuthProto = 18;
    generate.request.valueMask = XSecurityTimeout | XSecurityTrustLevel;
    memcpy(generate.name, "MIT-MAGIC-COOKIE-1", 18);
    generate.timeout = 600;
    generate.trust = trusted ? XSecurityClientTrusted : XSecurityClientUntrusted;
    xSecurityGenerateAuthorizationReply result{};
    unsigned char cookie[16]{};
    const bool success = transfer(fd, &generate, sizeof(generate), true) &&
        transfer(fd, &result, sizeof(result), false) && result.type == 1 &&
        result.authId != 0 && result.dataLength == sizeof(cookie) && result.length == 4 &&
        transfer(fd, cookie, sizeof(cookie), false);
    close(fd);
    if (!success) { memset(cookie, 0, sizeof(cookie)); return -118; }
    *slot = result.authId;
    output[0] = trusted; output[1] = static_cast<unsigned char>(pathLength);
    memcpy(output + 2, socketPath, pathLength);
    memcpy(output + 2 + pathLength, cookie, sizeof(cookie));
    // Explicit little-endian framing, independent of the JNI host's integer layout.
    for (size_t i = 0; i < 4; ++i) output[18 + pathLength + i] = result.authId >> (i * 8);
    memset(cookie, 0, sizeof(cookie));
    return static_cast<int>(22 + pathLength);
}

extern "C" __attribute__((visibility("default")))
int termaX11Revoke(uint32_t id) {
    CARD32* slot = nullptr;
    for (auto& owned : grants) if (owned && owned == id) { slot = &owned; break; }
    if (!slot) return -120;
    const int fd = authenticatedOwner();
    if (fd < 0) return fd;
    xQueryExtensionReply extension{};
    if (queryExtension(fd, SECURITY_EXTENSION_NAME, extension) != 0 || !extension.present) {
        close(fd); return -117;
    }
    xSecurityRevokeAuthorizationReq revoke{extension.major_opcode, X_SecurityRevokeAuthorization, 2, id};
    xReq sync{X_GetInputFocus, 0, 1};
    xGetInputFocusReply reply{};
    const bool received = transfer(fd, &revoke, sizeof(revoke), true) &&
        transfer(fd, &sync, sizeof(sync), true) && transfer(fd, &reply, sizeof(reply), false);
    // Expired SECURITY grants already disconnected their clients. BadAuthorization
    // is safe only after consuming the following synchronization reply.
    bool success = received && reply.type == 1 && reply.sequenceNumber == 3;
    if (received && reply.type == 0) {
        const auto* error = reinterpret_cast<const xError*>(&reply);
        if (error->errorCode == extension.first_error && error->majorCode == extension.major_opcode &&
            error->minorCode == X_SecurityRevokeAuthorization && error->sequenceNumber == 2)
            success = transfer(fd, &reply, sizeof(reply), false) && reply.type == 1 && reply.sequenceNumber == 3;
    }
    close(fd);
    if (!success) return -121;
    *slot = 0;
    return 0;
}
