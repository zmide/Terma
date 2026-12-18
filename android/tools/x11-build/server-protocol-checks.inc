// Test-only protocol assertions; included after the shared transport helpers.
static int drawPattern(int fd, const unsigned char* setup, size_t root, int phase) {
    CARD32 drawable, gc;
    memcpy(&drawable, setup + root, sizeof(drawable));
    memcpy(&gc, setup + 4, sizeof(gc));
    gc |= 1; // The server assigned this client its own resource-ID range.
    struct { xCreateGCReq request; CARD32 color; } create{};
    create.request.reqType = X_CreateGC;
    create.request.length = sizeof(create) / 4;
    create.request.gc = gc;
    create.request.drawable = drawable;
    create.request.mask = GCForeground;
    if (!transfer(fd, &create, sizeof(create), true)) return -70;
    const CARD32 colors[] = {0xe53935, 0x43a047, 0x1e88e5, 0xfdd835};
    for (int index = 0; index < 4; ++index) {
        struct { xChangeGCReq request; CARD32 color; } change{};
        change.request.reqType = X_ChangeGC;
        change.request.length = sizeof(change) / 4;
        change.request.gc = gc;
        change.request.mask = GCForeground;
        change.color = colors[(index + phase) % 4];
        struct { xPolyFillRectangleReq request; xRectangle rectangle; } fill{};
        fill.request.reqType = X_PolyFillRectangle;
        fill.request.length = sizeof(fill) / 4;
        fill.request.drawable = drawable;
        fill.request.gc = gc;
        fill.rectangle.x = (index % 2) * 640;
        fill.rectangle.y = (index / 2) * 512;
        fill.rectangle.width = 640;
        fill.rectangle.height = 512;
        if (!transfer(fd, &change, sizeof(change), true) ||
            !transfer(fd, &fill, sizeof(fill), true)) return -71;
    }
    // Verify actual server pixels, independently of the Android renderer.
    for (int index = 0; index < 4; ++index) {
        xGetImageReq image{};
        image.reqType = X_GetImage;
        image.format = ZPixmap;
        image.length = sizeof(image) / 4;
        image.drawable = drawable;
        image.x = (index % 2) * 640 + 32;
        image.y = (index / 2) * 512 + 32;
        image.width = image.height = 1;
        image.planeMask = 0xffffffff;
        xGetImageReply reply{};
        CARD32 pixel = 0;
        if (!transfer(fd, &image, sizeof(image), true) ||
            !transfer(fd, &reply, sizeof(reply), false) || reply.type != 1 ||
            reply.length != 1 || reply.depth != 24 ||
            !transfer(fd, &pixel, sizeof(pixel), false) ||
            (pixel & 0xffffff) != colors[(index + phase) % 4]) return -72;
    }
    return 1;
}

int sendPrivateX11FixtureInput();

static int inputRoundTrip(int fd, const unsigned char* setup, size_t root) {
    CARD32 drawable;
    memcpy(&drawable, setup + root, sizeof(drawable));
    struct { xChangeWindowAttributesReq request; CARD32 events; } select{};
    select.request.reqType = X_ChangeWindowAttributes;
    select.request.length = sizeof(select) / 4;
    select.request.window = drawable;
    select.request.valueMask = CWEventMask;
    select.events = KeyPressMask | KeyReleaseMask | ButtonPressMask | ButtonReleaseMask | PointerMotionMask;
    xSetInputFocusReq focus{};
    focus.reqType = X_SetInputFocus; focus.length = sizeof(focus) / 4;
    focus.revertTo = RevertToNone; focus.focus = drawable; focus.time = CurrentTime;
    xReq sync{X_GetInputFocus, 0, 1};
    xGetInputFocusReply focused{};
    if (!transfer(fd, &select, sizeof(select), true) || !transfer(fd, &focus, sizeof(focus), true) ||
        !transfer(fd, &sync, sizeof(sync), true) || !transfer(fd, &focused, sizeof(focused), false) ||
        focused.type != 1 || focused.focus != drawable) return -82;
    const int sent = sendPrivateX11FixtureInput();
    if (sent != 0) return sent;
    int observed = 0;
    for (int count = 0; count < 16 && observed != 31; ++count) {
        xEvent event{};
        if (!transfer(fd, &event, sizeof(event), false)) return -83;
        const unsigned type = event.u.u.type, detail = event.u.u.detail;
        // The real core keyboard can notify clients when the active device changes.
        // These bounded control messages do not count as the required input events.
        if (type == MappingNotify && (event.u.mappingNotify.request == MappingKeyboard ||
            event.u.mappingNotify.request == MappingModifier)) continue;
        if (type < KeyPress || type > MotionNotify ||
            event.u.keyButtonPointer.root != drawable ||
            event.u.keyButtonPointer.rootX != 192 || event.u.keyButtonPointer.rootY != 160) return -84;
        if (type == MotionNotify) observed |= 16;
        else if (type == ButtonPress && detail == 1) observed |= 4;
        else if (type == ButtonRelease && detail == 1) observed |= 8;
        else if (type == KeyPress && detail == 38) observed |= 1;
        else if (type == KeyRelease && detail == 38) observed |= 2;
        else return -85;
    }
    if (observed != 31) return -86;
    xReq keys{X_QueryKeymap, 0, 1};
    xQueryKeymapReply state{};
    if (!transfer(fd, &keys, sizeof(keys), true) || !transfer(fd, &state, sizeof(state), false) ||
        state.type != 1 || state.length != 2 || (state.map[38 / 8] & (1 << (38 % 8)))) return -87;
    xResourceReq pointer{X_QueryPointer, 0, 2, drawable};
    xQueryPointerReply position{};
    if (!transfer(fd, &pointer, sizeof(pointer), true) ||
        !transfer(fd, &position, sizeof(position), false) || position.type != 1 ||
        position.root != drawable || position.rootX != 192 || position.rootY != 160 ||
        position.mask & (Button1Mask | Button2Mask | Button3Mask)) return -88;
    return 1;
}

