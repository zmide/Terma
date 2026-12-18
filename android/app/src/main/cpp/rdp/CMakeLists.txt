# FreeRDP is a separate JNI image. Its static crypto symbols must not resolve
# to (or become visible to) the independently bundled Node/OpenSSL runtime.
set(TERMA_RDP_CACHE "F:/tmp/cache/terma-rdp" CACHE PATH "Pinned RDP source cache")
set(TERMA_RDP_BUILD "F:/tmp/build/terma-rdp" CACHE PATH "Static RDP dependencies")
set(OPENSSL_ROOT_DIR "${TERMA_RDP_BUILD}/prefix/${ANDROID_ABI}")
set(OPENSSL_USE_STATIC_LIBS TRUE)
if(NOT EXISTS "${OPENSSL_ROOT_DIR}/lib/libssl.a")
    message(FATAL_ERROR "Run node android/tools/prepare-rdp.cjs before building Android")
endif()
set(OPENSSL_INCLUDE_DIR "${OPENSSL_ROOT_DIR}/include" CACHE PATH "" FORCE)
set(OPENSSL_SSL_LIBRARY "${OPENSSL_ROOT_DIR}/lib/libssl.a" CACHE FILEPATH "" FORCE)
set(OPENSSL_CRYPTO_LIBRARY "${OPENSSL_ROOT_DIR}/lib/libcrypto.a" CACHE FILEPATH "" FORCE)
find_package(OpenSSL REQUIRED)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
foreach(option WITH_CLIENT WITH_CLIENT_COMMON WITH_CLIENT_SDL WITH_SERVER WITH_SAMPLE
        WITH_CHANNELS WITH_MANPAGES WITH_X11 WITH_FFMPEG WITH_SWSCALE WITH_OPENH264
        WITH_AAD WITH_URIPARSER WITH_KRB5 WITH_WINPR_TOOLS WITH_OPENSLES WITH_AAUDIO
        WITH_JPEG WITH_PULSE WITH_ALSA WITH_OPUS WITH_CCACHE WITH_CLANG_FORMAT
        WITH_DEBUG_ALL BUILD_TESTING BUILD_TESTING_INTERNAL)
    set(${option} OFF CACHE BOOL "" FORCE)
endforeach()
# Only text clipboard, PCM output and display control are linked.
# No microphone, drives, printers or arbitrary dynamic plugins are included.
set(WITH_CHANNELS ON CACHE BOOL "" FORCE)
set(WITH_CLIENT_COMMON ON CACHE BOOL "" FORCE)
set(WITH_CLIENT_CHANNELS ON CACHE BOOL "" FORCE)
set(WITH_SERVER_CHANNELS OFF CACHE BOOL "" FORCE)
set(WITH_FUSE OFF CACHE BOOL "" FORCE)
file(GLOB channel_options "${TERMA_RDP_CACHE}/freerdp-3.34.2/channels/*/ChannelOptions.cmake")
foreach(channel_file ${channel_options})
    get_filename_component(channel_dir "${channel_file}" DIRECTORY)
    get_filename_component(channel_name "${channel_dir}" NAME)
    string(TOUPPER "${channel_name}" channel_name)
    set(CHANNEL_${channel_name} OFF CACHE BOOL "" FORCE)
    set(CHANNEL_${channel_name}_CLIENT OFF CACHE BOOL "" FORCE)
    set(CHANNEL_${channel_name}_SERVER OFF CACHE BOOL "" FORCE)
endforeach()
set(CHANNEL_CLIPRDR ON CACHE BOOL "" FORCE)
set(CHANNEL_CLIPRDR_CLIENT ON CACHE BOOL "" FORCE)
set(CHANNEL_RDPSND ON CACHE BOOL "" FORCE)
set(CHANNEL_RDPSND_CLIENT ON CACHE BOOL "" FORCE)
set(CHANNEL_DRDYNVC ON CACHE BOOL "" FORCE)
set(CHANNEL_DRDYNVC_CLIENT ON CACHE BOOL "" FORCE)
set(CHANNEL_DISP ON CACHE BOOL "" FORCE)
set(CHANNEL_DISP_CLIENT ON CACHE BOOL "" FORCE)
set(WITH_AAUDIO ON CACHE BOOL "" FORCE)
set(WITH_OPENSSL ON CACHE BOOL "" FORCE)
set(WITH_INTERNAL_RC4 ON CACHE BOOL "" FORCE)
set(WITH_INTERNAL_MD4 ON CACHE BOOL "" FORCE)
set(WITH_INTERNAL_MD5 ON CACHE BOOL "" FORCE)
set(WITH_JSON_DISABLED ON CACHE BOOL "" FORCE)
set(WITHOUT_WINPR_3x_DEPRECATED ON CACHE BOOL "" FORCE)
set(WITHOUT_FREERDP_3x_DEPRECATED ON CACHE BOOL "" FORCE)
# The embedded client has no proxy plugins; avoid a Windows-host native-path
# conversion emitting a trailing backslash into the generated C header.
set(PROXY_PLUGINDIR "unused" CACHE STRING "" FORCE)
add_subdirectory("${TERMA_RDP_CACHE}/freerdp-3.34.2" "${CMAKE_CURRENT_BINARY_DIR}/freerdp" EXCLUDE_FROM_ALL)

add_library(terma-rdp SHARED native-rdp.cpp rdp-display.cpp rdp-cursor.cpp rdp-pointer-pixels.cpp rdp-clipboard.cpp rdp-audio.cpp rdp-addins.cpp rdp-dynamic-display.cpp)
target_include_directories(terma-rdp PRIVATE
        "${TERMA_RDP_CACHE}/freerdp-3.34.2/include"
        "${TERMA_RDP_CACHE}/freerdp-3.34.2/winpr/include"
        "${CMAKE_CURRENT_BINARY_DIR}/freerdp/include"
        "${CMAKE_CURRENT_BINARY_DIR}/freerdp/winpr/include"
        "${OPENSSL_ROOT_DIR}/include")
target_link_libraries(terma-rdp PRIVATE freerdp-client freerdp winpr OpenSSL::SSL OpenSSL::Crypto android log jnigraphics)
set_property(TARGET terma-rdp APPEND PROPERTY LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/exports.map")
target_compile_options(terma-rdp PRIVATE -Wall -Wextra -Werror -fvisibility=hidden)
target_link_options(terma-rdp PRIVATE "-Wl,--exclude-libs,libssl.a:libcrypto.a" "-Wl,-Bsymbolic"
        # WinPR's Android Unicode conversion needs its VM initialization hook.
        # Retain it from the static archive, while the export map hides all other internals.
        "-Wl,--undefined=JNI_OnLoad" "-Wl,--undefined=JNI_OnUnload"
        "-Wl,--version-script=${CMAKE_CURRENT_SOURCE_DIR}/exports.map" "-Wl,-z,max-page-size=16384")
