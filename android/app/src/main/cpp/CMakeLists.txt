cmake_minimum_required(VERSION 3.22.1)
project(terma_node_runtime)

add_library(
        terma-node-runtime
        SHARED
        node-runtime/native-lib.cpp
        node-runtime/local-pty.cpp
        node-runtime/workspace-files.cpp
        node-runtime/usb-serial.cpp
        node-runtime/rdp-launch.cpp
        node-runtime/x11-authorization.cpp
)

target_include_directories(terma-node-runtime PRIVATE
        "${TERMA_NODE_ROOT}/include/node"
)

add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES
        IMPORTED_LOCATION "${TERMA_NODE_ROOT}/bin/${ANDROID_ABI}/libnode.so"
)

find_library(log-lib log)
target_link_libraries(terma-node-runtime node ${log-lib})
target_link_options(terma-node-runtime PRIVATE "-Wl,-z,max-page-size=16384")

add_subdirectory(rdp)

add_library(terma-x11-runtime SHARED x11/native-x11.cpp)
target_compile_options(terma-x11-runtime PRIVATE -Wall -Wextra -Werror -fvisibility=hidden)
target_link_options(terma-x11-runtime PRIVATE "-Wl,-z,max-page-size=16384")
target_link_libraries(terma-x11-runtime PRIVATE dl android)
