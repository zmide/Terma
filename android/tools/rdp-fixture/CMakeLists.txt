cmake_minimum_required(VERSION 3.22.1)
project(terma_rdp_test_fixture)
set(CMAKE_CXX_STANDARD 20)
add_subdirectory("../../app/src/main/cpp/rdp" "${CMAKE_CURRENT_BINARY_DIR}/rdp")
add_library(terma-rdp-fixture SHARED rdp-fixture.cpp rdp-clipboard-fixture.cpp rdp-audio-fixture.cpp rdp-display-fixture.cpp
        ../../app/src/main/cpp/rdp/rdp-display.cpp ../../app/src/main/cpp/rdp/rdp-cursor.cpp
        ../../app/src/main/cpp/rdp/rdp-pointer-pixels.cpp)
target_include_directories(terma-rdp-fixture PRIVATE
        "${TERMA_RDP_CACHE}/freerdp-3.34.2/include"
        "${TERMA_RDP_CACHE}/freerdp-3.34.2/winpr/include"
        "${CMAKE_CURRENT_BINARY_DIR}/rdp/freerdp/include"
        "${CMAKE_CURRENT_BINARY_DIR}/rdp/freerdp/winpr/include")
target_link_libraries(terma-rdp-fixture PRIVATE freerdp winpr android log)
target_compile_options(terma-rdp-fixture PRIVATE -Wall -Wextra -Werror -fvisibility=hidden)
target_link_options(terma-rdp-fixture PRIVATE "-Wl,--exclude-libs,libssl.a:libcrypto.a" "-Wl,-Bsymbolic"
        "-Wl,--undefined=JNI_OnLoad" "-Wl,--undefined=JNI_OnUnload"
        "-Wl,--version-script=${CMAKE_CURRENT_SOURCE_DIR}/exports.map" "-Wl,-z,max-page-size=16384")
set_property(TARGET terma-rdp-fixture APPEND PROPERTY LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/exports.map")
