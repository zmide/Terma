// Shared private server lifecycle and Surface ownership. No web bridge or public listener.
#include <dix-config.h>
#include <jni.h>
#include <pthread.h>
#include <dirent.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <stdint.h>
#include <errno.h>
extern "C" {
#include <globals.h>
#include <opaque.h>
}
#include "lorie.h"

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t condition = PTHREAD_COND_INITIALIZER;
static bool attempted = false, ready = false;
static int metadata[4];
static int screenWidth = 1280, screenHeight = 1024;
// Read only during initial screen/renderer setup; dimensions are immutable after startup.
extern "C" int termaX11Width() { return screenWidth; }
extern "C" int termaX11Height() { return screenHeight; }
static bool authenticated = false;
static int transportResult = 0;
int preparePrivateX11Transport(const char* run);
int installPrivateX11Transport();
#ifdef TERMA_X11_TESTING
int checkPrivateX11Authorization(int variant);
#endif

// Reuse the real private activity connection; the redraw loop requires a live peer.
// Drain notifications and close received shared-state descriptors; nothing crosses Binder.
static pthread_mutex_t peerMutex = PTHREAD_MUTEX_INITIALIZER;
static int rendererPeer = -1;
static bool surfaceAttached = false;
static bool pressedKeys[256]{};
static bool pressedButtons[4]{};
static void* drainRenderer(void* value) {
    const int fd = static_cast<int>(reinterpret_cast<intptr_t>(value));
    char bytes[1024];
    alignas(cmsghdr) char control[CMSG_SPACE(16 * sizeof(int))];
    iovec buffer{bytes, sizeof(bytes)};
    for (;;) {
        msghdr message{};
        message.msg_iov = &buffer; message.msg_iovlen = 1;
        message.msg_control = control; message.msg_controllen = sizeof(control);
        const ssize_t received = recvmsg(fd, &message, MSG_CMSG_CLOEXEC);
        if (received < 0 && errno == EINTR) continue;
        if (received <= 0) break;
        for (cmsghdr* item = CMSG_FIRSTHDR(&message); item; item = CMSG_NXTHDR(&message, item)) {
            if (item->cmsg_level != SOL_SOCKET || item->cmsg_type != SCM_RIGHTS) continue;
            if (item->cmsg_len < CMSG_LEN(0)) continue;
            const size_t count = (item->cmsg_len - CMSG_LEN(0)) / sizeof(int);
            const int* descriptors = reinterpret_cast<const int*>(CMSG_DATA(item));
            for (size_t index = 0; index < count; ++index) close(descriptors[index]);
        }
    }
    pthread_mutex_lock(&peerMutex);
    if (rendererPeer == fd) {
        rendererPeer = -1; surfaceAttached = false;
        memset(pressedKeys, 0, sizeof(pressedKeys));
        memset(pressedButtons, 0, sizeof(pressedButtons));
    }
    close(fd);
    pthread_mutex_unlock(&peerMutex);
    return nullptr;
}

// Caller holds peerMutex. A partial frame retires the stream rather than corrupting input.
static bool sendRendererEvent(const lorieEvent& event) {
    const char* bytes = reinterpret_cast<const char*>(&event);
    size_t remaining = sizeof(event);
    while (remaining) {
        const ssize_t sent = send(rendererPeer, bytes, remaining, MSG_NOSIGNAL | MSG_DONTWAIT);
        if (sent < 0 && errno == EINTR) continue;
        if (sent <= 0) {
            surfaceAttached = false;
            shutdown(rendererPeer, SHUT_RDWR);
            return false;
        }
        bytes += sent; remaining -= sent;
    }
    return true;
}

// A Surface loss must not leave modifiers or mouse buttons held after reattachment.
static bool releasePressedInput() {
    for (int key = 8; key <= 255; ++key) if (pressedKeys[key]) {
        lorieEvent event{};
        event.key = {EVENT_KEY, static_cast<uint16_t>(key), 0};
        if (!sendRendererEvent(event)) return false;
        pressedKeys[key] = false;
    }
    for (int button = 1; button <= 3; ++button) if (pressedButtons[button]) {
        lorieEvent event{};
        event.mouse = {EVENT_MOUSE, 0, 0, static_cast<uint8_t>(button), 0, 0};
        if (!sendRendererEvent(event)) return false;
        pressedButtons[button] = false;
    }
    return true;
}

