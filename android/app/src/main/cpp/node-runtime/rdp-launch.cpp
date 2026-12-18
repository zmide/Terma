#include "rdp-launch.h"
#include <node.h>
#include <node_buffer.h>
#include <array>
#include "../rdp/rdp-display.h"

namespace {
JavaVM* vm = nullptr;
jobject bridge = nullptr;
jmethodID requestMethod = nullptr, disposeMethod = nullptr;
JNIEnv* environment() {
    JNIEnv* env = nullptr;
    return vm && vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_OK ? env : nullptr;
}
bool exception(JNIEnv* env) {
    if (!env->ExceptionCheck()) return false;
    env->ExceptionClear();
    return true;
}
void fail(const v8::FunctionCallbackInfo<v8::Value>& args, const char* code) {
    args.GetIsolate()->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8(args.GetIsolate(), code).ToLocalChecked()));
}
void request(const v8::FunctionCallbackInfo<v8::Value>& args) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args, "RDP_UNAVAILABLE");
    if (args.Length() != 2 || !args[0]->IsString() || args[0].As<v8::String>()->Length() > 4096
        || !node::Buffer::HasInstance(args[1]) || node::Buffer::Length(args[1]) > 8192)
        return fail(args, "RDP_INVALID");
    // Metadata is UTF-16; passwords remain bounded bytes and never enter JSON.
    v8::String::Value text(args.GetIsolate(), args[0]);
    if (!*text) return fail(args, "RDP_INVALID");
    jstring source = env->NewString(*text, text.length());
    if (exception(env) || !source) return fail(args, "RDP_UNAVAILABLE");
    const auto count = static_cast<jsize>(node::Buffer::Length(args[1]));
    jbyteArray password = env->NewByteArray(count);
    if (exception(env) || !password) { env->DeleteLocalRef(source); return fail(args, "RDP_UNAVAILABLE"); }
    env->SetByteArrayRegion(password, 0, count, reinterpret_cast<const jbyte*>(node::Buffer::Data(args[1])));
    int result = 3;
    if (!exception(env)) result = env->CallIntMethod(bridge, requestMethod, source, password);
    const bool failed = exception(env);
    // Kotlin also consumes the array; clear again on all JNI paths before dropping references.
    const std::array<jbyte, 8192> zeros{};
    env->SetByteArrayRegion(password, 0, count, zeros.data());
    const bool wipeFailed = exception(env);
    env->DeleteLocalRef(password); env->DeleteLocalRef(source);
    if (failed || wipeFailed) return fail(args, "RDP_UNAVAILABLE");
    args.GetReturnValue().Set(result);
}
void cleanup(void*) {
    JNIEnv* env = environment();
    if (env && bridge) { env->CallVoidMethod(bridge, disposeMethod); exception(env); }
}
void validDimensions(const v8::FunctionCallbackInfo<v8::Value>& args) {
    args.GetReturnValue().Set(args.Length() == 2 && args[0]->IsInt32() && args[1]->IsInt32()
        && terma::RdpDisplay::dimensions(args[0].As<v8::Int32>()->Value(), args[1].As<v8::Int32>()->Value()));
}
void initialize(v8::Local<v8::Object> exports, v8::Local<v8::Value>, v8::Local<v8::Context> context, void*) {
    NODE_SET_METHOD(exports, "request", request);
    NODE_SET_METHOD(exports, "validDimensions", validDimensions);
    node::AddEnvironmentCleanupHook(context->GetIsolate(), cleanup, nullptr);
}
NODE_MODULE_LINKED(terma_rdp_launch, initialize)
}

bool initializeRdpLaunch(JNIEnv* env) {
    if (bridge || env->GetJavaVM(&vm) != JNI_OK) return false;
    const auto type = env->FindClass("com/zmide/terma/NodeRdpLaunch");
    if (exception(env) || !type) return false;
    const auto field = env->GetStaticFieldID(type, "INSTANCE", "Lcom/zmide/terma/NodeRdpLaunch;");
    requestMethod = env->GetMethodID(type, "request", "(Ljava/lang/String;[B)I");
    disposeMethod = env->GetMethodID(type, "dispose", "()V");
    if (exception(env) || !field || !requestMethod || !disposeMethod) { env->DeleteLocalRef(type); return false; }
    const auto instance = env->GetStaticObjectField(type, field);
    env->DeleteLocalRef(type);
    if (exception(env) || !instance) return false;
    bridge = env->NewGlobalRef(instance); env->DeleteLocalRef(instance);
    return !exception(env) && bridge;
}
void releaseRdpLaunch(JNIEnv* env) {
    cleanup(nullptr);
    if (bridge) env->DeleteGlobalRef(bridge);
    bridge = nullptr; vm = nullptr;
}
