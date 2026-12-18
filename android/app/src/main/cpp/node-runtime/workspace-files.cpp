#include <node.h>
#include <cerrno>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

namespace {
// Internal Node binding only. Web callers still pass virtual workspace paths
// through the existing authenticated file API, never descriptors or real paths.
void commitUpload(const v8::FunctionCallbackInfo<v8::Value>& args) {
    auto* isolate = args.GetIsolate();
    auto fail = [isolate](int error) {
        isolate->ThrowException(node::ErrnoException(isolate, error, "renameat2"));
    };
    if (args.Length() != 3 || !args[0]->IsInt32() || !args[1]->IsString() || !args[2]->IsString()) {
        return fail(EINVAL);
    }
    const int directory = args[0].As<v8::Int32>()->Value();
    const v8::String::Utf8Value sourceText(isolate, args[1]), targetText(isolate, args[2]);
    if (!*sourceText || !*targetText) return fail(EINVAL);
    const std::string source(*sourceText, sourceText.length()), target(*targetText, targetText.length());
    auto basename = [](const std::string& name) {
        if (name.empty() || name.size() > 255 || name == "." || name == "..") return false;
        for (unsigned char character : name) {
            if (character < 32 || character == '/' || character == '\\') return false;
        }
        return true;
    };
    const bool privateSource = source.rfind(".terma-upload-", 0) == 0
        || (source.rfind(".terma-download-", 0) == 0 && source.size() > 5
            && source.compare(source.size() - 5, 5, ".part") == 0);
    if (!basename(source) || !basename(target) || !privateSource || source == target
        || target.rfind(".terma-upload-", 0) == 0 || target.rfind(".terma-edit-", 0) == 0
        || target.rfind(".terma-download-", 0) == 0) {
        return fail(EINVAL);
    }
    struct stat parent {}, file {};
    if (fstat(directory, &parent) != 0) return fail(errno);
    if (!S_ISDIR(parent.st_mode) || parent.st_uid != geteuid()) return fail(EACCES);
    if (fstatat(directory, source.c_str(), &file, AT_SYMLINK_NOFOLLOW) != 0) return fail(errno);
    if (!S_ISREG(file.st_mode) || file.st_nlink != 1 || file.st_uid != geteuid()) return fail(EACCES);
    // Android app policy denies hard links. Atomic no-replace rename retains
    // the same completed-file/no-overwrite contract. Fail closed if unsupported.
    constexpr unsigned int noReplace = 1; // RENAME_NOREPLACE
    if (syscall(__NR_renameat2, directory, source.c_str(), directory, target.c_str(), noReplace) != 0) {
        fail(errno);
    }
}

void initialize(v8::Local<v8::Object> exports, v8::Local<v8::Value>, v8::Local<v8::Context>, void*) {
    NODE_SET_METHOD(exports, "commitUpload", commitUpload);
}
NODE_MODULE_LINKED(terma_files, initialize)
}
