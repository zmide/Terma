"use strict";

// Build preflight only. Neither this engine nor the upstream Android app enters the main APK.
module.exports = Object.freeze({
  url:"https://github.com/termux/termux-x11.git",
  commit:"1a7f6db789323674bcc80e989601d304bb490001",
  bison:Object.freeze({
    version:"2.5.25",
    url:"https://github.com/lexxmark/winflexbison/releases/download/v2.5.25/win_flex_bison-2.5.25.zip",
    sha256:"8d324b62be33604b2c45ad1dd34ab93d722534448f55a16ca7292de32b6ac135"
  }),
  keyboard:Object.freeze({
    version:"2.44",
    url:"https://www.x.org/releases/individual/data/xkeyboard-config/xkeyboard-config-2.44.tar.xz",
    sha256:"54d2c33eeebb031d48fa590c543e54c9bcbd0f00386ebc6489b2f47a0da4342a"
  }),
  submodules:Object.freeze({
    bzip2:["6a8690fc8d26c815e798c588f796eabe9d684cf0", "https://gitlab.com/bzip2/bzip2.git"],
    libepoxy:["c84bc9459357a40e46e2fec0408d04fbdde2c973", "https://github.com/anholt/libepoxy"],
    libfontenc:["780d1f6f192a331de7b298a96e23ebc44d2a884b", "https://gitlab.freedesktop.org/xorg/lib/libfontenc.git"],
    libtirpc:["5ca4ca92f629d9d83e83544b9239abaaacf0a527", "https://github.com/alisw/libtirpc"],
    libx11:["b8d5a7046a98a244ee8ca3c9c07fd617c800dde2", "https://gitlab.freedesktop.org/xorg/lib/libx11.git"],
    libxau:["a9c65683e68b3a4349afee5d7673b393fb924d2e", "https://gitlab.freedesktop.org/xorg/lib/libxau.git"],
    libxcvt:["dd8631c61465cc0de5e476c7a98e56528d62b163", "https://gitlab.freedesktop.org/xorg/lib/libxcvt.git"],
    libxdmcp:["1192d3bc407348ff316bd3bffc791b3ac73f591b", "https://gitlab.freedesktop.org/xorg/lib/libxdmcp.git"],
    libxfont:["975cc6526e892c6fad8fa49d0fef58565fbaa003", "https://gitlab.freedesktop.org/xorg/lib/libxfont.git"],
    libxkbfile:["42e5dedd7fd3c7c73f3870a8751893c03c1afc69", "https://gitlab.freedesktop.org/xorg/lib/libxkbfile.git"],
    libxshmfence:["89f064748554e11832a3ec783945e1f4c7fe846e", "https://gitlab.freedesktop.org/xorg/lib/libxshmfence.git"],
    libxtrans:["cf05ba4a10c90da2c63805a5375e983b174e28b0", "https://gitlab.freedesktop.org/xorg/lib/libxtrans.git"],
    pixman:["9cc163c9da0fb4da430641715313d95a6ec466d9", "https://gitlab.freedesktop.org/pixman/pixman.git"],
    xkbcomp:["2c7789785981ad1fce3858c726615b49293f7de0", "https://gitlab.freedesktop.org/xorg/app/xkbcomp.git"],
    xorgproto:["6d3907b6d5dc4aa7d7ee6ee5d7d8714e7466630b", "https://gitlab.freedesktop.org/xorg/proto/xorgproto.git"],
    xserver:["7dbd8d0dd1929c2011009fd1770c8aa470df97fb", "https://gitlab.freedesktop.org/xorg/xserver.git"]
  })
});
