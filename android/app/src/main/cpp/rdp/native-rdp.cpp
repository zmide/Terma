#include <jni.h>
#include <android/bitmap.h>
#include <freerdp/freerdp.h>
#include <freerdp/error.h>
#include <freerdp/settings.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/graphics.h>
#include <freerdp/codec/color.h>
#include <winpr/synch.h>
#include <winpr/wlog.h>
#include <openssl/pem.h>
#include <openssl/x509.h>
#include <openssl/crypto.h>
#include <atomic>
#include <array>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>
#include "rdp-display.h"
#include "rdp-pointer-pixels.h"
#include "rdp-clipboard.h"
#include "rdp-audio.h"
#include "rdp-addins.h"
#include "rdp-dynamic-display.h"
#include <freerdp/channels/channels.h>

namespace {
enum State { CREATED, CONNECTING, CERTIFICATE, CONNECTED, STOPPED, FAILED };
const char* failureCode(UINT32 error) {
    switch (error) {
        case FREERDP_ERROR_AUTHENTICATION_FAILED:
        case FREERDP_ERROR_INSUFFICIENT_PRIVILEGES:
        case FREERDP_ERROR_CONNECT_PASSWORD_EXPIRED:
        case FREERDP_ERROR_CONNECT_PASSWORD_CERTAINLY_EXPIRED:
        case FREERDP_ERROR_CONNECT_PASSWORD_MUST_CHANGE:
        case FREERDP_ERROR_CONNECT_ACCOUNT_DISABLED:
        case FREERDP_ERROR_CONNECT_LOGON_FAILURE:
        case FREERDP_ERROR_CONNECT_WRONG_PASSWORD:
        case FREERDP_ERROR_CONNECT_ACCESS_DENIED:
        case FREERDP_ERROR_CONNECT_ACCOUNT_RESTRICTION:
        case FREERDP_ERROR_CONNECT_ACCOUNT_LOCKED_OUT:
        case FREERDP_ERROR_CONNECT_ACCOUNT_EXPIRED:
        case FREERDP_ERROR_CONNECT_LOGON_TYPE_NOT_GRANTED:
        case FREERDP_ERROR_CONNECT_NO_OR_MISSING_CREDENTIALS:
            return "RDP_AUTHENTICATION";
        default: return "RDP_CONNECTION";
    }
}
struct Session;
struct Context { rdpContext base; Session* session; };
struct Session {
    freerdp* instance = nullptr;
    std::mutex mutex;
    std::condition_variable decision;
    std::atomic<bool> stopped{false}, running{false}, finished{false};
    State state = CREATED;
    UINT32 error = 0;
    std::string fingerprint;
    terma::RdpDisplay display;
    terma::RdpClipboard clipboard;
    terma::RdpAudio audio;
    terma::RdpDynamicDisplay dynamic;
    bool dynamicEnabled = false;
    int audioMode = 0; // 0 off, 1 local PCM output, 2 play at server.
    bool clipboardEnabled = true;
    int certificateDecision = 0; // 0 waiting, 1 reject, 2 accept this connection only
    ~Session() {
        if (instance) {
            if (instance->context) {
                const char* password = freerdp_settings_get_string(instance->context->settings, FreeRDP_Password);
                if (password) OPENSSL_cleanse(const_cast<char*>(password), std::strlen(password));
            }
            freerdp_context_free(instance);
            freerdp_free(instance);
        }
    }
};
std::mutex sessionsMutex;
std::map<jlong, std::shared_ptr<Session>> sessions;
jlong nextId = 0;
std::once_flag logConfigured;

void invalid(JNIEnv* env, const char* code = "RDP_INVALID") {
    const auto type = env->FindClass("java/lang/IllegalStateException");
    if (type) env->ThrowNew(type, code);
}
std::shared_ptr<Session> get(JNIEnv* env, jlong id) {
    std::lock_guard lock(sessionsMutex);
    const auto found = sessions.find(id);
    if (found == sessions.end()) { invalid(env, "RDP_CLOSED"); return {}; }
    return found->second;
}
// Java passes standard UTF-8 bytes, not JNI's modified UTF-8. No secret enters a command line.
bool bytes(JNIEnv* env, jbyteArray input, size_t limit, std::string& output) {
    if (!input) return false;
    const jsize size = env->GetArrayLength(input);
    if (size < 0 || static_cast<size_t>(size) > limit) return false;
    output.resize(size);
    env->GetByteArrayRegion(input, 0, size, reinterpret_cast<jbyte*>(output.data()));
    return !env->ExceptionCheck() && output.find('\0') == std::string::npos;
}
Session* owner(freerdp* instance) { return reinterpret_cast<Context*>(instance->context)->session; }
void state(Session* session, State value) {
    std::lock_guard lock(session->mutex);
    session->state = value;
}
int verify(freerdp* instance, const BYTE* pem, size_t length, const char* host, UINT16 port, DWORD flags) {
    auto* session = owner(instance);
    const auto* settings = instance->context->settings;
    // Gateway, redirected and HTTP certificates are not covered by this direct-session consent.
    if (!pem || length == 0 || length > 256 * 1024 || !host
        || flags & (VERIFY_CERT_FLAG_GATEWAY | VERIFY_CERT_FLAG_REDIRECT | VERIFY_CERT_FLAG_HTTP)
        || std::strcmp(host, freerdp_settings_get_string(settings, FreeRDP_ServerHostname)) != 0
        || port != freerdp_settings_get_uint32(settings, FreeRDP_ServerPort)) return 0;
    BIO* bio = BIO_new_mem_buf(pem, static_cast<int>(length));
    X509* certificate = bio ? PEM_read_bio_X509(bio, nullptr, nullptr, nullptr) : nullptr;
    unsigned char digest[EVP_MAX_MD_SIZE] = {};
    unsigned int size = 0;
    const bool valid = certificate && X509_digest(certificate, EVP_sha256(), digest, &size) && size == 32;
    X509_free(certificate); BIO_free(bio);
    if (!valid || session->stopped) return 0;
    constexpr char hex[] = "0123456789abcdef";
    std::string fingerprint;
    for (unsigned int i = 0; i < size; i++) {
        fingerprint.push_back(hex[digest[i] >> 4]); fingerprint.push_back(hex[digest[i] & 15]);
    }
    std::unique_lock lock(session->mutex);
    // The library may retry a failed transport internally. A consent is valid
    // for exactly one TLS connection; a new attempt needs a new client handle.
    if (!session->fingerprint.empty() || session->stopped) return 0;
    session->fingerprint = fingerprint;
    session->certificateDecision = 0;
    session->state = CERTIFICATE;
    session->decision.wait_for(lock, std::chrono::seconds(60), [&] {
        return session->stopped || session->certificateDecision != 0;
    });
    const bool accepted = !session->stopped && session->certificateDecision == 2;
    session->state = accepted ? CONNECTING : FAILED;
    return accepted ? 2 : 0;
}
BOOL rejectRedirect(freerdp*) { return FALSE; }
BOOL rejectAuthentication(freerdp*, char**, char**, char**, rdp_auth_reason) { return FALSE; }
BOOL loadChannels(freerdp* instance) {
    // FreeRDP recreates channels after PreConnect. Register only from its
    // LoadChannels hook, so the advertised static channel remains live.
    auto* session = owner(instance);
    return !session->stopped && (!session->clipboardEnabled || session->clipboard.attach(instance))
        && (session->audioMode != 1 || session->audio.attach(instance))
        && (!session->dynamicEnabled || session->dynamic.attach(instance));
}
void channelConnected(void* context, const ChannelConnectedEventArgs* event) {
    auto* base = static_cast<rdpContext*>(context);
    if (event && event->name && event->pInterface
        && std::strcmp(event->name, CLIPRDR_SVC_CHANNEL_NAME) == 0)
        owner(base->instance)->clipboard.bind(static_cast<CliprdrClientContext*>(event->pInterface));
    if (event && event->name && event->pInterface && !std::strcmp(event->name, DISP_DVC_CHANNEL_NAME))
        owner(base->instance)->dynamic.bind(static_cast<DispClientContext*>(event->pInterface));
}
BOOL channelData(freerdp* instance, UINT16 id, const BYTE* data, size_t size, UINT32 flags, size_t total) {
    auto* session = owner(instance);
    if (session->dynamicEnabled && id == freerdp_channels_get_id_by_name(instance, "drdynvc"))
        return session->dynamic.receive(instance, id, data, size, flags, total);
    if (session->audioMode == 1 && id == freerdp_channels_get_id_by_name(instance, "rdpsnd"))
        return session->audio.receive(instance, id, data, size, flags, total);
    return session->clipboardEnabled && session->clipboard.receive(instance, id, data, size, flags, total);
}
bool dimensions(const rdpSettings* settings) {
    const UINT32 width = freerdp_settings_get_uint32(settings, FreeRDP_DesktopWidth);
    const UINT32 height = freerdp_settings_get_uint32(settings, FreeRDP_DesktopHeight);
    return terma::RdpDisplay::dimensions(width, height);
}
BOOL resize(rdpContext* context) {
    const auto width = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopWidth);
    const auto height = freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopHeight);
    return dimensions(context->settings) && gdi_resize(context->gdi, width, height)
        && owner(context->instance)->display.reset(width, height);
}
BOOL beginPaint(rdpContext*) { return TRUE; }
struct Pointer { rdpPointer base; terma::RdpPointerPixels pixels; };
BOOL pointerNew(rdpContext* context, rdpPointer* pointer) {
    return context->gdi && pointer
        && reinterpret_cast<Pointer*>(pointer)->pixels.decode(*pointer, &context->gdi->palette);
}
void pointerFree(rdpContext*, rdpPointer* pointer) {
    if (pointer) reinterpret_cast<Pointer*>(pointer)->pixels.clear();
}
BOOL pointerSet(rdpContext* context, rdpPointer* pointer) {
    return pointer && owner(context->instance)->display.pointerShape(pointer->width, pointer->height,
        pointer->xPos, pointer->yPos, reinterpret_cast<const Pointer*>(pointer)->pixels.rgba.data(),
        static_cast<size_t>(pointer->width) * pointer->height * 4,
        &reinterpret_cast<const Pointer*>(pointer)->pixels.inverted);
}
BOOL pointerNull(rdpContext* context) { return owner(context->instance)->display.pointerSystem(false); }
BOOL pointerDefault(rdpContext* context) { return owner(context->instance)->display.pointerSystem(true); }
BOOL pointerPosition(rdpContext* context, UINT32 x, UINT32 y) {
    return owner(context->instance)->display.pointerMove(x, y);
}
BOOL endPaint(rdpContext* context) {
    const auto* gdi = context->gdi;
    if (!gdi || !gdi->primary || !gdi->primary->hdc || !gdi->primary->hdc->hwnd) return FALSE;
    const auto window = gdi->primary->hdc->hwnd;
    if (window->ninvalid < 1) return TRUE;
    if (!owner(context->instance)->display.publish(gdi->primary_buffer, gdi->width, gdi->height, gdi->stride))
        return FALSE;
    window->invalid->null = TRUE;
    window->ninvalid = 0;
    return TRUE;
}
BOOL connected(freerdp* instance) {
    if (!dimensions(instance->context->settings) || !gdi_init(instance, PIXEL_FORMAT_RGBX32)) return FALSE;
    auto* gdi = instance->context->gdi;
    if (!owner(instance)->display.reset(gdi->width, gdi->height)) return FALSE;
    instance->context->update->BeginPaint = beginPaint;
    instance->context->update->EndPaint = endPaint;
    instance->context->update->DesktopResize = resize;
    rdpPointer pointer{};
    pointer.size = sizeof(Pointer);
    pointer.New = pointerNew; pointer.Free = pointerFree; pointer.Set = pointerSet;
    pointer.SetNull = pointerNull; pointer.SetDefault = pointerDefault; pointer.SetPosition = pointerPosition;
    graphics_register_pointer(instance->context->graphics, &pointer);
    state(owner(instance), CONNECTED);
    return TRUE;
}
bool sendInput(Session& session) {
    auto* input = session.instance->context->input;
    for (const auto& event : session.display.take()) {
        if (session.stopped) return false;
        BOOL ok = FALSE;
        using I = terma::RdpInput;
        switch (event.kind) {
            case I::KEY_DOWN:
            case I::KEY_UP: ok = freerdp_input_send_keyboard_event_ex(input, event.kind == I::KEY_DOWN,
                FALSE, event.value); break;
            case I::TEXT_DOWN:
            case I::TEXT_UP: ok = freerdp_input_send_unicode_keyboard_event(input,
                event.kind == I::TEXT_UP ? KBD_FLAGS_RELEASE : 0, event.value); break;
            default: {
                UINT16 flags = PTR_FLAGS_MOVE;
                if (event.kind == I::DOWN || event.kind == I::UP) {
                    flags = event.value == 1 ? PTR_FLAGS_BUTTON1
                        : event.value == 2 ? PTR_FLAGS_BUTTON2 : PTR_FLAGS_BUTTON3;
                    if (event.kind == I::DOWN) flags |= PTR_FLAGS_DOWN;
                } else if (event.kind == I::WHEEL) {
                    flags = PTR_FLAGS_WHEEL | (static_cast<UINT16>(event.value) & WheelRotationMask);
                }
                ok = freerdp_input_send_mouse_event(input, flags, event.x, event.y);
                if (ok) ok = session.display.pointerMove(event.x, event.y);
                break;
            }
        }
        if (!ok) return false;
    }
    return true;
}
bool configure(Session& session, const std::string& host, int port, const std::string& user,
    const std::string& password, const std::string& domain, int width, int height, bool adminSession, bool clipboard) {
    auto* instance = session.instance;
    auto* settings = instance->context->settings;
    instance->VerifyX509Certificate = verify;
    instance->AuthenticateEx = rejectAuthentication;
    instance->Redirect = rejectRedirect;
    instance->LoadChannels = loadChannels;
    instance->PostConnect = connected;
    instance->ReceiveChannelData = channelData;
    return PubSub_SubscribeChannelConnected(instance->context->pubSub, channelConnected) >= 0
        && freerdp_settings_set_string(settings, FreeRDP_ServerHostname, host.c_str())
        && freerdp_settings_set_uint32(settings, FreeRDP_ServerPort, port)
        && freerdp_settings_set_string(settings, FreeRDP_Username, user.c_str())
        && freerdp_settings_set_string(settings, FreeRDP_Password, password.c_str())
        && freerdp_settings_set_string(settings, FreeRDP_Domain, domain.c_str())
        && freerdp_settings_set_uint32(settings, FreeRDP_DesktopWidth, width)
        && freerdp_settings_set_uint32(settings, FreeRDP_DesktopHeight, height)
        && freerdp_settings_set_bool(settings, FreeRDP_ConsoleSession, adminSession)
        && freerdp_settings_set_uint32(settings, FreeRDP_LargePointerFlag, LARGE_POINTER_FLAG_96x96)
        && freerdp_settings_set_uint32(settings, FreeRDP_PointerCacheSize, 32)
        && freerdp_settings_set_uint32(settings, FreeRDP_ColorPointerCacheSize, 32)
        && freerdp_settings_set_uint32(settings, FreeRDP_TcpConnectTimeout, 5000)
        && freerdp_settings_set_bool(settings, FreeRDP_ExternalCertificateManagement, TRUE)
        && freerdp_settings_set_bool(settings, FreeRDP_IgnoreCertificate, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_AutoAcceptCertificate, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_RdpSecurity, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_TlsSecurity, TRUE)
        && freerdp_settings_set_bool(settings, FreeRDP_NlaSecurity, TRUE)
        && freerdp_settings_set_bool(settings, FreeRDP_RedirectClipboard, clipboard)
        && freerdp_settings_set_uint32(settings, FreeRDP_ClipboardFeatureMask,
            CLIPRDR_FLAG_LOCAL_TO_REMOTE | CLIPRDR_FLAG_REMOTE_TO_LOCAL)
        && freerdp_settings_set_bool(settings, FreeRDP_RedirectDrives, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_RedirectPrinters, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_AudioPlayback, session.audioMode == 1)
        && freerdp_settings_set_bool(settings, FreeRDP_RemoteConsoleAudio, session.audioMode == 2)
        && freerdp_settings_set_bool(settings, FreeRDP_AudioCapture, FALSE)
        && freerdp_settings_set_bool(settings, FreeRDP_GatewayEnabled, FALSE);
}
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_validDimensions(JNIEnv*, jobject, jint width, jint height) {
    return terma::RdpDisplay::dimensions(width, height);
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_zmide_terma_NativeRdpCore_create(JNIEnv* env, jobject, jbyteArray hostBytes, jint port,
    jbyteArray userBytes, jbyteArray secretBytes, jbyteArray domainBytes, jint width, jint height,
    jboolean adminSession, jboolean clipboard, jint audioMode, jboolean dynamicDisplay) {
    std::string host, user, secret, domain;
    if (!bytes(env, hostBytes, 253, host) || !bytes(env, userBytes, 1024, user)
        || !bytes(env, secretBytes, 8192, secret) || !bytes(env, domainBytes, 253, domain)
        || host.empty() || host.find_first_of(" /\\?#@\r\n\t") != std::string::npos
        || port < 1 || port > 65535 || !terma::RdpDisplay::dimensions(width, height)
        || audioMode < 0 || audioMode > 2) {
        OPENSSL_cleanse(secret.data(), secret.size());
        invalid(env); return 0;
    }
    std::lock_guard lock(sessionsMutex);
    if (sessions.size() >= 2 || nextId == INT64_MAX) {
        OPENSSL_cleanse(secret.data(), secret.size());
        invalid(env, "RDP_LIMIT"); return 0;
    }
    std::call_once(logConfigured, [] {
        // Library diagnostics can contain server-controlled strings and credentials.
        WLog_SetLogLevel(WLog_GetRoot(), WLOG_OFF);
        terma::registerRdpAddins();
    });
    auto session = std::make_shared<Session>();
    session->clipboardEnabled = clipboard == JNI_TRUE;
    session->audioMode = audioMode;
    session->dynamicEnabled = dynamicDisplay == JNI_TRUE;
    session->instance = freerdp_new();
    bool ok = session->instance != nullptr;
    if (ok) {
        session->instance->ContextSize = sizeof(Context);
        ok = freerdp_context_new(session->instance);
    }
    if (ok) {
        reinterpret_cast<Context*>(session->instance->context)->session = session.get();
        ok = configure(*session, host, port, user, secret, domain, width, height,
            adminSession == JNI_TRUE, session->clipboardEnabled);
    }
    OPENSSL_cleanse(secret.data(), secret.size());
    if (!ok) { invalid(env, "RDP_INIT"); return 0; }
    sessions[++nextId] = std::move(session);
    return nextId;
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_NativeRdpCore_run(JNIEnv* env, jobject, jlong id) {
    std::shared_ptr<Session> session;
    {
        // Claim ownership atomically with release: a released handle must never
        // start a worker outside the bounded session registry.
        std::lock_guard lock(sessionsMutex);
        const auto found = sessions.find(id);
        if (found == sessions.end()) return invalid(env, "RDP_CLOSED");
        session = found->second;
        if (session->running.exchange(true)) return invalid(env, "RDP_BUSY");
    }
    if (!session->stopped) {
        state(session.get(), CONNECTING);
        auto* instance = session->instance;
        const BOOL ok = freerdp_connect(instance);
        if (ok) {
            while (!session->stopped && !freerdp_shall_disconnect_context(instance->context)) {
                if (!sendInput(*session) || !session->clipboard.pump() || !session->dynamic.pump()) break;
                HANDLE handles[64] = {};
                const DWORD count = freerdp_get_event_handles(instance->context, handles, 64);
                if (!count || WaitForMultipleObjects(count, handles, FALSE, 20) == WAIT_FAILED
                    || !freerdp_check_event_handles(instance->context)) break;
            }
        }
        {
            std::lock_guard lock(session->mutex);
            session->error = freerdp_get_last_error(instance->context);
        }
        session->clipboard.stop();
        session->dynamic.stop();
        freerdp_disconnect(instance);
        if (instance->context->gdi) gdi_free(instance);
        // Credentials are owned by settings only for this bounded connection.
        const char* password = freerdp_settings_get_string(instance->context->settings, FreeRDP_Password);
        if (password) OPENSSL_cleanse(const_cast<char*>(password), std::strlen(password));
        (void)freerdp_settings_set_string(instance->context->settings, FreeRDP_Password, nullptr);
        state(session.get(), session->stopped ? STOPPED : FAILED);
    } else state(session.get(), STOPPED);
    session->display.clear();
    session->clipboard.stop();
    session->dynamic.stop();
    session->finished = true;
}

extern "C" JNIEXPORT jlongArray JNICALL
Java_com_zmide_terma_NativeRdpCore_frameInfo(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    if (!session) return nullptr;
    std::lock_guard lock(session->display.mutex);
    const jlong data[] = {session->display.width, session->display.height, session->display.generation};
    auto result = env->NewLongArray(3);
    if (result) env->SetLongArrayRegion(result, 0, 3, data);
    return result;
}

extern "C" JNIEXPORT jlong JNICALL
Java_com_zmide_terma_NativeRdpCore_readFrame(JNIEnv* env, jobject, jlong id, jobject bitmap, jlong after) {
    auto session = get(env, id);
    if (!session) return 0;
    AndroidBitmapInfo info = {};
    if (!bitmap || after < 0 || AndroidBitmap_getInfo(env, bitmap, &info) != ANDROID_BITMAP_RESULT_SUCCESS
        || info.format != ANDROID_BITMAP_FORMAT_RGBA_8888) { invalid(env); return 0; }
    const auto type = env->GetObjectClass(bitmap);
    const auto mutableMethod = type ? env->GetMethodID(type, "isMutable", "()Z") : nullptr;
    const bool mutableBitmap = mutableMethod && env->CallBooleanMethod(bitmap, mutableMethod);
    if (type) env->DeleteLocalRef(type);
    if (env->ExceptionCheck()) return 0;
    if (!mutableBitmap) { invalid(env); return 0; }
    std::lock_guard lock(session->display.mutex);
    const auto& display = session->display;
    if (display.pixels.empty() || display.generation <= after) return 0;
    if (info.width != static_cast<uint32_t>(display.width) || info.height != static_cast<uint32_t>(display.height))
        return -1; // A resize raced the caller's bitmap allocation; retry with frameInfo.
    if (info.stride < info.width * 4) { invalid(env); return 0; }
    void* pixels = nullptr;
    if (AndroidBitmap_lockPixels(env, bitmap, &pixels) != ANDROID_BITMAP_RESULT_SUCCESS || !pixels) {
        invalid(env, "RDP_BITMAP"); return 0;
    }
    const size_t row = static_cast<size_t>(display.width) * 4;
    for (int y = 0; y < display.height; y++)
        std::memcpy(static_cast<uint8_t*>(pixels) + y * info.stride, display.pixels.data() + y * row, row);
    display.cursor.composite(static_cast<uint8_t*>(pixels), info.stride, display.width, display.height);
    if (AndroidBitmap_unlockPixels(env, bitmap) != ANDROID_BITMAP_RESULT_SUCCESS) {
        invalid(env, "RDP_BITMAP"); return 0;
    }
    return display.generation;
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_input(JNIEnv* env, jobject, jlong id, jintArray packed) {
    auto session = get(env, id);
    if (!session) return JNI_FALSE;
    const jsize count = packed ? env->GetArrayLength(packed) : 0;
    if (count < 4 || count % 4 || static_cast<size_t>(count) > terma::RdpDisplay::MAX_BATCH * 4) {
        invalid(env); return JNI_FALSE;
    }
    std::vector<jint> data(count);
    env->GetIntArrayRegion(packed, 0, count, data.data());
    if (env->ExceptionCheck()) return JNI_FALSE;
    std::vector<terma::RdpInput> events;
    events.reserve(count / 4);
    for (jsize i = 0; i < count; i += 4) {
        terma::RdpInput event{data[i], data[i + 1], data[i + 2], data[i + 3]};
        if (!terma::RdpDisplay::valid(event)) { invalid(env); return JNI_FALSE; }
        events.push_back(event);
    }
    {
        std::lock_guard lock(session->mutex);
        if (session->stopped || session->state != CONNECTED) return JNI_FALSE;
    }
    const auto result = session->display.enqueue(events);
    if (result == terma::RdpDisplay::Enqueued::FULL) {
        // Never silently drop a key-up or replay a partially sent input batch.
        session->stopped = true;
        (void)freerdp_abort_connect_context(session->instance->context);
    }
    return result == terma::RdpDisplay::Enqueued::OK;
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_zmide_terma_NativeRdpCore_snapshot(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    if (!session) return nullptr;
    std::lock_guard lock(session->mutex);
    const std::string result = std::to_string(session->state) + ":" + std::to_string(session->error)
        + ":" + session->fingerprint + ":" + (session->finished ? "1" : "0")
        + ":" + (session->state == FAILED ? failureCode(session->error) : "");
    return env->NewStringUTF(result.c_str()); // Fixed categories, numeric codes and SHA-256 only.
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_confirm(JNIEnv* env, jobject, jlong id, jstring expectedHash, jboolean accept) {
    auto session = get(env, id);
    if (!session || !expectedHash || env->GetStringLength(expectedHash) != 64) return JNI_FALSE;
    const char* fingerprint = env->GetStringUTFChars(expectedHash, nullptr);
    if (!fingerprint) return JNI_FALSE;
    bool ok;
    {
        std::lock_guard lock(session->mutex);
        ok = !session->stopped && session->state == CERTIFICATE && session->certificateDecision == 0
            && session->fingerprint == fingerprint;
        if (ok) { session->certificateDecision = accept ? 2 : 1; session->decision.notify_all(); }
    }
    env->ReleaseStringUTFChars(expectedHash, fingerprint);
    return ok;
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_NativeRdpCore_stop(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    if (!session) return;
    session->stopped = true;
    session->clipboard.stop();
    session->decision.notify_all();
    const BOOL aborted = freerdp_abort_connect_context(session->instance->context);
    if (!aborted && !session->finished) {
        std::lock_guard lock(session->mutex);
        session->error = freerdp_get_last_error(session->instance->context);
    }
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_NativeRdpCore_clipboardStatus(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    if (!session) return nullptr;
    const auto status = session->clipboard.status();
    auto output = env->NewIntArray(status.size());
    if (output) env->SetIntArrayRegion(output, 0, status.size(), status.data());
    return output;
}
extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_clipboardSend(JNIEnv* env, jobject, jlong id, jcharArray input) {
    auto session = get(env, id);
    if (!session || !input) return JNI_FALSE;
    const auto length = env->GetArrayLength(input);
    if (length < 0 || static_cast<size_t>(length) > terma::RdpClipboard::MAX_UNITS) return JNI_FALSE;
    std::u16string text(length, 0);
    if (length) env->GetCharArrayRegion(input, 0, length, reinterpret_cast<jchar*>(text.data()));
    const bool ok = !env->ExceptionCheck() && session->clipboard.send(text);
    if (!text.empty()) OPENSSL_cleanse(text.data(), text.size() * sizeof(char16_t));
    return ok;
}
extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_clipboardRequest(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    return session && session->clipboard.request();
}
extern "C" JNIEXPORT jcharArray JNICALL
Java_com_zmide_terma_NativeRdpCore_clipboardTake(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    if (!session) return nullptr;
    std::u16string value;
    if (!session->clipboard.take(value)) return nullptr;
    auto output = env->NewCharArray(value.size());
    if (output && !value.empty())
        env->SetCharArrayRegion(output, 0, value.size(), reinterpret_cast<const jchar*>(value.data()));
    if (!value.empty()) OPENSSL_cleanse(value.data(), value.size() * sizeof(char16_t));
    return output;
}
extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_NativeRdpCore_clipboardCancel(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    if (session) session->clipboard.cancel();
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_release(JNIEnv*, jobject, jlong id) {
    std::lock_guard lock(sessionsMutex);
    auto found = sessions.find(id);
    if (found == sessions.end()) return JNI_TRUE;
    if (found->second->running && !found->second->finished) return JNI_FALSE;
    sessions.erase(found);
    return JNI_TRUE;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_NativeRdpCore_displayStatus(JNIEnv* env, jobject, jlong id) {
    auto session = get(env, id);
    return session && !session->stopped ? session->dynamic.status() : 0;
}
extern "C" JNIEXPORT jboolean JNICALL
Java_com_zmide_terma_NativeRdpCore_resize(JNIEnv* env, jobject, jlong id, jint width, jint height) {
    auto session = get(env, id);
    if (!session || session->stopped) return JNI_FALSE;
    std::lock_guard lock(session->mutex);
    return session->state == CONNECTED && session->dynamic.request(width, height);
}
