#include <jni.h>
#include <android/log.h>
#include <cstdlib>
#include <cstring>
#include <pthread.h>
#include <string>
#include <unistd.h>
#include <vector>

#include "node.h"
#include "usb-serial.h"
#include "rdp-launch.h"
#include "x11-authorization.h"

namespace {
constexpr char kLogTag[] = "TermaNodeRuntime";
int stdoutPipe[2];
int stderrPipe[2];

void* pumpOutput(void* value) {
    const int* fd = static_cast<const int*>(value);
    char buffer[2048];
    ssize_t count;
    while ((count = read(*fd, buffer, sizeof(buffer) - 1)) > 0) {
        if (buffer[count - 1] == '\n') --count;
        buffer[count] = '\0';
        __android_log_write(ANDROID_LOG_INFO, kLogTag, buffer);
    }
    return nullptr;
}

bool redirectOutput() {
    setvbuf(stdout, nullptr, _IONBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    if (pipe(stdoutPipe) != 0 || pipe(stderrPipe) != 0) return false;
    if (dup2(stdoutPipe[1], STDOUT_FILENO) < 0 || dup2(stderrPipe[1], STDERR_FILENO) < 0) return false;
    static pthread_t stdoutThread;
    static pthread_t stderrThread;
    if (pthread_create(&stdoutThread, nullptr, pumpOutput, &stdoutPipe[0]) != 0) return false;
    if (pthread_create(&stderrThread, nullptr, pumpOutput, &stderrPipe[0]) != 0) return false;
    pthread_detach(stdoutThread);
    pthread_detach(stderrThread);
    return true;
}

int runNode(int argc, char** argv) {
    return node::Start(argc, argv);
}
}

extern "C" JNIEXPORT void JNICALL
Java_com_zmide_terma_NodeRuntime_registerNodeDataDirPath(JNIEnv* env, jobject, jstring dataDir) {
    const char* path = env->GetStringUTFChars(dataDir, nullptr);
    if (!path) return;
    setenv("HOME", path, 1);
    env->ReleaseStringUTFChars(dataDir, path);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_zmide_terma_NodeRuntime_startNodeWithArguments(
        JNIEnv* env,
        jobject,
        jobjectArray arguments,
        jstring modulesPath,
        jboolean redirectOutputToLogcat,
        jobject usbSerial) {
    const char* path = env->GetStringUTFChars(modulesPath, nullptr);
    if (!path) return -1;
    setenv("NODE_PATH", path, 1);
    env->ReleaseStringUTFChars(modulesPath, path);

    const jsize argumentCount = env->GetArrayLength(arguments);
    if (argumentCount < 1 || argumentCount > 64) return -1;
    size_t bufferSize = 0;
    std::vector<std::string> values;
    values.reserve(argumentCount);
    for (jsize index = 0; index < argumentCount; ++index) {
        jstring value = static_cast<jstring>(env->GetObjectArrayElement(arguments, index));
        if (!value) return -1;
        const char* text = env->GetStringUTFChars(value, nullptr);
        if (!text) { env->DeleteLocalRef(value); return -1; }
        values.emplace_back(text);
        bufferSize += values.back().size() + 1;
        env->ReleaseStringUTFChars(value, text);
        env->DeleteLocalRef(value);
        if (bufferSize > 1024 * 1024) return -1;
    }

    std::vector<char> argumentBuffer(bufferSize, '\0');
    std::vector<char*> argv(static_cast<size_t>(argumentCount) + 1, nullptr);
    char* cursor = argumentBuffer.data();
    for (jsize index = 0; index < argumentCount; ++index) {
        const auto& value = values[index];
        const size_t length = value.size();
        memcpy(cursor, value.data(), length);
        argv[index] = cursor;
        cursor += length + 1;
    }

    if (redirectOutputToLogcat && !redirectOutput()) {
        __android_log_write(ANDROID_LOG_WARN, kLogTag, "stdout/stderr redirection failed");
    }
    if (!initializeUsbSerial(env, usbSerial)) return -1;
    if (!initializeRdpLaunch(env)) { releaseUsbSerial(env); return -1; }
    if (!initializeX11Authorization(env)) { releaseRdpLaunch(env); releaseUsbSerial(env); return -1; }
    const int result = runNode(argumentCount, argv.data());
    releaseX11Authorization(env);
    releaseRdpLaunch(env);
    releaseUsbSerial(env);
    return result;
}
