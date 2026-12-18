import { isAndroidDistribution } from "./infrastructure/distribution-policy";

type ThirdPartyComponent = {
  name:string;
  version:string;
  license:string;
  project_url:string;
  use:string;
};

const THIRD_PARTY_COMPONENTS:ThirdPartyComponent[] = [
  {name:"Vue", version:"3.5.44", license:"MIT", project_url:"https://github.com/vuejs/core", use:"interface_framework"},
  {name:"Tile UI", version:"f047bf2", license:"MIT", project_url:"https://github.com/zmide/tile-ui", use:"interface_components"},
  {name:"Kumo", version:"7e0ff40", license:"MIT", project_url:"https://github.com/cloudflare/kumo", use:"interface_theme"},
  {name:"xterm.js", version:"6.0.0", license:"MIT", project_url:"https://github.com/xtermjs/xterm.js", use:"terminal"},
  {name:"Ace Editor", version:"1.45.2", license:"BSD-3-Clause", project_url:"https://github.com/ajaxorg/ace-builds", use:"sftp_text_edit"},
  {name:"jsdiff", version:"9.0.0", license:"BSD-3-Clause", project_url:"https://github.com/kpdecker/jsdiff", use:"sftp_diff"},
  {name:"jsPDF", version:"4.2.1", license:"MIT", project_url:"https://github.com/parallax/jsPDF", use:"browser_pdf_generation"},
  {name:"DOMPurify", version:"3.5.0", license:"MPL-2.0 OR Apache-2.0", project_url:"https://github.com/cure53/DOMPurify", use:"html_sanitization"},
  {name:"svg2pdf.js", version:"2.9.0", license:"MIT", project_url:"https://github.com/yWorks/svg2pdf.js", use:"svg_vector_pdf_export"},
  {name:"Noto Sans SC", version:"2.004", license:"OFL-1.1", project_url:"https://github.com/notofonts/noto-cjk", use:"svg_pdf_cjk_font"},
  {name:"noVNC", version:"1.7.0", license:"MPL-2.0", project_url:"https://github.com/novnc/noVNC", use:"builtin_vnc"},
  {name:"TigerVNC Viewer", version:"1.16.2", license:"GPL-2.0-or-later", project_url:"https://github.com/TigerVNC/tigervnc", use:"bundled_vnc_client"},
  {name:"ZMODEM.js", version:"0.1.10", license:"Apache-2.0", project_url:"https://github.com/FGasper/zmodemjs", use:"zmodem_transfer"},
  {name:"ssh2", version:"1.17.0", license:"MIT", project_url:"https://github.com/mscdex/ssh2", use:"ssh_sftp_transport"},
  {name:"basic-ftp", version:"6.2.6", license:"MIT", project_url:"https://github.com/patrickjuchli/basic-ftp", use:"ftp_transport"},
  {name:"node-x11", version:"4.4.0", license:"MIT", project_url:"https://github.com/sidorares/node-x11", use:"x11_protocol_client"},
  {name:"i18next", version:"26.5.5", license:"MIT", project_url:"https://github.com/i18next/i18next", use:"interface_i18n"},
  {name:"Lucide", version:"1.81.0", license:"ISC", project_url:"https://lucide.dev", use:"interface_icons"},
  {name:"Electron", version:"45.0.0", license:"MIT", project_url:"https://github.com/electron/electron", use:"desktop_runtime"},
  {name:"node-pty", version:"1.1.0", license:"MIT", project_url:"https://github.com/microsoft/node-pty", use:"desktop_pty"},
  {name:"VcXsrv", version:"21.1.16.1", license:"GPL-3.0", project_url:"https://github.com/marchaesen/vcxsrv", use:"windows_x_server"}
];

function listThirdPartyComponents():ThirdPartyComponent[] {
  const desktopOnly = new Set(["Electron", "VcXsrv", "TigerVNC Viewer"]);
  const android = isAndroidDistribution();
  const components = THIRD_PARTY_COMPONENTS.filter(item =>
    (!(process.env.TERMA_DISTRIBUTION === "fnos" || android) || !desktopOnly.has(item.name))
    && (!android || item.name !== "node-pty"));
  if (android) components.push(
    {name:"sshpk", version:"1.18.0", license:"MIT", project_url:"https://github.com/TritonDataCenter/node-sshpk", use:"ssh_sftp_transport"},
    {name:"Node.js Mobile", version:"24.22.1-0", license:"MIT and bundled notices", project_url:"https://github.com/fogtape/nodejs-mobile", use:"desktop_runtime"},
    {name:"Miuix", version:"0.5.1", license:"Apache-2.0", project_url:"https://github.com/miuix-kotlin-multiplatform/miuix", use:"interface_components"},
    {name:"FreeRDP / WinPR", version:"3.34.2", license:"Apache-2.0 and bundled notices", project_url:"https://github.com/FreeRDP/FreeRDP/tree/3.34.2", use:"desktop_runtime"},
    {name:"Termux:X11", version:"1a7f6db", license:"GPL-3.0 and bundled notices", project_url:"https://github.com/termux/termux-x11/tree/1a7f6db789323674bcc80e989601d304bb490001", use:"desktop_runtime"},
    {name:"OpenSSL (RDP)", version:"4.0.1", license:"Apache-2.0", project_url:"https://github.com/openssl/openssl/tree/openssl-4.0.1", use:"desktop_runtime"},
    {name:"AndroidX", version:"Compose 1.8.2 / Activity 1.10.1", license:"Apache-2.0", project_url:"https://android.googlesource.com/platform/frameworks/support", use:"interface_framework"}
  );
  return components.map(item => ({...item}));
}

module.exports = {listThirdPartyComponents};
