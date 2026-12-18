// Instrumentation-only compiler/rule entrypoints. No JNI initialization or X server.
#include <stdio.h>
#include <stdlib.h>
#include <limits.h>
#include <sys/stat.h>
#include <unistd.h>
#include <dix-config.h>
#include <X11/X.h>
#include <misc.h>
#include <xkbstr.h>
#include <xkbrules.h>
extern int xkbcomp_main(int argc, char **argv);
__attribute__((visibility("default")))
int termaX11FixtureKeymap(int argc, char **argv) {
    return xkbcomp_main(argc, argv);
}

__attribute__((visibility("default")))
int termaX11FixtureRules(const char *root, int mode, char *output, size_t capacity) {
    if (!root || mode < 4 || mode > 8 || !output || capacity < 2) return -1;
    char file[PATH_MAX];
    int length = snprintf(file, sizeof(file), "%s/rules/%s", root, mode == 8 ? "base" : "evdev");
    if (length < 0 || (size_t)length >= sizeof(file)) return -2;
    FILE *input = fopen(file, "r");
    if (!input) return -3;
    XkbRF_RulesPtr rules = XkbRF_Create();
    if (!rules) { fclose(input); return -3; }
    Bool loaded = XkbRF_LoadRules(input, rules);
    fclose(input);
    if (!loaded) { XkbRF_Free(rules, TRUE); return -3; }
    const char *layouts[] = {"us", "cn", "de", "terma_missing_layout", "us"};
    // xkbcomp can report success after dropping a missing symbols include.
    length = snprintf(file, sizeof(file), "%s/symbols/%s", root, layouts[mode - 4]);
    struct stat info;
    if (length < 0 || (size_t)length >= sizeof(file) || lstat(file, &info) != 0 ||
        !S_ISREG(info.st_mode) || info.st_uid != getuid()) {
        XkbRF_Free(rules, TRUE);
        return -5;
    }
    XkbRF_VarDefsRec variables = {.model = "pc105", .layout = layouts[mode - 4],
                                  .variant = "", .options = ""};
    XkbComponentNamesRec names = {0};
    int result = -4;
    if (XkbRF_GetComponents(rules, &variables, &names) && names.keycodes && names.types &&
        names.compat && names.symbols && names.geometry) {
        length = snprintf(output, capacity, "xkb_keymap { xkb_keycodes { include \"%s\" }; "
            "xkb_types { include \"%s\" }; xkb_compatibility { include \"%s\" }; "
            "xkb_symbols { include \"%s\" }; xkb_geometry { include \"%s\" }; };\n",
            names.keycodes, names.types, names.compat, names.symbols, names.geometry);
        if (length > 0 && (size_t)length < capacity) result = 0;
    }
    free(names.keycodes); free(names.types); free(names.compat);
    free(names.symbols); free(names.geometry);
    XkbRF_Free(rules, TRUE);
    return result;
}
