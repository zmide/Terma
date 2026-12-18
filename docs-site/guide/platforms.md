# 平台与兼容性

![Terma Linux 桌面管理](/screenshots/desktop-linux-management.png?v=20261127)

## 桌面端

| 平台 | 桌面端 | Web 模式 | 发布产物 |
| --- | --- | --- | --- |
| Windows 10/11 | 支持 | 支持 | 安装版、便携版 |
| macOS | 支持 | 支持 | 已签名并公证的 DMG |
| Linux | 支持 | 支持 | AppImage、DEB、RPM |
| Termux / 无图形 Linux | 不建议 | 支持 | 源码运行 |
| 飞牛 fnOS | 不提供 | 支持 | x64 / ARM64 原生 FPK，通过应用中心安装 |

Android 8 或更高版本（`arm64`）提供自包含 APK 客户端，内置 SSH 终端、SFTP 和端口转发，不依赖桌面端或 Web 模式。客户端要求启用 113 或更高版本的 Android 系统 WebView 或 Chrome 提供程序；当前仅提供 `arm64-v8a` 安装包，暂未开放 RDP、VNC、X11/XDMCP、FTP/FTPS、Telnet、串口和 Linux 桌面等其他连接入口，详见[产品简介](/guide/introduction.html#android-客户端)。

## 图形组件

- Windows 桌面包内置并管理 X Server 和 TigerVNC Viewer。
- macOS 使用 XQuartz；Linux 使用当前图形桌面和 Xephyr。
- macOS X11/XDMCP 需要 XQuartz；Linux X11 需要 `DISPLAY`、`xauth` 和 Xephyr。
- RDP 使用系统原生客户端；VNC 自动模式使用 TigerVNC 并回退系统客户端，内置 noVNC 可按连接手动选择。

## 无图形环境

服务器或 Termux 建议运行 Web-only 模式，只需要 Node.js、npm、Git 和 OpenSSH。桌面专用能力会隐藏或降级，不影响 SSH、终端、SFTP 和转发等核心功能。

飞牛包使用专用应用用户和官方 Node.js 22 运行时，入口为独立浏览器标签页，支持 SSH、SFTP、浏览器本地文件管理、端口转发和内置 noVNC。本地文件标签可选择浏览器授权的电脑文件夹或应用中心授权的 NAS 目录，详见[文件管理](/guide/sftp.html#分屏与任务)。

原生拖出到系统文件管理器、调用本机图形客户端与定时 SFTP 同步仍属于桌面专用能力，不包含在飞牛包中。[下载 x64 / ARM64 FPK](/guide/download.html)，或查看[飞牛部署指南](/guide/deployment.html#飞牛-fnos)。ARM64 产物仍需对应设备验收。