// Narrow native input ABI. It cannot send arbitrary upstream control or clipboard events.
// Coordinates use the configured native screen; the Android surface owner maps its viewport.
extern "C" __attribute__((visibility("default")))
int termaX11Input(int type, int code, int value, int x, int y) {
    lorieEvent event{};
    if (type == 1 && code == 0 && value == 0 && x >= 0 && x < screenWidth && y >= 0 && y < screenHeight)
        event.mouse = {EVENT_MOUSE, static_cast<float>(x), static_cast<float>(y), 0, 0, 0};
    else if (type == 2 && code >= 1 && code <= 3 && value >= 0 && value <= 1 && x == 0 && y == 0)
        event.mouse = {EVENT_MOUSE, 0, 0, static_cast<uint8_t>(code), static_cast<uint8_t>(value), 0};
    else if (type == 3 && code >= 8 && code <= 255 && value >= 0 && value <= 1 && x == 0 && y == 0)
        event.key = {EVENT_KEY, static_cast<uint16_t>(code), static_cast<uint8_t>(value)};
    else if (type == 4 && code == 0 && value == 0 && x >= -960 && x <= 960 &&
             y >= -960 && y <= 960 && (x != 0 || y != 0))
        // The upstream event uses detail 4 for scroll axes, not X button 4.
        event.mouse = {EVENT_MOUSE, static_cast<float>(x), static_cast<float>(y), 4, 0, 0};
    else if (type == 5 && code >= 32 && code <= 0x10ffff && !(code >= 0x7f && code <= 0x9f) &&
             !(code >= 0xd800 && code <= 0xdfff) && value == 0 && x == 0 && y == 0)
        event.unicode = {EVENT_UNICODE, static_cast<uint32_t>(code)};
    else return -82;
    pthread_mutex_lock(&peerMutex);
    if (rendererPeer < 0 || !surfaceAttached) { pthread_mutex_unlock(&peerMutex); return -80; }
    if (type == 5 && !releasePressedInput()) { pthread_mutex_unlock(&peerMutex); return -81; }
    const bool sent = sendRendererEvent(event);
    if (sent && type == 2) pressedButtons[code] = value != 0;
    if (sent && type == 3) pressedKeys[code] = value != 0;
    pthread_mutex_unlock(&peerMutex);
    return sent ? 0 : -81;
}

#ifdef TERMA_X11_TESTING
int sendPrivateX11FixtureInput() {
    pthread_mutex_lock(&peerMutex);
    if (rendererPeer < 0) { pthread_mutex_unlock(&peerMutex); return -80; }
    lorieEvent events[5]{};
    events[0].mouse = {EVENT_MOUSE, 192.f, 160.f, 0, 0, 0};
    events[1].mouse = {EVENT_MOUSE, 0, 0, 1, 1, 0};
    events[2].mouse = {EVENT_MOUSE, 0, 0, 1, 0, 0};
    events[3].key = {EVENT_KEY, 38, 1};
    events[4].key = {EVENT_KEY, 38, 0};
    const char* bytes = reinterpret_cast<const char*>(events);
    size_t pending = sizeof(events);
    while (pending) {
        const ssize_t sent = send(rendererPeer, bytes, pending, MSG_NOSIGNAL);
        if (sent < 0 && errno == EINTR) continue;
        if (sent <= 0) { pthread_mutex_unlock(&peerMutex); return -81; }
        bytes += sent; pending -= sent;
    }
    pthread_mutex_unlock(&peerMutex);
    return 0;
}

#endif

extern "C" __attribute__((visibility("default")))
int termaX11Surface(ANativeWindow* window) {
    pthread_mutex_lock(&mutex);
    const bool allowed = ready && authenticated && transportResult == 0;
    pthread_mutex_unlock(&mutex);
    if (!allowed || (window && (ANativeWindow_getWidth(window) < 64 ||
        ANativeWindow_getHeight(window) < 64 ||
        ANativeWindow_getWidth(window) > (screenWidth > 2048 ? screenWidth : 2048) ||
        ANativeWindow_getHeight(window) > (screenHeight > 2048 ? screenHeight : 2048) ||
        static_cast<int64_t>(ANativeWindow_getWidth(window)) * ANativeWindow_getHeight(window) > 16777216))) {
        if (window) ANativeWindow_release(window);
        return -61;
    }
    pthread_mutex_lock(&peerMutex);
    if (rendererPeer >= 0 && surfaceAttached && !releasePressedInput()) {
        pthread_mutex_unlock(&peerMutex);
        if (window) ANativeWindow_release(window);
        return -64;
    }
    surfaceAttached = false;
    if (window && rendererPeer < 0) {
        rendererPeer = lorieCreateXConnection();
        pthread_t consumer;
        timeval timeout{3, 0};
        if (rendererPeer < 0 || setsockopt(rendererPeer, SOL_SOCKET, SO_SNDTIMEO,
                &timeout, sizeof(timeout)) != 0 || pthread_create(&consumer, nullptr, drainRenderer,
                reinterpret_cast<void*>(static_cast<intptr_t>(rendererPeer))) != 0) {
            if (rendererPeer >= 0) close(rendererPeer);
            rendererPeer = -1;
            pthread_mutex_unlock(&peerMutex);
            ANativeWindow_release(window);
            return -64;
        }
        pthread_detach(consumer);
    }
    pthread_mutex_unlock(&peerMutex);
    // Upstream takes the acquired reference and waits for EGL detach before returning.
    lorieWindowChanged(window);
    pthread_mutex_lock(&peerMutex);
    surfaceAttached = window != nullptr && rendererPeer >= 0;
    pthread_mutex_unlock(&peerMutex);
    return 0;
}

extern "C" void termaX11Ready(int width, int height, int minimum, int maximum) {
    const int result = authenticated ? installPrivateX11Transport() : 0;
    pthread_mutex_lock(&mutex);
    transportResult = result;
    metadata[0] = width; metadata[1] = height;
    metadata[2] = minimum; metadata[3] = maximum;
    ready = true;
    pthread_cond_broadcast(&condition);
    pthread_mutex_unlock(&mutex);
}

