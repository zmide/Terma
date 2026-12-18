#include "usb-serial.h"
#include <node.h>
#include <node_buffer.h>
#include <string>

namespace {
JavaVM* vm = nullptr;
jobject bridge = nullptr;
jmethodID requestMethod = nullptr, readMethod = nullptr, writeMethod = nullptr;

// Binding calls run on the Java-origin Node thread. Never reuse a JNIEnv on another thread.
JNIEnv* environment() {
    JNIEnv* env = nullptr;
    return vm && vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_OK ? env : nullptr;
}
void fail(const v8::FunctionCallbackInfo<v8::Value>& args, const char* code = "USB_SERIAL_IO") {
    args.GetIsolate()->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8(args.GetIsolate(), code).ToLocalChecked()));
}
bool exception(JNIEnv* env) {
    if (!env->ExceptionCheck()) return false;
    env->ExceptionClear(); // Never copy Java driver exceptions or device metadata into JS/logs.
    return true;
}
bool validId(const v8::FunctionCallbackInfo<v8::Value>& args) {
    return args.Length() >= 1 && args[0]->IsInt32() && args[0].As<v8::Int32>()->Value() > 0;
}
void request(const v8::FunctionCallbackInfo<v8::Value>& args) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    if (args.Length() != 1 || !args[0]->IsString() || args[0].As<v8::String>()->Length() > 8192)
        return fail(args, "USB_SERIAL_INVALID");
    // JSON protocol is ASCII (opaque IDs/integers/actions); reject NUL/non-ASCII at this boundary.
    v8::String::Utf8Value text(args.GetIsolate(), args[0]);
    if (!*text) return fail(args);
    for (int i = 0; i < text.length(); i++)
        if ((*text)[i] <= 0 || static_cast<unsigned char>((*text)[i]) > 127)
            return fail(args, "USB_SERIAL_INVALID");
    jstring source = env->NewStringUTF(*text);
    if (exception(env) || !source) return fail(args);
    auto result = static_cast<jstring>(env->CallObjectMethod(bridge, requestMethod, source));
    env->DeleteLocalRef(source);
    if (exception(env) || !result) return fail(args);
    // Use UTF-16: Java modified UTF-8 is not valid standard UTF-8 for all labels.
    const jsize length = env->GetStringLength(result);
    if (length > 256 * 1024) { env->DeleteLocalRef(result); return fail(args); }
    const jchar* value = env->GetStringChars(result, nullptr);
    if (exception(env) || !value) { env->DeleteLocalRef(result); return fail(args); }
    v8::Local<v8::String> output;
    const bool ok = v8::String::NewFromTwoByte(args.GetIsolate(), value, v8::NewStringType::kNormal, length).ToLocal(&output);
    env->ReleaseStringChars(result, value); env->DeleteLocalRef(result);
    if (!ok) return;
    args.GetReturnValue().Set(output);
}
void read(const v8::FunctionCallbackInfo<v8::Value>& args) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    if (args.Length() != 1 || !validId(args)) return fail(args, "USB_SERIAL_INVALID");
    auto bytes = static_cast<jbyteArray>(env->CallObjectMethod(bridge, readMethod, args[0].As<v8::Int32>()->Value()));
    if (exception(env) || !bytes) return fail(args);
    const jsize count = env->GetArrayLength(bytes);
    if (count > 32768) { env->DeleteLocalRef(bytes); return fail(args); }
    char data[32768];
    env->GetByteArrayRegion(bytes, 0, count, reinterpret_cast<jbyte*>(data));
    env->DeleteLocalRef(bytes);
    if (exception(env)) return fail(args);
    v8::Local<v8::Object> buffer;
    if (node::Buffer::Copy(args.GetIsolate(), data, count).ToLocal(&buffer)) args.GetReturnValue().Set(buffer);
}
void write(const v8::FunctionCallbackInfo<v8::Value>& args) {
    JNIEnv* env = environment();
    if (!env || !bridge) return fail(args);
    if (args.Length() != 2 || !validId(args) || !node::Buffer::HasInstance(args[1]))
        return fail(args, "USB_SERIAL_INVALID");
    const size_t count = node::Buffer::Length(args[1]);
    if (!count || count > 65536) return fail(args, "USB_SERIAL_INVALID");
    jbyteArray bytes = env->NewByteArray(count);
    if (exception(env) || !bytes) return fail(args);
    env->SetByteArrayRegion(bytes, 0, count, reinterpret_cast<const jbyte*>(node::Buffer::Data(args[1])));
    if (exception(env)) { env->DeleteLocalRef(bytes); return fail(args); }
    env->CallVoidMethod(bridge, writeMethod, args[0].As<v8::Int32>()->Value(), bytes);
    env->DeleteLocalRef(bytes);
    if (exception(env)) fail(args);
}
void cleanup(void*) {
    JNIEnv* env = environment();
    if (!env || !bridge) return;
    jstring command = env->NewStringUTF("{\"action\":\"dispose\"}");
    if (exception(env) || !command) return;
    auto result = env->CallObjectMethod(bridge, requestMethod, command);
    env->DeleteLocalRef(command);
    if (result) env->DeleteLocalRef(result);
    exception(env);
}
void initialize(v8::Local<v8::Object> exports, v8::Local<v8::Value>, v8::Local<v8::Context> context, void*) {
    NODE_SET_METHOD(exports, "request", request);
    NODE_SET_METHOD(exports, "read", read);
    NODE_SET_METHOD(exports, "write", write);
    node::AddEnvironmentCleanupHook(context->GetIsolate(), cleanup, nullptr);
}
NODE_MODULE_LINKED(terma_usb_serial, initialize)
}

bool initializeUsbSerial(JNIEnv* env, jobject value) {
    if (bridge || !value || env->GetJavaVM(&vm) != JNI_OK) return false;
    const jclass type = env->GetObjectClass(value);
    if (exception(env) || !type) return false;
    requestMethod = env->GetMethodID(type, "request", "(Ljava/lang/String;)Ljava/lang/String;");
    if (exception(env) || !requestMethod) { env->DeleteLocalRef(type); return false; }
    readMethod = env->GetMethodID(type, "read", "(I)[B");
    if (exception(env) || !readMethod) { env->DeleteLocalRef(type); return false; }
    writeMethod = env->GetMethodID(type, "write", "(I[B)V");
    env->DeleteLocalRef(type);
    if (exception(env) || !requestMethod || !readMethod || !writeMethod) return false;
    bridge = env->NewGlobalRef(value);
    return !exception(env) && bridge;
}
void releaseUsbSerial(JNIEnv* env) {
    cleanup(nullptr);
    if (bridge) env->DeleteGlobalRef(bridge);
    bridge = nullptr; vm = nullptr;
}
