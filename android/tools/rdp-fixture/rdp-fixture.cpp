// Instrumentation-only full RDP peer. No screen capture, credentials or listener
// is included in the application APK; Java supplies an owned loopback socket.
#include <jni.h>
#include <freerdp/peer.h>
#include <freerdp/channels/wtsvc.h>
#include <freerdp/freerdp.h>
#include <freerdp/crypto/certificate.h>
#include <freerdp/crypto/privatekey.h>
#include <winpr/synch.h>
#include <winpr/wlog.h>
#include <atomic>
#include <array>
#include <cstring>
#include <vector>
#include <mutex>
#include "../../app/src/main/cpp/rdp/rdp-display.h"
#include "../../app/src/main/cpp/rdp/rdp-pointer-pixels.h"
#include "rdp-clipboard-fixture.h"
#include "rdp-audio-fixture.h"
#include "rdp-display-fixture.h"

namespace {
std::atomic<bool> busy{false}, stopped{false}, activated{false};
std::atomic<int> command{0}, result{0}, paints{0}, keys{0}, texts{0}, pointers{0}, lastText{0}, nla{0}, cursorCommand{0};
std::atomic<int> adminSession{0}, clipboardJoined{0}, desktopWidth{0}, desktopHeight{0};
std::mutex traceMutex;
std::vector<jint> trace;
RdpClipboardFixture clipboard;
RdpAudioFixture audio;
RdpDisplayFixture displayControl;
BOOL record(jint type, jint flags, jint value, jint extra) {
    std::lock_guard lock(traceMutex);
    if (trace.size() >= 2048) return FALSE;
    trace.insert(trace.end(), {type, flags, value, extra});
    return TRUE;
}
BOOL postConnect(freerdp_peer* peer) {
    nla = freerdp_settings_get_bool(peer->context->settings, FreeRDP_NlaSecurity) ? 1 : 0;
    adminSession = freerdp_settings_get_bool(peer->context->settings, FreeRDP_ConsoleSession) ? 1 : 0;
    clipboardJoined = WTSIsChannelJoinedByName(peer, "cliprdr") ? 1 : 0;
    desktopWidth = freerdp_settings_get_uint32(peer->context->settings, FreeRDP_DesktopWidth);
    desktopHeight = freerdp_settings_get_uint32(peer->context->settings, FreeRDP_DesktopHeight);
    return TRUE;
}
BOOL activate(freerdp_peer* peer) {
    activated = true; command = 1;
    if (clipboardJoined && !clipboard.open(peer)) { result = 2; return FALSE; }
    if (!displayControl.open(peer)) { result = 4; return FALSE; }
    if (!audio.open(peer)) { result = 3; return FALSE; }
    return TRUE;
}
int clipboardRead(freerdp_peer*, HANDLE handle, BYTE* data, UINT32 length) {
    const auto display = displayControl.read(handle, data, length);
    if (display) return display;
    const auto output = audio.read(handle, data, length);
    return output ? output : clipboard.read(handle, data, length);
}
BOOL key(rdpInput*, UINT16 flags, UINT8 code) { keys++; return record(1, flags, code, 0); }
BOOL text(rdpInput*, UINT16 flags, UINT16 code) { texts++; lastText = code; return record(3, flags, code, 0); }
BOOL pointer(rdpInput*, UINT16 flags, UINT16 x, UINT16 y) { pointers++; return record(2, flags, x, y); }
BOOL synchronize(rdpInput*, UINT32) { return TRUE; }

bool paint(freerdp_peer* peer) {
    // One small uncompressed bitmap at each corner tests color channels,
    // orientation, frame retention and server-driven resize.
    std::array<BYTE, 32 * 32 * 3> red{}, blue{}, black{};
    for (size_t i = 0; i < red.size(); i += 3) { red[i + 2] = 0xff; blue[i] = 0xff; }
    const auto width = freerdp_settings_get_uint32(peer->context->settings, FreeRDP_DesktopWidth);
    const auto height = freerdp_settings_get_uint32(peer->context->settings, FreeRDP_DesktopHeight);
    BITMAP_DATA rectangles[3] = {};
    for (int i = 0; i < 3; i++) {
        auto& rectangle = rectangles[i];
        rectangle.destLeft = i == 2 ? width / 2 - 16 : i ? width - 32 : 0;
        rectangle.destTop = i == 2 ? height / 2 - 16 : i ? height - 32 : 0;
        rectangle.destRight = rectangle.destLeft + 31;
        rectangle.destBottom = rectangle.destTop + 31;
        rectangle.width = rectangle.height = 32;
        rectangle.bitsPerPixel = 24;
        rectangle.bitmapLength = red.size();
        rectangle.bitmapDataStream = i == 2 ? black.data() : i ? blue.data() : red.data();
    }
    BITMAP_UPDATE update = {3, rectangles, TRUE};
    const auto ok = peer->context->update->BitmapUpdate(peer->context, &update);
    if (ok) paints++;
    return ok;
}

bool cursor(freerdp_peer* peer, int command) {
    auto* context = peer->context;
    auto* update = context->update->pointer;
    if (command == 4 || command == 5) {
        const POINTER_SYSTEM_UPDATE system{static_cast<UINT32>(command == 4 ? SYSPTR_NULL : SYSPTR_DEFAULT)};
        return update->PointerSystem(context, &system);
    }
    if (command == 6) {
        const POINTER_CACHED_UPDATE cached{3};
        return update->PointerCached(context, &cached);
    }
    if (command == 7) {
        const POINTER_POSITION_UPDATE position{0, 0};
        return update->PointerPosition(context, &position);
    }
    if (command == 8) {
        const POINTER_POSITION_UPDATE position{200, 100};
        return update->PointerPosition(context, &position);
    }
    if (command == 10) {
        std::array<BYTE, 96 * 96 * 4> rgba{};
        std::array<BYTE, 12 * 96> mask{};
        for (size_t i = 0; i < rgba.size(); i += 4) {
            rgba[i] = rgba[i + 1] = rgba[i + 3] = 255; // BGRA cyan, with top/bottom equal.
        }
        POINTER_LARGE_UPDATE large{32, 4, 3, 5, 96, 96, mask.size(), rgba.size(), rgba.data(), mask.data()};
        return update->PointerLarge(context, &large);
    }
    if (command == 11) {
        // Classic color pointer: AND=1/XOR=0 makes the first four pixels transparent.
        std::array<BYTE, 16 * 16 * 3> rgb{};
        std::array<BYTE, 2 * 16> mask{};
        for (size_t i = 0; i < rgb.size(); i += 3) rgb[i + 2] = 255;
        for (size_t i = 0; i < 4; i++) { mask[i * 2] = 0xf0; std::memset(rgb.data() + i * 48, 0, 12); }
        POINTER_COLOR_UPDATE color{5, 0, 0, 16, 16, mask.size(), rgb.size(), rgb.data(), mask.data()};
        return update->PointerColor(context, &color);
    }
    if (command == 12) {
        // Monochrome source is top-down, with an opaque white square.
        std::array<BYTE, 2 * 16> bits{}, mask{};
        bits.fill(255);
        POINTER_NEW_UPDATE mono{1, {6, 0, 0, 16, 16, mask.size(), bits.size(), bits.data(), mask.data()}};
        return update->PointerNew(context, &mono);
    }
    if (command == 13 || command == 15) {
        // Both the monochrome and classic-color encodings request background inversion.
        std::array<BYTE, 2 * 16> mask{};
        mask.fill(255);
        std::array<BYTE, 16 * 16 * 3> white{};
        white.fill(255);
        if (command == 13) {
            POINTER_NEW_UPDATE mono{1, {7, 0, 0, 16, 16, mask.size(), mask.size(), mask.data(), mask.data()}};
            return update->PointerNew(context, &mono);
        }
        POINTER_COLOR_UPDATE color{8, 0, 0, 16, 16, mask.size(), white.size(), white.data(), mask.data()};
        return update->PointerColor(context, &color);
    }
    if (command == 14) {
        const POINTER_CACHED_UPDATE cached{7};
        return update->PointerCached(context, &cached);
    }
    std::array<BYTE, 32 * 32 * 4> rgba{};
    std::array<BYTE, 4 * 32> mask{};
    for (size_t i = 0; i < rgba.size(); i += 4) { rgba[i + 1] = 255; rgba[i + 3] = 255; }
    // 32bpp source is bottom-up: transparent top-left, half-alpha center.
    for (size_t y = 0; y < 4; y++) for (size_t x = 0; x < 4; x++)
        std::memset(rgba.data() + ((31 - y) * 32 + x) * 4, 0, 4);
    rgba[((31 - 16) * 32 + 16) * 4 + 3] = 128;
    POINTER_NEW_UPDATE custom{32, {3, 3, 5, 32, 32, mask.size(),
        static_cast<UINT16>(command == 9 ? 4 : rgba.size()), rgba.data(), mask.data()}};
    const POINTER_POSITION_UPDATE position{200, 100};
    return update->PointerNew(context, &custom) && update->PointerPosition(context, &position);
}

bool configure(freerdp_peer* peer, const char* certificatePath, const char* keyPath, const char* samPath) {
    if (!freerdp_peer_context_new(peer)) return false;
    auto* settings = peer->context->settings;
    auto* certificate = freerdp_certificate_new_from_file(certificatePath);
    auto* privateKey = freerdp_key_new_from_file(keyPath);
    if (!certificate || !privateKey) {
        freerdp_certificate_free(certificate);
        freerdp_key_free(privateKey);
        return false;
    }
    const bool certificateSet = freerdp_settings_set_pointer_len(settings, FreeRDP_RdpServerCertificate, certificate, 1);
    const bool keySet = freerdp_settings_set_pointer_len(settings, FreeRDP_RdpServerRsaKey, privateKey, 1);
    if (!certificateSet) freerdp_certificate_free(certificate);
    if (!keySet) freerdp_key_free(privateKey);
    if (!certificateSet || !keySet) return false;
    peer->PostConnect = postConnect; peer->Activate = activate;
    peer->VirtualChannelRead = clipboardRead;
    peer->context->input->SynchronizeEvent = synchronize;
    peer->context->input->KeyboardEvent = key;
    peer->context->input->UnicodeKeyboardEvent = text;
    peer->context->input->MouseEvent = pointer;
    return freerdp_settings_set_bool(settings, FreeRDP_RdpSecurity, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_TlsSecurity, !samPath)
        && freerdp_settings_set_bool(settings, FreeRDP_NlaSecurity, samPath != nullptr)
        && freerdp_settings_set_bool(settings, FreeRDP_ExtSecurity, FALSE)
        && (!samPath || freerdp_settings_set_string(settings, FreeRDP_NtlmSamFile, samPath))
        && freerdp_settings_set_bool(settings, FreeRDP_RemoteFxCodec, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_NSCodec, FALSE)
        && freerdp_settings_set_uint32(settings, FreeRDP_ColorDepth, 24)
        && peer->Initialize(peer);
}
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_RdpProtocolFixture_serve(JNIEnv* env, jobject, jint descriptor, jstring certificate,
    jstring keyPath, jstring samPath) {
    if (busy.exchange(true)) return;
    stopped = activated = false;
    command = result = paints = keys = texts = pointers = lastText = nla = cursorCommand = 0;
    adminSession = clipboardJoined = desktopWidth = desktopHeight = 0;
    { std::lock_guard lock(traceMutex); trace.clear(); }
    clipboard.reset();
    audio.reset();
    displayControl.reset();
    WLog_SetLogLevel(WLog_GetRoot(), WLOG_OFF);
    const char* cert = env->GetStringUTFChars(certificate, nullptr);
    const char* keyFile = env->GetStringUTFChars(keyPath, nullptr);
    const char* samFile = samPath ? env->GetStringUTFChars(samPath, nullptr) : nullptr;
    auto* peer = freerdp_peer_new(descriptor);
    bool ok = peer && cert && keyFile && (!samPath || samFile) && configure(peer, cert, keyFile, samFile);
    if (cert) env->ReleaseStringUTFChars(certificate, cert);
    if (keyFile) env->ReleaseStringUTFChars(keyPath, keyFile);
    if (samFile) env->ReleaseStringUTFChars(samPath, samFile);
    if (!ok) result = 1;
    while (ok && !stopped) {
        HANDLE handles[64] = {};
        const DWORD count = peer->GetEventHandles(peer, handles, 64);
        ok = count && WaitForMultipleObjects(count, handles, FALSE, 20) != WAIT_FAILED
            && peer->CheckFileDescriptor(peer);
        if (ok && activated) ok = clipboard.pump(peer) && audio.pump(peer) && displayControl.pump(peer);
        const int next = command.exchange(0);
        if (ok && activated && next == 1) ok = paint(peer);
        else if (ok && activated && (next == 2 || next == 16)) {
            const auto layout = displayControl.inspect();
            activated = false;
            const auto width = next == 2 ? 640 : layout[4];
            const auto height = next == 2 ? 480 : layout[5];
            ok = width >= 320 && width <= 4096 && height >= 200 && height <= 4096
                && freerdp_settings_set_uint32(peer->context->settings, FreeRDP_DesktopWidth, width)
                && freerdp_settings_set_uint32(peer->context->settings, FreeRDP_DesktopHeight, height)
                && peer->context->update->DesktopResize(peer->context);
        }
        else if (ok && activated && next >= 3 && next <= 15) {
            ok = cursor(peer, next);
            if (ok) cursorCommand = next;
        }
    }
    if (peer) {
        if (peer->context) { displayControl.close(peer); audio.close(peer); clipboard.close(peer); peer->Disconnect(peer); freerdp_peer_context_free(peer); }
        freerdp_peer_free(peer);
    }
    activated = false;
    busy = false;
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_RdpProtocolFixture_audioCommand(JNIEnv*, jobject, jint value) { audio.command(value); }
extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_RdpProtocolFixture_audioInspect(JNIEnv* env, jobject) {
    const auto stats = audio.inspect();
    auto output = env->NewIntArray(stats.size());
    if (output) env->SetIntArrayRegion(output, 0, stats.size(), stats.data());
    return output;
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_RdpProtocolFixture_clipboardCommand(JNIEnv* env, jobject, jint command, jcharArray text) {
    const auto size = text ? env->GetArrayLength(text) : 0;
    if (size > 32767) return;
    std::vector<jchar> value(size);
    if (size) env->GetCharArrayRegion(text, 0, size, value.data());
    std::vector<BYTE> data((size + 1) * 2, 0);
    for (jsize i = 0; i < size; i++) { data[i * 2] = value[i] & 255; data[i * 2 + 1] = value[i] >> 8; }
    clipboard.command(command, std::move(data));
}
extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_RdpProtocolFixture_clipboardInspect(JNIEnv* env, jobject) {
    const auto stats = clipboard.inspect();
    auto output = env->NewIntArray(stats.size());
    if (output) env->SetIntArrayRegion(output, 0, stats.size(), stats.data());
    return output;
}
extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_zmide_terma_RdpProtocolFixture_clipboardBytes(JNIEnv* env, jobject) {
    const auto bytes = clipboard.take();
    auto output = env->NewByteArray(bytes.size());
    if (output && !bytes.empty())
        env->SetByteArrayRegion(output, 0, bytes.size(), reinterpret_cast<const jbyte*>(bytes.data()));
    return output;
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_RdpProtocolFixture_control(JNIEnv*, jobject, jint value) {
    if (value == 0) stopped = true;
    else command = value;
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_RdpProtocolFixture_inspect(JNIEnv* env, jobject) {
    const jint data[] = {busy, activated, result, paints, keys, texts, pointers, lastText, nla, cursorCommand,
        adminSession, clipboardJoined, desktopWidth, desktopHeight};
    auto output = env->NewIntArray(14);
    if (output) env->SetIntArrayRegion(output, 0, 14, data);
    return output;
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_RdpProtocolFixture_events(JNIEnv* env, jobject) {
    std::lock_guard lock(traceMutex);
    auto output = env->NewIntArray(static_cast<jsize>(trace.size()));
    if (output && !trace.empty())
        env->SetIntArrayRegion(output, 0, static_cast<jsize>(trace.size()), trace.data());
    return output;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_RdpProtocolFixture_checkBuffers(JNIEnv*, jobject) {
    using terma::RdpDisplay;
    using I = terma::RdpInput;
    RdpDisplay display;
    if (display.reset(319, 200) || !display.reset(800, 600)) return 1;
    const std::vector<I> keyUp = {{I::KEY_UP, 0x1d, 0, 0}, {I::UP, 1, 799, 599}};
    if (display.enqueue(keyUp) != RdpDisplay::Enqueued::OK || !display.reset(640, 480)) return 2;
    const auto preserved = display.take();
    if (preserved.size() != 2 || preserved[0].kind != I::KEY_UP || preserved[1].x != 639 || preserved[1].y != 479)
        return 3;
    for (int i = 0; i < 2048; i++)
        if (display.enqueue({{I::MOVE, 0, i % 640, i % 480}}) != RdpDisplay::Enqueued::OK) return 4;
    if (display.take().size() != 1) return 5;
    for (int i = 0; i < 16; i++)
        if (display.enqueue(std::vector<I>(64, {I::KEY_UP, 0x1d, 0, 0})) != RdpDisplay::Enqueued::OK) return 6;
    if (display.enqueue({{I::KEY_UP, 0x1d, 0, 0}, {I::UP, 1, 639, 479}}) != RdpDisplay::Enqueued::FULL
        || display.take().size() != 64) return 7;
    display.clear();
    if (!display.pixels.empty() || display.width || display.height
        || display.enqueue(keyUp) != RdpDisplay::Enqueued::CLOSED) return 8;
    return 0;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_RdpProtocolFixture_checkCursor(JNIEnv*, jobject) {
    using terma::RdpCursor;
    RdpCursor cursor;
    std::array<uint8_t, 16> rgba{255,0,0,255, 0,255,0,128, 0,0,255,255, 0,0,0,0};
    if (cursor.set(0, 2, 0, 0, rgba.data(), 16) || cursor.set(97, 2, 0, 0, rgba.data(), 16)
        || cursor.set(UINT32_MAX, UINT32_MAX, 0, 0, rgba.data(), 16)
        || cursor.set(2, 2, 2, 0, rgba.data(), 16) || cursor.set(2, 2, 0, 2, rgba.data(), 16)
        || cursor.set(2, 2, 0, 0, nullptr, 16) || cursor.set(2, 2, 0, 0, rgba.data(), 15)) return 1;
    if (!cursor.set(2, 2, 1, 1, rgba.data(), 16) || !cursor.move(1, 1, 3, 3)) return 2;
    std::array<uint8_t, 36> target{};
    target.fill(255);
    cursor.composite(target.data(), 12, 3, 3);
    if (target[0] != 255 || target[1] != 0 || target[4] != 127 || target[5] != 255
        || target[6] != 127 || target[14] != 255 || target[16] != 255) return 3;
    target.fill(255);
    cursor.move(0, 0, 3, 3);
    cursor.composite(target.data(), 12, 3, 3);
    if (target[0] != 255 || target[1] != 255) return 4; // Transparent pixel after hotspot clipping.
    cursor.move(UINT32_MAX, UINT32_MAX, 3, 3);
    cursor.composite(target.data(), 12, 3, 3);
    cursor.clear();
    target.fill(255);
    cursor.composite(target.data(), 12, 3, 3);
    for (auto value : target) if (value != 255) return 5;
    if (cursor.move(1, 1, 0, 0)) return 6;
    cursor.system(false);
    cursor.move(1, 1, 3, 3);
    // System hide before any custom shape must survive subsequent movement.
    cursor.composite(target.data(), 12, 3, 3);
    for (auto value : target) if (value != 255) return 7;
    return 0;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_RdpProtocolFixture_checkCursorInversion(JNIEnv*, jobject) {
    // Odd width requires padding; asymmetric rows catch vertical-flip mistakes.
    for (const auto bpp : {1u, 8u, 16u, 24u, 32u}) {
        std::array<BYTE, 17 * 3 * 4 + 12> bits{};
        std::array<BYTE, 12> mask{};
        const size_t stride = bpp == 1 ? 4 : (17 * (bpp / 8) + 1) & ~size_t{1};
        const size_t row = bpp == 1 ? 0 : 2;
        mask[row * 4] = 0x60; // Inverted x=1, transparent x=2, opaque x=3.
        if (bpp == 1) bits[0] = 0x50;
        else for (const size_t x : {1u, 3u}) {
            auto* pixel = bits.data() + row * stride + x * (bpp / 8);
            if (bpp == 8) *pixel = 1;
            else { std::memset(pixel, 255, bpp / 8); if (bpp == 16) pixel[1] = 0x7f; }
        }
        gdiPalette palette{};
        palette.format = PIXEL_FORMAT_ARGB32;
        palette.palette[1] = 0xffffffff;
        rdpPointer pointer{};
        pointer.width = 17; pointer.height = 3;
        pointer.xorBpp = bpp;
        pointer.xorMaskData = bits.data(); pointer.lengthXorMask = stride * 3;
        pointer.andMaskData = mask.data(); pointer.lengthAndMask = mask.size();
        terma::RdpPointerPixels decoded;
        if (!decoded.decode(pointer, &palette)) return bpp;
        for (size_t i = 0; i < decoded.inverted.size(); i++)
            if (decoded.inverted[i] != (i == 1 ? 1 : 0)) return 100 + bpp;
        terma::RdpCursor cursor;
        std::array<uint8_t, 17 * 3 * 4> target{};
        for (size_t i = 0; i < target.size(); i += 4) {
            target[i] = 13; target[i + 1] = 37; target[i + 2] = 101; target[i + 3] = 255;
        }
        if (!cursor.set(17, 3, 0, 0, decoded.rgba.data(), 17 * 3 * 4, &decoded.inverted)
            || !cursor.move(0, 0, 17, 3)) return 200 + bpp;
        cursor.composite(target.data(), 17 * 4, 17, 3);
        if (target[4] != 242 || target[5] != 218 || target[6] != 154
            || target[8] != 13 || target[9] != 37 || target[10] != 101
            || target[12] != 255 || target[13] != 255 || target[14] != 255) return 300 + bpp;
        // Both padded masks are independently rejected when truncated.
        pointer.lengthAndMask--;
        if (decoded.decode(pointer, &palette)) return 400 + bpp;
        pointer.lengthAndMask++;
        pointer.lengthXorMask--;
        if (decoded.decode(pointer, &palette)) return 500 + bpp;
        decoded.clear();
        for (auto value : decoded.inverted) if (value) return 600 + bpp;
    }
    return 0;
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_RdpProtocolFixture_displayCommand(JNIEnv*, jobject, jint value) { displayControl.command(value); }
extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_RdpProtocolFixture_displayInspect(JNIEnv* env, jobject) {
    const auto data = displayControl.inspect();
    auto output = env->NewIntArray(data.size());
    if (output) env->SetIntArrayRegion(output, 0, data.size(), data.data());
    return output;
}
