// This JNI image is loaded in :x11 only. No upstream JNI_OnLoad or global symbol exposure.
#include <jni.h>
#include <dlfcn.h>
#include <android/native_window_jni.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <stdint.h>

static void* engine = nullptr;
static int (*startEngine)(const char*, JavaVM*, int, int) = nullptr;
static int (*awaitEngine)(int*) = nullptr;
static int (*attachSurface)(ANativeWindow*) = nullptr;
static int (*grantClient)(int, unsigned char*, size_t) = nullptr;
static int (*revokeClient)(uint32_t) = nullptr;
static int (*sendInput)(int, int, int, int, int) = nullptr;

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11NativeEngine_start(JNIEnv* env, jobject, jstring library, jstring directory,
                                        jint width, jint height) {
    if (engine || !library || !directory || width < 640 || width > 8192 ||
        height < 480 || height > 8192 || static_cast<int64_t>(width) * height > 16777216) return -20;
    const char* path = env->GetStringUTFChars(library, nullptr);
    if (!path) return -21;
    struct stat info{};
    const bool valid = lstat(path, &info) == 0 && S_ISREG(info.st_mode) && !(info.st_mode & 0022);
    if (valid) engine = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    env->ReleaseStringUTFChars(library, path);
    if (!engine) return -22;
    startEngine = reinterpret_cast<decltype(startEngine)>(dlsym(engine, "termaX11StartSized"));
    awaitEngine = reinterpret_cast<decltype(awaitEngine)>(dlsym(engine, "termaX11Await"));
    attachSurface = reinterpret_cast<decltype(attachSurface)>(dlsym(engine, "termaX11Surface"));
    grantClient = reinterpret_cast<decltype(grantClient)>(dlsym(engine, "termaX11Grant"));
    revokeClient = reinterpret_cast<decltype(revokeClient)>(dlsym(engine, "termaX11Revoke"));
    sendInput = reinterpret_cast<decltype(sendInput)>(dlsym(engine, "termaX11Input"));
    if (!startEngine || !awaitEngine || !attachSurface || !grantClient || !revokeClient || !sendInput ||
        dlsym(engine, "lorieMain") || dlsym(engine, "JNI_OnLoad") ||
        dlsym(engine, "termaX11FixtureServer")) return -23;
    JavaVM* vm = nullptr;
    if (env->GetJavaVM(&vm) != JNI_OK) return -24;
    const char* root = env->GetStringUTFChars(directory, nullptr);
    if (!root) return -25;
    const int result = startEngine(root, vm, width, height);
    env->ReleaseStringUTFChars(directory, root);
    return result;
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_X11NativeEngine_await(JNIEnv* env, jobject) {
    jint values[5]{-26};
    if (awaitEngine) values[0] = awaitEngine(values + 1);
    jintArray result = env->NewIntArray(5);
    if (result) env->SetIntArrayRegion(result, 0, 5, values);
    return result;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11NativeEngine_surface(JNIEnv* env, jobject, jobject surface) {
    if (!attachSurface) return -62;
    ANativeWindow* window = surface ? ANativeWindow_fromSurface(env, surface) : nullptr;
    if (surface && !window) return -63;
    return attachSurface(window);
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_zmide_terma_X11NativeEngine_grant(JNIEnv* env, jobject, jint mode) {
    if (!grantClient || mode < 0 || mode > 1) return nullptr;
    unsigned char bytes[128]{};
    const int length = grantClient(mode, bytes, sizeof(bytes));
    jbyteArray result = length >= 23 && length <= 128 ? env->NewByteArray(length) : nullptr;
    if (result) env->SetByteArrayRegion(result, 0, length, reinterpret_cast<jbyte*>(bytes));
    volatile unsigned char* secret = bytes;
    for (size_t i = 0; i < sizeof(bytes); ++i) secret[i] = 0;
    return result;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11NativeEngine_revoke(JNIEnv*, jobject, jlong id) {
    return revokeClient && id > 0 && id <= UINT32_MAX ? revokeClient(static_cast<uint32_t>(id)) : -120;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11NativeEngine_input(JNIEnv*, jobject, jint type, jint code, jint value, jint x, jint y) {
    return sendInput ? sendInput(type, code, value, x, y) : -83;
}
