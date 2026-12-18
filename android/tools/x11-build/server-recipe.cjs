"use strict";

const fs = require("node:fs");
const path = require("node:path");

function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2) throw Error("Pinned X11 startup recipe changed");
  return text.replace(before, after);
}

// Test engine only. Keep the real server/renderer but remove the app_process launcher environment.
function prepareServer(cpp, original) {
  let entry = original("lorie/cmdentrypoint.cpp");
  const tracer = entry.indexOf("    auto detectTracer = ");
  const affinity = entry.indexOf("    {\n        cpu_set_t mask;", tracer);
  if (tracer < 0 || affinity < 0) throw Error("Pinned X11 startup prologue changed");
  entry = entry.slice(0, tracer) + entry.slice(affinity);
  entry = replaceOnce(entry, "        cpu_set_t mask;\n", "        cpu_set_t mask;\n        CPU_ZERO(&mask);\n");
  const environment = entry.indexOf('    if (getenv("TERMUX_X11_DEBUG") && !fork())');
  const keyboard = entry.indexOf('    XkbBaseDirectory = getenv("XKB_CONFIG_ROOT");', environment);
  if (environment < 0 || keyboard < 0) throw Error("Pinned X11 startup environment changed");
  entry = entry.slice(0, environment) + `    // The fixture supplies checked, app-private directories; no host/Termux fallback.
    const char* tmp = getenv("TMPDIR");
    if (!tmp || !getenv("XKB_CONFIG_ROOT") || chdir(tmp) != 0)
        return false;
    if (asprintf(&xtrans_unix_path_x11, "%s/.X11-unix/X", tmp) < 0 ||
        asprintf(&xtrans_unix_dir_x11, "%s/.X11-unix/", tmp) < 0)
        return false;
    defaultFontPath = (char*) "built-ins";

` + entry.slice(keyboard);
  entry = replaceOnce(entry, "    pthread_create(&t, nullptr, +[](void* cookie) -> void* {",
    "    if (pthread_create(&t, nullptr, +[](void* cookie) -> void* {");
  entry = replaceOnce(entry, "    }, vm);\n    return true;", "    }, vm) != 0) return false;\n    return true;");
  entry = replaceOnce(entry, "    renderer.setWindow(window, nullptr);",
    `    renderer.setWindow(window, nullptr);
    if (window) {
        // The private owner supplies the actual immutable desktop and Android surface.
        auto& view = renderer.shared->view;
        memset(&view, 0, sizeof(view));
        view.width = ANativeWindow_getWidth(window);
        view.height = ANativeWindow_getHeight(window);
        view.expectedWidth = pScreenPtr->width;
        view.expectedHeight = pScreenPtr->height;
        view.zoomPercent = 100;
        view.filtering = GL_NEAREST;
        view.pinchAnchorSourceX = -1.f;
        view.followCursorPan = true;
        renderer.applyView();
    }`);
  entry = replaceOnce(entry, "    socketpair(AF_UNIX, SOCK_STREAM, 0, client);",
    "    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, client) != 0) return -1;");
  // Typed scalars/keysyms can contain passwords. Never log their values.
  entry = replaceOnce(entry,
    '                        __android_log_print(ANDROID_LOG_DEBUG, "LorieNative", "Trying to input keysym %d\\n", ks);\n', "");
  let input = original("lorie/xserver/InputXKB.c"), diagnostics = 0;
  input = input.replace(/LogMessageVerb\([\s\S]*?\);/g, statement => {
    diagnostics++;
    return statement.includes("X_ERROR")
      ? 'LogMessageVerb(X_ERROR, -1, "X11 keyboard input mapping failed\\n");' : "(void)0;";
  });
  if (diagnostics !== 11) throw Error("Pinned X11 keyboard diagnostics changed");
  fs.writeFileSync(path.join(cpp, "lorie/xserver/InputXKB.c"), input);
  fs.writeFileSync(path.join(cpp, "lorie/cmdentrypoint.cpp"), entry);

  // SECURITY must be compiled with XACE; a random trusted cookie is not restricted authorization.
  const config = replaceOnce(original("patches/dix-config.h.in"), "#undef XCSECURITY", "#define XCSECURITY 1");
  const recipe = replaceOnce(original("recipes/xserver.cmake"),
    "        xvdisp.c xvmc.c vidmode.c)", "        xvdisp.c xvmc.c vidmode.c security.c)");
  fs.writeFileSync(path.join(cpp, "patches/dix-config.h.in"), config);
  fs.writeFileSync(path.join(cpp, "recipes/xserver.cmake"), recipe);

  let output = original("lorie/xserver/InitOutput.c");
  output = replaceOnce(output, '#include "inputstr.h"', '#include "inputstr.h"\n#include <xkbsrv.h>\nextern int termaX11Width(void);\nextern int termaX11Height(void);');
  output = replaceOnce(output, "    pScreenPtr = pScreen;",
    "    pScreenPtr = pScreen;\n    pvfb->root.width = termaX11Width();\n    pvfb->root.height = termaX11Height();");
  output = replaceOnce(output,
    "static Bool lorieRRScreenSetSize(ScreenPtr pScreen, CARD16 width, CARD16 height, unused CARD32 mmWidth, unused CARD32 mmHeight) {",
    "static Bool lorieRRScreenSetSize(ScreenPtr pScreen, CARD16 width, CARD16 height, unused CARD32 mmWidth, unused CARD32 mmHeight) {\n" +
    "    if (width != termaX11Width() || height != termaX11Height()) return FALSE;");
  output = replaceOnce(output,
    "    lorieListenForKnocks(documentTag ? DOCUMENT_PORT_BASE + atoi(display) : PORT, documentTag);",
    "    // No discovery listener or broadcasts in the private fixture.");
  output = replaceOnce(output, "void ddxReady(void) {",
    "extern void termaX11Ready(int width, int height, int minimum, int maximum);\n\nvoid ddxReady(void) {");
  output = replaceOnce(output, "    if (NoListenAll)\n        return;",
    `    if (NoListenAll) {
        termaX11Ready(pScreenPtr->width, pScreenPtr->height,
            lorieKeyboard->key->xkbInfo->desc->min_key_code,
            lorieKeyboard->key->xkbInfo->desc->max_key_code);
        return;
    }`);
  fs.writeFileSync(path.join(cpp, "lorie/xserver/InitOutput.c"), output);
}

module.exports = {prepareServer};