static bool privateDirectory(const char* path) {
    struct stat info{};
    return path && path[0] == '/' && strlen(path) < 160 && lstat(path, &info) == 0 &&
        S_ISDIR(info.st_mode) && info.st_uid == getuid() && !(info.st_mode & 0077);
}

static int startServer(const char* root, JavaVM* vm, bool transport) {
    if (attempted || !privateDirectory(root)) return -1;
    attempted = true;
    char run[192];
    snprintf(run, sizeof(run), "%s/run", root);
    if (mkdir(run, 0700) != 0 || !privateDirectory(run)) return -2;
    umask(0077);
    authenticated = transport;
    if (authenticated) {
        const int result = preparePrivateX11Transport(run);
        if (result != 0) return result;
    }
    const char* variables[] = {"TERMUX_X11_DEBUG", "TERMUX_X11_XSTARTUP", "XSTARTUP_LD_PRELOAD",
                                "XSTARTUP_LD_LIBRARY_PATH", "XSTARTUP_CLASSPATH", "LD_PRELOAD"};
    for (const char* variable : variables)
        if (unsetenv(variable) != 0) return -3;
    if (setenv("TMPDIR", run, 1) != 0 || setenv("XKB_CONFIG_ROOT", root, 1) != 0) return -3;
    NoListenAll = TRUE;
    static char program[] = "Xlorie", display[] = ":91", noListen[] = "-nolisten",
        tcp[] = "tcp", unixSocket[] = "unix", noReset[] = "-noreset", noLock[] = "-nolock",
        font[] = "-fp", builtins[] = "built-ins", legacy[] = "-legacy-drawing", noDri[] = "-disable-dri3";
    static char* arguments[] = {program, display, noListen, tcp, noListen, unixSocket,
                               noReset, noLock, font, builtins, legacy, noDri, nullptr};
    static const lorieServerHost host = { [](){}, [](){}, [](const char*){} };
    return lorieStartServer(12, arguments, vm, &host) ? 0 : -4;
}

extern "C" __attribute__((visibility("default")))
int termaX11Start(const char* root, JavaVM* vm) {
    return startServer(root, vm, true);
}

extern "C" __attribute__((visibility("default")))
int termaX11StartSized(const char* root, JavaVM* vm, int width, int height) {
    if (attempted || width < 640 || width > 8192 || height < 480 || height > 8192 ||
        static_cast<int64_t>(width) * height > 16777216) return -12;
    screenWidth = width; screenHeight = height;
    return startServer(root, vm, true);
}

extern "C" __attribute__((visibility("default")))
int termaX11Await(int* output) {
    if (!attempted || !output) return -5;
    timespec deadline{};
    if (clock_gettime(CLOCK_REALTIME, &deadline) != 0) return -8;
    deadline.tv_sec += 12;
    pthread_mutex_lock(&mutex);
    while (!ready) {
        if (pthread_cond_timedwait(&condition, &mutex, &deadline) != 0) {
            pthread_mutex_unlock(&mutex); return -9;
        }
    }
    memcpy(output, metadata, sizeof(metadata));
    const int transport = transportResult;
    pthread_mutex_unlock(&mutex);
    return transport;
}

#ifdef TERMA_X11_TESTING
// Inspect this process's descriptors, including UDP and abstract Unix sockets.
static int socketCounts(int* listeners, int* network) {
    DIR* directory = opendir("/proc/self/fd");
    if (!directory) return -6;
    *listeners = *network = 0;
    while (dirent* entry = readdir(directory)) {
        char* end = nullptr;
        long value = strtol(entry->d_name, &end, 10);
        if (!end || *end || value < 0 || value > INT_MAX) continue;
        int accepts = 0;
        socklen_t size = sizeof(accepts);
        if (getsockopt(static_cast<int>(value), SOL_SOCKET, SO_ACCEPTCONN, &accepts, &size) != 0) continue;
        if (accepts) ++*listeners;
        sockaddr_storage address{};
        size = sizeof(address);
        if (getsockname(static_cast<int>(value), reinterpret_cast<sockaddr*>(&address), &size) != 0) {
            closedir(directory); return -7;
        }
        if (address.ss_family == AF_INET || address.ss_family == AF_INET6) ++*network;
    }
    closedir(directory);
    return 0;
}

extern "C" __attribute__((visibility("default")))
int termaX11FixtureServer(int action, const char* root, JavaVM* vm, int* output) {
    if (action == 0 || action == 2) return startServer(root, vm, action == 2);
    if (action >= 3 && action <= 9) {
        pthread_mutex_lock(&mutex);
        const bool allowed = ready && authenticated && transportResult == 0;
        pthread_mutex_unlock(&mutex);
        return allowed ? checkPrivateX11Authorization(action - 3) : -10;
    }
    if (action != 1) return -5;
    const int result = termaX11Await(output);
    return result == 0 ? socketCounts(output + 4, output + 5) : result;
}
#endif
