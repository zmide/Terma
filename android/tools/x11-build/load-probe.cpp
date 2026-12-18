// Instrumentation-only linker/compiler/server adapter. Never calls upstream JNI_OnLoad.
#include <dlfcn.h>
#include <jni.h>
#include <unistd.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <limits.h>
#include <dirent.h>
#include <sys/socket.h>
#include <string.h>
#include <stdlib.h>
#include <initializer_list>
#include <android/native_window_jni.h>

using ServerEntry = int (*)(int, const char*, JavaVM*, int*);
static void* serverHandle = nullptr;
static ServerEntry serverEntry = nullptr;
static int (*productionStart)(const char*, JavaVM*) = nullptr;
static int (*productionAwait)(int*) = nullptr;
static int (*surfaceEntry)(ANativeWindow*) = nullptr;

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11ProcessProbe_startServer(JNIEnv* env, jobject, jstring library, jstring directory,
                                              jboolean authenticated) {
    if (serverHandle || !library || !directory) return -20;
    const char* path = env->GetStringUTFChars(library, nullptr);
    if (!path) return -21;
    serverHandle = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    env->ReleaseStringUTFChars(library, path);
    if (!serverHandle) return -22;
    serverEntry = reinterpret_cast<ServerEntry>(dlsym(serverHandle, "termaX11FixtureServer"));
    surfaceEntry = reinterpret_cast<int (*)(ANativeWindow*)>(dlsym(serverHandle, "termaX11Surface"));
    if (!serverEntry) {
        productionStart = reinterpret_cast<int (*)(const char*, JavaVM*)>(dlsym(serverHandle, "termaX11Start"));
        productionAwait = reinterpret_cast<int (*)(int*)>(dlsym(serverHandle, "termaX11Await"));
    }
    if ((!serverEntry && (!productionStart || !productionAwait)) || !surfaceEntry) return -23;
    JavaVM* vm = nullptr;
    if (env->GetJavaVM(&vm) != JNI_OK) return -24;
    const char* root = env->GetStringUTFChars(directory, nullptr);
    if (!root) return -25;
    const int result = serverEntry ? serverEntry(authenticated ? 2 : 0, root, vm, nullptr) :
        authenticated ? productionStart(root, vm) : -27;
    env->ReleaseStringUTFChars(directory, root);
    // Keep the library loaded for its server and renderer threads until this process dies.
    return result;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11ProcessProbe_checkAuthorization(JNIEnv*, jobject, jint variant) {
    return serverEntry && variant >= 0 && variant <= 6 ?
        serverEntry(3 + variant, nullptr, nullptr, nullptr) : -60;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11ProcessProbe_surface(JNIEnv* env, jobject, jobject surface) {
    if (!surfaceEntry) return -62;
    ANativeWindow* window = surface ? ANativeWindow_fromSurface(env, surface) : nullptr;
    if (surface && !window) return -63;
    return surfaceEntry(window);
}

extern "C" JNIEXPORT jintArray JNICALL
Java_com_zmide_terma_X11ProcessProbe_awaitServer(JNIEnv* env, jobject) {
    jint values[7] = {-26};
    if (serverEntry) values[0] = serverEntry(1, nullptr, nullptr, values + 1);
    else if (productionAwait) {
        values[0] = productionAwait(values + 1);
        if (values[0] == 0) {
            DIR* directory = opendir("/proc/self/fd");
            if (!directory) values[0] = -28;
            else {
                while (dirent* item = readdir(directory)) {
                    char* end = nullptr;
                    long fd = strtol(item->d_name, &end, 10);
                    if (!end || *end || fd < 0 || fd > INT_MAX) continue;
                    int listening = 0; socklen_t size = sizeof(listening);
                    if (getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &listening, &size) != 0) continue;
                    if (listening) ++values[5];
                    sockaddr_storage address{}; size = sizeof(address);
                    if (getsockname(fd, reinterpret_cast<sockaddr*>(&address), &size) != 0) values[0] = -29;
                    if (address.ss_family == AF_INET || address.ss_family == AF_INET6) ++values[6];
                }
                closedir(directory);
            }
        }
    }
    jintArray result = env->NewIntArray(7);
    if (result) env->SetIntArrayRegion(result, 0, 7, values);
    return result;
}

static jstring probeEngine(JNIEnv* env, jstring library) {
    const char* path = env->GetStringUTFChars(library, nullptr);
    if (!path) return nullptr;
    void* handle = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    env->ReleaseStringUTFChars(library, path);
    if (!handle) {
        const char* error = dlerror();
        return env->NewStringUTF(error ? error : "Android linker rejected the engine");
    }
    const bool symbols = dlsym(handle, "JNI_OnLoad") && dlsym(handle, "lorieMain");
    const int closed = dlclose(handle);
    return env->NewStringUTF(!symbols ? "Missing pinned engine entrypoints" :
                            closed ? "Engine did not unload" : "");
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_zmide_terma_X11BuildFixture_probe(JNIEnv* env, jobject, jstring library) {
    return probeEngine(env, library);
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_zmide_terma_X11ProcessProbe_probe(JNIEnv* env, jobject, jstring library) {
    return probeEngine(env, library);
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_zmide_terma_X11ProcessProbe_probeProduction(JNIEnv* env, jobject, jstring library) {
    if (!library) return env->NewStringUTF("Missing production engine");
    const char* path = env->GetStringUTFChars(library, nullptr);
    if (!path) return nullptr;
    void* handle = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    env->ReleaseStringUTFChars(library, path);
    if (!handle) return env->NewStringUTF("Production engine rejected by linker");
    bool valid = true;
    for (const char* name : {"termaX11Start", "termaX11StartSized", "termaX11Await", "termaX11Surface", "termaX11Grant", "termaX11Revoke", "termaX11Input"})
        valid = valid && dlsym(handle, name);
    for (const char* name : {"JNI_OnLoad", "lorieMain", "termaX11FixtureServer", "termaX11FixtureKeymap", "termaX11FixtureRules"})
        valid = valid && !dlsym(handle, name);
    const int closed = dlclose(handle);
    return env->NewStringUTF(!valid ? "Production ABI exposes the wrong entrypoints" : closed ? "Production engine did not unload" : "");
}

// Deliberately ends only the debug fixture's dedicated process, like the upstream engine.
extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_X11ProcessProbe_terminate(JNIEnv*, jobject) {
    _exit(73);
}

// One compilation per private fixture process: xkbcomp has process-global parser state.
extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11ProcessProbe_compile(JNIEnv* env, jobject, jstring library, jstring directory, jint mode) {
    static bool attempted = false;
    if (attempted || !library || !directory || mode < 0 || mode > 8) return -1;
    attempted = true;
    const char* path = env->GetStringUTFChars(library, nullptr);
    if (!path) return -2;
    void* engine = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    env->ReleaseStringUTFChars(library, path);
    if (!engine) return -3;
    auto compiler = reinterpret_cast<int (*)(int, char**)>(dlsym(engine, "termaX11FixtureKeymap"));
    if (!compiler) { dlclose(engine); return -4; }
    const char* root = env->GetStringUTFChars(directory, nullptr);
    if (!root) { dlclose(engine); return -5; }
    struct stat info{};
    char input[PATH_MAX], output[PATH_MAX], option[PATH_MAX];
    const bool valid = root[0] == '/' && strlen(root) < PATH_MAX - 32 &&
        lstat(root, &info) == 0 && S_ISDIR(info.st_mode) && info.st_uid == getuid() &&
        !(info.st_mode & (S_IRWXG | S_IRWXO));
    if (!valid) { env->ReleaseStringUTFChars(directory, root); dlclose(engine); return -6; }
    snprintf(input, sizeof(input), "%s/fixture.xkb", root);
    snprintf(output, sizeof(output), "%s/result.xkm", root);
    snprintf(option, sizeof(option), "-R%s", root);
    env->ReleaseStringUTFChars(directory, root);
    int fd = open(input, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) { dlclose(engine); return -7; }
    const char* layouts[] = {"us", "cn", "de"};
    char keymap[4096];
    if (mode >= 4) {
        auto rules = reinterpret_cast<int (*)(const char*, int, char*, size_t)>(dlsym(engine, "termaX11FixtureRules"));
        const int ruleResult = rules ? rules(option + 2, mode, keymap, sizeof(keymap)) : -1;
        if (ruleResult != 0) {
            close(fd); dlclose(engine); return -20 + ruleResult;
        }
    } else if (mode == 3) snprintf(keymap, sizeof(keymap), "this is not a keymap;\n");
    else snprintf(keymap, sizeof(keymap), "xkb_keymap { xkb_keycodes { include \"evdev+aliases(qwerty)\" }; "
        "xkb_types { include \"complete\" }; xkb_compatibility { include \"complete\" }; "
        "xkb_symbols { include \"pc+%s+inet(evdev)\" }; };\n", layouts[mode]);
    const size_t size = strlen(keymap);
    if (write(fd, keymap, size) != static_cast<ssize_t>(size)) { close(fd); dlclose(engine); return -8; }
    close(fd);
    fd = open(input, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    int previous = dup(STDIN_FILENO);
    if (fd < 0 || previous < 0 || dup2(fd, STDIN_FILENO) < 0) {
        if (fd >= 0) close(fd);
        if (previous >= 0) close(previous);
        dlclose(engine); return -9;
    }
    close(fd);
    clearerr(stdin);
    umask(0077);
    char program[] = "xkbcomp", warnings[] = "-w0", format[] = "-xkm", standardInput[] = "-";
    char* args[] = {program, warnings, option, format, standardInput, output, nullptr};
    const int result = compiler(6, args);
    if (dup2(previous, STDIN_FILENO) < 0) { close(previous); dlclose(engine); return -10; }
    close(previous);
    clearerr(stdin);
    dlclose(engine);
    return result;
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_com_zmide_terma_X11ProcessProbe_authorization(JNIEnv* env, jobject, jint mode) {
    if (!serverHandle || mode < 0 || mode > 1) return nullptr;
    auto grant = reinterpret_cast<int (*)(int, unsigned char*, size_t)>(
        dlsym(serverHandle, "termaX11Grant"));
    unsigned char bytes[128]{};
    const int length = grant ? grant(mode, bytes, sizeof(bytes)) : -1;
    // The debug protocol probe has no lease ownership; preserve its cookie-only descriptor.
    jbyteArray result = length >= 23 && length <= 128 ? env->NewByteArray(length - 4) : nullptr;
    if (result) env->SetByteArrayRegion(result, 0, length - 4, reinterpret_cast<jbyte*>(bytes));
    memset(bytes, 0, sizeof(bytes));
    if (!result && !env->ExceptionCheck()) {
        char message[48];
        snprintf(message, sizeof(message), "X11_GRANT_STAGE_%d", length);
        const auto type = env->FindClass("java/lang/IllegalStateException");
        if (type) { env->ThrowNew(type, message); env->DeleteLocalRef(type); }
    }
    return result;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_X11ProcessProbe_input(JNIEnv*, jobject, jint type, jint code, jint value, jint x, jint y) {
    if (!serverHandle) return -83;
    auto send = reinterpret_cast<int (*)(int, int, int, int, int)>(dlsym(serverHandle, "termaX11Input"));
    return send ? send(type, code, value, x, y) : -84;
}
