#include "x11-authorization.h"
#include <node.h>
#include <node_buffer.h>
#include <array>

namespace {
JavaVM* vm = nullptr;
jobject bridge = nullptr;
jmethodID authorizeMethod, activeMethod, availableMethod, releaseMethod, disposeMethod;
jmethodID requestXdmcpMethod, xdmcpStatusMethod, prepareXdmcpMethod, connectedXdmcpMethod;
jmethodID finishXdmcpMethod, authorizeXdmcpMethod, shutdownMethod;
JNIEnv* environment() {
    JNIEnv* env = nullptr;
    return vm && vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_OK ? env : nullptr;
}
bool exception(JNIEnv* env) {
    if (!env->ExceptionCheck()) return false;
    env->ExceptionClear(); return true;
}
void fail(const v8::FunctionCallbackInfo<v8::Value>& args) {
    args.GetIsolate()->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8Literal(args.GetIsolate(), "X11_UNAVAILABLE")));
}
jstring text(const v8::FunctionCallbackInfo<v8::Value>& args, JNIEnv* env, int maximum, int count = 1) {
    if (args.Length() != count || !args[0]->IsString() || args[0].As<v8::String>()->Length() > maximum) return nullptr;
    v8::String::Value value(args.GetIsolate(), args[0]);
    return *value ? env->NewString(*value, value.length()) : nullptr;
}
void available(const v8::FunctionCallbackInfo<v8::Value>& args) {
    JNIEnv* env = environment();
    if (!env || !bridge || args.Length() != 0) return fail(args);
    const bool result = env->CallBooleanMethod(bridge, availableMethod);
    if (exception(env)) return fail(args);
    args.GetReturnValue().Set(result);
}
void authorization(const v8::FunctionCallbackInfo<v8::Value>& args, bool xdmcp) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    jstring mode = text(args, env, xdmcp ? 36 : 9);
    if (exception(env) || !mode) return fail(args);
    auto bytes = static_cast<jbyteArray>(env->CallObjectMethod(bridge, xdmcp ? authorizeXdmcpMethod : authorizeMethod, mode));
    env->DeleteLocalRef(mode);
    if (exception(env) || !bytes) return fail(args);
    const jsize length = env->GetArrayLength(bytes);
    std::array<jbyte, 160> copy{};
    bool valid = length > 0 && length <= static_cast<jsize>(copy.size());
    if (valid) env->GetByteArrayRegion(bytes, 0, length, copy.data());
    valid = !exception(env) && valid;
    v8::MaybeLocal<v8::Object> result;
    if (valid) result = node::Buffer::Copy(args.GetIsolate(), reinterpret_cast<char*>(copy.data()), length);
    copy.fill(0);
    if (length > 0 && length <= static_cast<jsize>(copy.size())) env->SetByteArrayRegion(bytes, 0, length, copy.data());
    const bool failed = exception(env);
    env->DeleteLocalRef(bytes);
    v8::Local<v8::Object> value;
    if (!valid || failed || !result.ToLocal(&value)) {
        env->CallVoidMethod(bridge, disposeMethod); exception(env); return fail(args);
    }
    args.GetReturnValue().Set(value);
}
void authorize(const v8::FunctionCallbackInfo<v8::Value>& args) { authorization(args, false); }
void authorizeXdmcp(const v8::FunctionCallbackInfo<v8::Value>& args) { authorization(args, true); }
void requestXdmcp(const v8::FunctionCallbackInfo<v8::Value>& args) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    jstring source = text(args, env, 4096);
    if (exception(env) || !source) return fail(args);
    auto result = static_cast<jstring>(env->CallObjectMethod(bridge, requestXdmcpMethod, source));
    env->DeleteLocalRef(source);
    if (exception(env) || !result) return fail(args);
    const jsize length = env->GetStringLength(result);
    const bool lengthFailed = exception(env);
    if (lengthFailed || length < 1 || length > 36) {env->DeleteLocalRef(result); return fail(args);}
    const jchar* chars = env->GetStringChars(result, nullptr);
    if (exception(env) || !chars) {env->DeleteLocalRef(result); return fail(args);}
    const auto value = v8::String::NewFromTwoByte(args.GetIsolate(), chars, v8::NewStringType::kNormal, length);
    env->ReleaseStringChars(result, chars);
    env->DeleteLocalRef(result);
    v8::Local<v8::String> output;
    if (exception(env) || !value.ToLocal(&output)) return fail(args);
    args.GetReturnValue().Set(output);
}
void xdmcpState(const v8::FunctionCallbackInfo<v8::Value>& args, int operation) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    jstring id = text(args, env, 36, operation == 3 ? 2 : 1);
    if (exception(env) || !id) return fail(args);
    int result = -1;
    if (operation == 0) result = env->CallIntMethod(bridge, xdmcpStatusMethod, id);
    else if (operation == 1 || operation == 2)
        result = env->CallBooleanMethod(bridge, operation == 1 ? prepareXdmcpMethod : connectedXdmcpMethod, id);
    else {
        if (!args[1]->IsInt32() || args[1].As<v8::Int32>()->Value() < 0 || args[1].As<v8::Int32>()->Value() > 3) {
            env->DeleteLocalRef(id); return fail(args);
        }
        env->CallVoidMethod(bridge, finishXdmcpMethod, id, args[1].As<v8::Int32>()->Value());
    }
    env->DeleteLocalRef(id);
    if (exception(env) || (operation == 0 && (result < -1 || result > 5))) return fail(args);
    if (operation == 0) args.GetReturnValue().Set(result);
    else if (operation != 3) args.GetReturnValue().Set(result != 0);
}
void xdmcpStatus(const v8::FunctionCallbackInfo<v8::Value>& args) {xdmcpState(args, 0);}
void prepareXdmcp(const v8::FunctionCallbackInfo<v8::Value>& args) {xdmcpState(args, 1);}
void connectedXdmcp(const v8::FunctionCallbackInfo<v8::Value>& args) {xdmcpState(args, 2);}
void finishXdmcp(const v8::FunctionCallbackInfo<v8::Value>& args) {xdmcpState(args, 3);}
void lease(const v8::FunctionCallbackInfo<v8::Value>& args, bool close) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    jstring id = text(args, env, 36);
    if (exception(env) || !id) return fail(args);
    bool result = false;
    if (close) env->CallVoidMethod(bridge, releaseMethod, id);
    else result = env->CallBooleanMethod(bridge, activeMethod, id);
    env->DeleteLocalRef(id);
    if (exception(env)) return fail(args);
    if (!close) args.GetReturnValue().Set(result);
}
void active(const v8::FunctionCallbackInfo<v8::Value>& args) { lease(args, false); }
void release(const v8::FunctionCallbackInfo<v8::Value>& args) { lease(args, true); }
void cleanup(void*) {
    JNIEnv* env = environment();
    if (env && bridge) { env->CallVoidMethod(bridge, shutdownMethod); exception(env); }
}
void initialize(v8::Local<v8::Object> exports, v8::Local<v8::Value>, v8::Local<v8::Context> context, void*) {
    NODE_SET_METHOD(exports, "available", available);
    NODE_SET_METHOD(exports, "authorize", authorize);
    NODE_SET_METHOD(exports, "active", active);
    NODE_SET_METHOD(exports, "release", release);
    NODE_SET_METHOD(exports, "requestXdmcp", requestXdmcp);
    NODE_SET_METHOD(exports, "xdmcpStatus", xdmcpStatus);
    NODE_SET_METHOD(exports, "prepareXdmcp", prepareXdmcp);
    NODE_SET_METHOD(exports, "connectedXdmcp", connectedXdmcp);
    NODE_SET_METHOD(exports, "finishXdmcp", finishXdmcp);
    NODE_SET_METHOD(exports, "authorizeXdmcp", authorizeXdmcp);
    node::AddEnvironmentCleanupHook(context->GetIsolate(), cleanup, nullptr);
}
NODE_MODULE_LINKED(terma_x11_authorization, initialize)
}
bool initializeX11Authorization(JNIEnv* env) {
    if (bridge || env->GetJavaVM(&vm) != JNI_OK) return false;
    const auto type = env->FindClass("com/zmide/terma/NodeX11Authorization");
    if (exception(env) || !type) return false;
    const auto field = env->GetStaticFieldID(type, "INSTANCE", "Lcom/zmide/terma/NodeX11Authorization;");
    authorizeMethod = env->GetMethodID(type, "authorize", "(Ljava/lang/String;)[B");
    activeMethod = env->GetMethodID(type, "active", "(Ljava/lang/String;)Z");
    availableMethod = env->GetMethodID(type, "available", "()Z");
    releaseMethod = env->GetMethodID(type, "release", "(Ljava/lang/String;)V");
    disposeMethod = env->GetMethodID(type, "dispose", "()V");
    requestXdmcpMethod = env->GetMethodID(type, "requestXdmcp", "(Ljava/lang/String;)Ljava/lang/String;");
    xdmcpStatusMethod = env->GetMethodID(type, "xdmcpStatus", "(Ljava/lang/String;)I");
    prepareXdmcpMethod = env->GetMethodID(type, "prepareXdmcp", "(Ljava/lang/String;)Z");
    connectedXdmcpMethod = env->GetMethodID(type, "connectedXdmcp", "(Ljava/lang/String;)Z");
    finishXdmcpMethod = env->GetMethodID(type, "finishXdmcp", "(Ljava/lang/String;I)V");
    authorizeXdmcpMethod = env->GetMethodID(type, "authorizeXdmcp", "(Ljava/lang/String;)[B");
    shutdownMethod = env->GetMethodID(type, "shutdown", "()V");
    if (exception(env) || !field || !authorizeMethod || !activeMethod || !availableMethod || !releaseMethod || !disposeMethod
        || !requestXdmcpMethod || !xdmcpStatusMethod || !prepareXdmcpMethod || !connectedXdmcpMethod
        || !finishXdmcpMethod || !authorizeXdmcpMethod || !shutdownMethod) {
        env->DeleteLocalRef(type); return false;
    }
    const auto instance = env->GetStaticObjectField(type, field);
    env->DeleteLocalRef(type);
    if (exception(env) || !instance) return false;
    bridge = env->NewGlobalRef(instance); env->DeleteLocalRef(instance);
    return !exception(env) && bridge;
}
void releaseX11Authorization(JNIEnv* env) {
    cleanup(nullptr);
    if (bridge) env->DeleteGlobalRef(bridge);
    bridge = nullptr; vm = nullptr;
}