static int securityRoundTrip(int trusted, const unsigned char* setup, size_t root);

static int clientRoundTrip(int fd, int variant, const Xauth* auth) {
    unsigned char setup[65536];
    size_t root = 0;
    const int result = setupClient(fd, variant, auth, setup, root);
    if (result != 1) return result;
    // X_GetGeometry on the actual root proves a normal authenticated client was created.
    unsigned char geometry[8] = {14, 0, 2, 0};
    memcpy(geometry + 4, setup + root, 4);
    unsigned char reply[32];
    if (!transfer(fd, geometry, sizeof(geometry), true) ||
        !transfer(fd, reply, sizeof(reply), false) || reply[0] != 1 ||
        little16(reply + 2) != 1 || little16(reply + 16) != 1280 ||
        little16(reply + 18) != 1024) return -46;
    if (variant == 6) return securityRoundTrip(fd, setup, root);
    if (variant == 5) return inputRoundTrip(fd, setup, root);
    return variant >= 3 ? drawPattern(fd, setup, root, variant - 3) : 1;
}

int checkPrivateX11Authorization(int variant) {
    if (variant < 0 || variant > 6) return -47;
    int input = open(authority, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (input < 0) return -48;
    FILE* stream = fdopen(input, "rb");
    if (!stream) { close(input); return -49; }
    Xauth* record = XauReadAuth(stream);
    const bool complete = fgetc(stream) == EOF && !ferror(stream);
    fclose(stream);
    if (!record) return -50;
    if (!complete || record->family != FamilyWild || record->name_length != 18 ||
        memcmp(record->name, "MIT-MAGIC-COOKIE-1", 18) || record->data_length != 16) {
        XauDisposeAuth(record); return -51;
    }
    const int fd = connectPrivateClient();
    const int result = fd >= 0 ? clientRoundTrip(fd, variant, record) : -53;
    close(fd);
    memset(record->data, 0, record->data_length);
    XauDisposeAuth(record);
    return result;
}

static bool createPixmap(int fd, CARD32 pixmap, CARD32 root) {
    xCreatePixmapReq request{};
    request.reqType = X_CreatePixmap; request.depth = 24;
    request.length = sizeof(request) / 4;
    request.pid = pixmap; request.drawable = root;
    request.width = request.height = 1;
    return transfer(fd, &request, sizeof(request), true);
}

static int checkRestrictedClient(int fd, CARD32 trustedPixmap, const Xauth* authorization) {
    unsigned char setup[65536];
    size_t root = 0;
    if (setupClient(fd, 2, authorization, setup, root) != 1) return -97;
    CARD32 ownPixmap, drawable;
    memcpy(&ownPixmap, setup + 4, sizeof(ownPixmap)); ownPixmap |= 17;
    memcpy(&drawable, setup + root, sizeof(drawable));
    if (!createPixmap(fd, ownPixmap, drawable)) return -98;
    xResourceReq geometry{X_GetGeometry, 0, 2, ownPixmap};
    xGetGeometryReply own{};
    if (!transfer(fd, &geometry, sizeof(geometry), true) ||
        !transfer(fd, &own, sizeof(own), false) || own.type != 1 || own.width != 1) return -99;
    xGetImageReq read{};
    read.reqType = X_GetImage; read.format = ZPixmap;
    read.length = sizeof(read) / 4; read.drawable = trustedPixmap;
    read.width = read.height = 1; read.planeMask = 0xffffffff;
    xError denied{};
    if (!transfer(fd, &read, sizeof(read), true) || !transfer(fd, &denied, sizeof(denied), false) ||
        denied.type != 0 || denied.errorCode != BadAccess || denied.majorCode != X_GetImage) return -100;
    xSetAccessControlReq control{X_SetAccessControl, DisableAccess, 1};
    if (!transfer(fd, &control, sizeof(control), true) || !transfer(fd, &denied, sizeof(denied), false) ||
        denied.type != 0 || denied.errorCode != BadAccess || denied.majorCode != X_SetAccessControl) return -101;
    // Restricted clients cannot discover/invoke XTEST or mint new trusted authorizations.
    for (const char* name : {"XTEST", "SECURITY"}) {
        xQueryExtensionReply extension{};
        if (queryExtension(fd, name, extension) != 0 || extension.present) return -102;
    }
    return 1;
}

static int securityRoundTrip(int trusted, const unsigned char* setup, size_t root) {
    xQueryExtensionReply extension{};
    if (queryExtension(trusted, SECURITY_EXTENSION_NAME, extension) != 0 || !extension.present) return -92;
    xSecurityQueryVersionReq version{extension.major_opcode, X_SecurityQueryVersion, 2, 1, 0};
    xSecurityQueryVersionReply supported{};
    if (!transfer(trusted, &version, sizeof(version), true) ||
        !transfer(trusted, &supported, sizeof(supported), false) ||
        supported.type != 1 || supported.majorVersion != 1 || supported.minorVersion != 0) return -93;
    CARD32 trustedPixmap, drawable;
    memcpy(&trustedPixmap, setup + 4, sizeof(trustedPixmap)); trustedPixmap |= 17;
    memcpy(&drawable, setup + root, sizeof(drawable));
    if (!createPixmap(trusted, trustedPixmap, drawable)) return -94;
    struct { xSecurityGenerateAuthorizationReq request; char name[20]; CARD32 timeout, trust; } generate{};
    generate.request.reqType = extension.major_opcode;
    generate.request.securityReqType = X_SecurityGenerateAuthorization;
    generate.request.length = sizeof(generate) / 4;
    generate.request.nbytesAuthProto = 18;
    generate.request.valueMask = XSecurityTimeout | XSecurityTrustLevel;
    memcpy(generate.name, "MIT-MAGIC-COOKIE-1", 18);
    generate.timeout = 60; generate.trust = XSecurityClientUntrusted;
    xSecurityGenerateAuthorizationReply generated{};
    unsigned char cookie[16]{};
    if (!transfer(trusted, &generate, sizeof(generate), true) ||
        !transfer(trusted, &generated, sizeof(generated), false) || generated.type != 1 ||
        generated.dataLength != sizeof(cookie) || generated.length != 4 ||
        !transfer(trusted, cookie, sizeof(cookie), false)) return -95;
    Xauth authorization{};
    authorization.data_length = sizeof(cookie); authorization.data = reinterpret_cast<char*>(cookie);
    int restricted = connectPrivateClient();
    int result = restricted >= 0 ? checkRestrictedClient(restricted, trustedPixmap, &authorization) : -96;
    xSecurityRevokeAuthorizationReq revoke{extension.major_opcode, X_SecurityRevokeAuthorization, 2, generated.authId};
    xReq sync{X_GetInputFocus, 0, 1};
    xGetInputFocusReply synced{};
    if (!transfer(trusted, &revoke, sizeof(revoke), true) || !transfer(trusted, &sync, sizeof(sync), true) ||
        !transfer(trusted, &synced, sizeof(synced), false) || synced.type != 1) result = -103;
    if (restricted >= 0) {
        unsigned char byte = 0;
        if (recv(restricted, &byte, 1, 0) != 0) result = -104;
        close(restricted);
    }
    // Revoked cookies cannot authenticate a new client, either.
    const int replay = connectPrivateClient();
    unsigned char ignored[65536]; size_t ignoredRoot = 0;
    if (replay < 0 || setupClient(replay, 2, &authorization, ignored, ignoredRoot) != 0) result = -105;
    if (replay >= 0) close(replay);
    memset(cookie, 0, sizeof(cookie));
    return result;
}
