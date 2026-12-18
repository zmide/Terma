# Third-Party Notices

Terma includes or integrates the following third-party components in addition to the dependencies listed in `package.json`.

The fnOS FPK distributes the Web backend, browser assets and production npm dependencies. It uses the separately installed fnOS Node.js runtime and does not bundle Electron, VcXsrv or TigerVNC Viewer. The About page lists components applicable to that distribution; this document retains the full project notices.

## Android APK components

The Android APK embeds the same Terma backend and browser assets, plus these Android components. It does not bundle Electron, node-pty, VcXsrv or TigerVNC Viewer.

- Node.js Mobile **24.22.1-0**, https://github.com/fogtape/nodejs-mobile/tree/v24.22.1-0 — MIT and the bundled dependency licenses. Used for the in-process Node runtime and `node:sqlite`. The complete upstream license and dependency notices are included in `assets/licenses/Node-LICENSE.txt`.
- Miuix **0.5.1**, https://github.com/miuix-kotlin-multiplatform/miuix/tree/v0.5.1 — Apache-2.0. Used for the native Compose application surface and controls. This is the community Compose Multiplatform library. The full license is included in `assets/licenses/Miuix-LICENSE.txt`.
- AndroidX Activity **1.10.1**, Compose **1.8.2**, Lifecycle **2.9.2**, and transitive AndroidX components — Apache-2.0; https://android.googlesource.com/platform/frameworks/support. Kotlin **2.2.10**, kotlinx.coroutines **1.8.1**, and kotlinx.serialization **1.7.3** — Apache-2.0; https://github.com/JetBrains/kotlin, https://github.com/Kotlin/kotlinx.coroutines and https://github.com/Kotlin/kotlinx.serialization. The full Apache-2.0 text is included in `assets/licenses/Miuix-LICENSE.txt`.
- Android NDK **r27d** C++ shared runtime — Apache-2.0 with LLVM exceptions and applicable third-party notices; https://android.googlesource.com/platform/ndk. The toolchain notice is included in `assets/licenses/NDK-NOTICE.txt`; the NDK compiler itself is not distributed.
- FreeRDP / WinPR **3.34.2**, https://github.com/FreeRDP/FreeRDP/tree/3.34.2 — Apache-2.0 and bundled permissive notices. Used by the isolated native RDP core; Android display/input integration is still in development. The complete license and bundled notices are included in `assets/licenses/FreeRDP-LICENSE.txt` and `assets/licenses/FreeRDP-NOTICES.txt`. Upstream Android Java wrappers are not distributed.
- OpenSSL **4.0.1**, https://github.com/openssl/openssl/tree/openssl-4.0.1 — Apache-2.0. Statically linked into the native RDP core with hidden symbols, independently of Node's crypto runtime. The complete license is included in `assets/licenses/OpenSSL-LICENSE.txt`.

- Private X11 engine based on Termux:X11 commit **1a7f6db789323674bcc80e989601d304bb490001** — GPL-3.0; https://github.com/termux/termux-x11. Includes pinned X.Org server, XKB compiler and permissive dependencies listed with exact revisions in `assets/x11-licenses/source-manifest.json`; xkeyboard-config **2.44** retains its bundled license text. No upstream Android launcher or public listener is included. Full upstream notices are in `assets/x11-licenses/`, and the complete pinned upstream source, actual build patches and Terma engine build recipe are in `assets/x11-licenses/corresponding-source.zip`. Only an explicitly owned native session may authorize SSH forwarding; packaging alone does not enable X11.

The Android application settings provide an export of the complete bundled license texts and a separate export of the bundled X11 source archive.

## Vue

- Project: https://github.com/vuejs/core
- Version: 3.5.44
- License: MIT License
- Use: interface framework for migrated pages
- Copyright: Copyright (c) 2018-present, Yuxi (Evan) You

## Tile UI

- Project: https://github.com/zmide/tile-ui
- Revision: f047bf2f17820d4c6a5525ff37de7f18a2148d1e
- License: MIT License
- Use: interface components for migrated pages
- Copyright: Copyright (c) 2026 Bin <bin@pbk6.cn>

## Kumo

- Project: https://github.com/cloudflare/kumo
- Revision: 7e0ff40546f08405d05bc9754f0ff0fd009ece0a, supplied through the Tile UI Kumo theme registry
- License: MIT License
- Use: interface theme for migrated pages
- Copyright: Cloudflare, Inc. and Tile UI contributors; the original notices are retained in full.

The original MIT license texts for Vue, i18next, Tile UI and the Kumo theme are bundled in `frontend/dist/THIRD_PARTY_NOTICES.txt`.

## xterm.js

- Project: https://github.com/xtermjs/xterm.js
- Version: 6.0.0
- License: MIT License
- Use: terminal display and interaction
- Copyright: The xterm.js authors, SourceLair Private Company, and Christopher Jeffrey

## Ace Editor

- Project: https://github.com/ajaxorg/ace-builds
- Version: 1.45.2
- License: BSD 3-Clause License
- Use: SFTP text editing
- Copyright: Copyright (c) 2010, Ajax.org B.V.

## ssh2

- Project: https://github.com/mscdex/ssh2
- Version: 1.17.0
- License: MIT License
- Use: SSH and SFTP transport
- Copyright: Copyright Brian White. All rights reserved.

## sshpk

- Project: https://github.com/TritonDataCenter/node-sshpk
- Version: 1.18.0
- License: MIT
- Use: Android OpenSSH private-key passphrase changes, without an external executable

Copyright Joyent, Inc. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
IN THE SOFTWARE.

Its dependency license texts are retained in `frontend/dist/THIRD_PARTY_NOTICES.txt`
and the distributed npm packages:

| Component | Version | License |
| --- | --- | --- |
| assert-plus | 1.0.0 | MIT, Copyright (c) 2012 Mark Cavage |
| dashdash | 1.14.1 | MIT, Copyright (c) 2013 Trent Mick |
| getpass | 0.1.7 | MIT, Copyright Joyent, Inc. |
| ecc-jsbn | 0.1.2 | MIT, Copyright (c) 2014 Jeremie Miller |
| jsbn | 0.1.1 | BSD-style, Copyright (c) 2003–2005 Tom Wu |
| asn1 | 0.2.6 | MIT, Copyright (c) 2011 Mark Cavage |
| safer-buffer | 2.1.2 | MIT, Copyright (c) 2018 Nikita Skovoroda |
| bcrypt-pbkdf | 1.0.2 | BSD-3-Clause and ISC; upstream Blowfish and bcrypt notices retained |
| tweetnacl | 0.14.5 | Unlicense |

## basic-ftp

- Project: https://github.com/patrickjuchli/basic-ftp
- Version: 6.2.6
- License: MIT License
- Use: FTP and FTPS transport
- Copyright: Copyright (c) 2019 Patrick Juchli
- Full license text: bundled in `frontend/dist/THIRD_PARTY_NOTICES.txt` and `node_modules/basic-ftp/LICENSE.txt`

## node-x11 (npm package: x11)

- Project: https://github.com/sidorares/node-x11
- Version: 4.4.0
- License: MIT License
- Use: X11 selection protocol client for PNG clipboard bridging
- Copyright: Copyright (c) 2011-2012 Andrey Sidorov

## i18next

- Project: https://github.com/i18next/i18next
- Version: 26.5.5
- License: MIT License
- Use: interface internationalization and language resource management
- Copyright: Copyright (c) 2011-present i18next

## Lucide

- Project: https://github.com/lucide-icons/lucide
- Version: 1.81.0
- License: ISC License; selected icons derived from Feather are under the MIT License
- Use: interface icons
- Copyright: Copyright (c) 2026 Lucide Icons and Contributors; Feather-derived icons Copyright (c) 2013-present Cole Bemis

## Electron

- Project: https://github.com/electron/electron
- Version: 45.0.0
- License: MIT License
- Use: desktop application runtime
- Copyright: Copyright (c) Electron contributors

## node-pty

- Project: https://github.com/microsoft/node-pty
- Version: 1.1.0
- License: MIT License
- Use: desktop pseudoterminal sessions
- Copyright: Christopher Jeffrey, Daniel Imms, and Microsoft Corporation

## zmodem.js

- Project: https://github.com/FGasper/zmodemjs
- Version: 0.1.10
- License: Apache License 2.0
- Use: browser-side ZMODEM (`sz` / `rz`) file transfers

## jsdiff

- Project: https://github.com/kpdecker/jsdiff
- Version: 9.0.0
- License: BSD 3-Clause License
- Use: browser-side text comparison for SFTP edit conflicts and version history

Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## jsPDF

- Project: https://github.com/parallax/jsPDF
- Version: 4.2.1
- License: MIT License
- Use: browser-side PDF generation for SVG export

## DOMPurify

- Project: https://github.com/cure53/DOMPurify
- Version: 3.5.0
- License: Mozilla Public License 2.0 OR Apache License 2.0
- Use: sanitization of HTML content used by browser-side PDF export
- Copyright: Copyright (c) 2015 Mario Heiderich
- Full license text: bundled in `frontend/dist/THIRD_PARTY_NOTICES.txt` and `node_modules/dompurify/LICENSE`

## svg2pdf.js

- Project: https://github.com/yWorks/svg2pdf.js
- Version: 2.9.0
- License: MIT License
- Use: vector SVG-to-PDF conversion in the browser

## Noto Sans SC

- Project: https://github.com/notofonts/noto-cjk
- Version: 2.004
- License: SIL Open Font License 1.1
- Use: embedded Chinese font for local SVG-to-PDF export
- Copyright: Copyright 2022 The Noto Project Authors
- License text: `public/fonts/OFL.txt`

## noVNC

- Project: https://github.com/novnc/noVNC
- Version: 1.7.0
- License: Mozilla Public License 2.0
- Use: built-in VNC viewer

## TigerVNC Viewer

- Project: https://github.com/TigerVNC/tigervnc
- Binary release: https://sourceforge.net/projects/tigervnc/files/stable/1.16.2/
- Version: 1.16.2
- License: GNU General Public License v2.0 or later
- Use: bundled desktop VNC viewer; the platform package includes only the viewer runtime
- Copyright: Copyright (C) 1999-2026 TigerVNC Team and contributors

## VcXsrv

- Project: https://github.com/marchaesen/vcxsrv
- Binary release: https://github.com/marchaesen/vcxsrv/releases/tag/21.1.16.1
- Corresponding source: https://github.com/marchaesen/vcxsrv/tree/21.1.16.1
- Source archive: https://github.com/marchaesen/vcxsrv/archive/refs/tags/21.1.16.1.tar.gz
- License: GNU General Public License v3.0
- Upstream: X.Org Server and related open-source components
- Use: bundled Windows X Server runtime

VcXsrv contains components under their respective open-source licenses. The linked source tag is the source used for the bundled 21.1.16.1 binary release.

## usb-serial-for-android

- Project: https://github.com/mik3y/usb-serial-for-android
- Version: 3.12.0
- License: MIT License
- Use: Android USB serial descriptor probing and native serial adapter
- Copyright: Copyright (c) 2011-2013 Google Inc.; Copyright (c) 2013 Mike Wakerly
- Full license text: `android/app/src/main/assets/licenses/USB-serial-LICENSE.txt`, included in Android license export
