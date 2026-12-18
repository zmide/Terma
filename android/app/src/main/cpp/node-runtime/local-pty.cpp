#include <node.h>
#include <node_buffer.h>
#include <cerrno>
#include <csignal>
#include <climits>
#include <cstring>
#include <cstdlib>
#include <dirent.h>
#include <fcntl.h>
#include <map>
#include <poll.h>
#include <pty.h>
#include <string>
#include <thread>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

namespace {
using v8::FunctionCallbackInfo;
using v8::Value;
struct Child { int fd; pid_t pid; };
std::map<int, Child> children;
int nextId = 0;

void fail(const FunctionCallbackInfo<Value>& args, const char* message) {
    args.GetIsolate()->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8(args.GetIsolate(), message).ToLocalChecked()));
}
int integer(const FunctionCallbackInfo<Value>& args, int index) {
    return args[index]->Int32Value(args.GetIsolate()->GetCurrentContext()).FromMaybe(0);
}
auto findChild(const FunctionCallbackInfo<Value>& args) {
    return children.find(integer(args, 0));
}
void terminate(Child child) {
    siginfo_t status {};
    int owned;
    do { owned = waitid(P_PID, child.pid, &status, WEXITED | WNOHANG | WNOWAIT); }
    while (owned < 0 && errno == EINTR);
    // Never signal a potentially reused PID if another reaper took this child.
    if (owned < 0) { close(child.fd); return; }
    // Interactive jobs use separate process groups. Kill only processes in this
    // app-owned terminal session, including background jobs, before its leader.
    if (DIR* proc = opendir("/proc")) {
        while (const auto entry = readdir(proc)) {
            char* end = nullptr;
            const long pid = strtol(entry->d_name, &end, 10);
            if (pid > 0 && end && *end == '\0' && getsid(pid) == child.pid) kill(pid, SIGKILL);
        }
        closedir(proc);
    }
    kill(-child.pid, SIGKILL);
    kill(child.pid, SIGKILL);
    close(child.fd);
}
void reap(pid_t pid) {
    int status;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
}
void cleanup(void*) {
    for (auto& [id, child] : children) { terminate(child); reap(child.pid); }
    children.clear();
}
void spawn(const FunctionCallbackInfo<Value>& args) {
    const int cols = integer(args, 0), rows = integer(args, 1);
    if (children.size() >= 12 || nextId == INT_MAX || cols < 2 || cols > 500 || rows < 1 || rows > 300) {
        return fail(args, "LOCAL_TERMINAL_INVALID");
    }
    const char* home = getenv("TERMA_ANDROID_TERMINAL_HOME");
    if (!home || home[0] != '/') return fail(args, "LOCAL_TERMINAL_FAILED");
    // Allocate before fork; the child never calls Node, the JVM or logging.
    std::vector<std::string> environment = {
        "PATH=/system/bin:/system/xbin", std::string("HOME=") + home,
        std::string("TMPDIR=") + home + "/.tmp", "TERM=xterm-256color",
        "COLORTERM=truecolor", "LANG=C.UTF-8", "SHELL=/system/bin/sh",
        std::string("ENV=") + home + "/.terma-init"
    };
    std::vector<char*> envp;
    for (auto& item : environment) envp.push_back(item.data());
    envp.push_back(nullptr);
    char shell[] = "/system/bin/sh", interactive[] = "-i";
    char* argv[] = {shell, interactive, nullptr};
    struct rlimit limit {};
    if (getrlimit(RLIMIT_NOFILE, &limit) != 0 || limit.rlim_max > INT_MAX) {
        return fail(args, "LOCAL_TERMINAL_FAILED");
    }
    int fdLimit = static_cast<int>(limit.rlim_max);
    // Limits may have been lowered while higher descriptors remain open.
    DIR* descriptors = opendir("/proc/self/fd");
    if (!descriptors) return fail(args, "LOCAL_TERMINAL_FAILED");
    while (const auto entry = readdir(descriptors)) {
        char* end = nullptr;
        const long fd = strtol(entry->d_name, &end, 10);
        if (end && *end == '\0' && fd >= fdLimit && fd < INT_MAX) fdLimit = fd + 1;
    }
    closedir(descriptors);
    int execPipe[2];
    if (pipe2(execPipe, O_CLOEXEC) != 0) return fail(args, "LOCAL_TERMINAL_FAILED");
    const pid_t parent = getpid();
    struct winsize size {};
    size.ws_col = cols; size.ws_row = rows;
    int master = -1;
    const pid_t pid = forkpty(&master, nullptr, nullptr, &size);
    if (pid == 0) {
        close(execPipe[0]);
        if (execPipe[1] != 3) {
            if (dup2(execPipe[1], 3) < 0) {
                const int error = errno;
                write(execPipe[1], &error, sizeof(error)); _exit(127);
            }
            close(execPipe[1]);
        }
        if (fcntl(3, F_SETFD, FD_CLOEXEC) < 0) {
            const int error = errno;
            write(3, &error, sizeof(error)); _exit(127);
        }
        // Prevent inherited JVM sockets, Node listeners and credential files.
        if (syscall(__NR_close_range, 4U, ~0U, 0) != 0) {
            for (int fd = 4; fd < fdLimit; ++fd) close(fd);
        }
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) {
            const int error = errno;
            write(3, &error, sizeof(error)); _exit(127);
        }
        if (getppid() != parent) _exit(127);
        if (chdir(home) == 0) execve(shell, argv, envp.data());
        const int error = errno;
        write(3, &error, sizeof(error));
        _exit(127);
    }
    close(execPipe[1]);
    if (pid < 0) { close(execPipe[0]); return fail(args, "LOCAL_TERMINAL_FAILED"); }
    struct pollfd ready {execPipe[0], POLLIN | POLLHUP, 0};
    int error = 0;
    const int result = poll(&ready, 1, 1500);
    const ssize_t count = result > 0 ? read(execPipe[0], &error, sizeof(error)) : -1;
    close(execPipe[0]);
    if (count != 0 || fcntl(master, F_SETFL, O_NONBLOCK) < 0
        || fcntl(master, F_SETFD, FD_CLOEXEC) < 0) {
        terminate({master, pid}); reap(pid);
        return fail(args, "LOCAL_TERMINAL_FAILED");
    }
    const int id = ++nextId;
    children.emplace(id, Child{master, pid});
    args.GetReturnValue().Set(id);
}
void read(const FunctionCallbackInfo<Value>& args) {
    const auto item = findChild(args);
    if (item == children.end()) return fail(args, "LOCAL_TERMINAL_NOT_FOUND");
    char buffer[32768];
    const ssize_t count = ::read(item->second.fd, buffer, sizeof(buffer));
    if (count > 0) {
        args.GetReturnValue().Set(node::Buffer::Copy(args.GetIsolate(), buffer, count).ToLocalChecked());
    } else if (count < 0 && errno != EAGAIN && errno != EINTR && errno != EIO) {
        fail(args, "LOCAL_TERMINAL_FAILED");
    }
}
void write(const FunctionCallbackInfo<Value>& args) {
    const auto item = findChild(args);
    if (item == children.end()) return fail(args, "LOCAL_TERMINAL_NOT_FOUND");
    if (!node::Buffer::HasInstance(args[1]) || node::Buffer::Length(args[1]) > 65536) {
        return fail(args, "LOCAL_TERMINAL_INVALID");
    }
    const ssize_t count = ::write(item->second.fd, node::Buffer::Data(args[1]), node::Buffer::Length(args[1]));
    if (count < 0 && errno != EAGAIN && errno != EINTR) return fail(args, "LOCAL_TERMINAL_FAILED");
    args.GetReturnValue().Set(static_cast<int>(count < 0 ? 0 : count));
}
void resize(const FunctionCallbackInfo<Value>& args) {
    const auto item = findChild(args);
    if (item == children.end()) return fail(args, "LOCAL_TERMINAL_NOT_FOUND");
    const int cols = integer(args, 1), rows = integer(args, 2);
    if (cols < 2 || cols > 500 || rows < 1 || rows > 300) return fail(args, "LOCAL_TERMINAL_INVALID");
    struct winsize size {};
    size.ws_col = cols; size.ws_row = rows;
    if (ioctl(item->second.fd, TIOCSWINSZ, &size) != 0) fail(args, "LOCAL_TERMINAL_FAILED");
}
void exited(const FunctionCallbackInfo<Value>& args) {
    const auto item = findChild(args);
    if (item == children.end()) return fail(args, "LOCAL_TERMINAL_NOT_FOUND");
    siginfo_t status {};
    const int result = waitid(P_PID, item->second.pid, &status, WEXITED | WNOHANG | WNOWAIT);
    // Leave the zombie allocated until close, preventing PID/session-ID reuse.
    args.GetReturnValue().Set((result == 0 && status.si_pid != 0) || (result < 0 && errno == ECHILD));
}
void close(const FunctionCallbackInfo<Value>& args) {
    const auto item = findChild(args);
    if (item == children.end()) return;
    const auto child = item->second;
    children.erase(item);
    terminate(child);
    std::thread([child] { reap(child.pid); }).detach();
}
void initialize(v8::Local<v8::Object> exports, v8::Local<Value>, v8::Local<v8::Context> context, void*) {
    NODE_SET_METHOD(exports, "spawn", spawn);
    NODE_SET_METHOD(exports, "read", read);
    NODE_SET_METHOD(exports, "write", write);
    NODE_SET_METHOD(exports, "resize", resize);
    NODE_SET_METHOD(exports, "exited", exited);
    NODE_SET_METHOD(exports, "close", close);
    node::AddEnvironmentCleanupHook(context->GetIsolate(), cleanup, nullptr);
}
NODE_MODULE_LINKED(terma_pty, initialize)
}
