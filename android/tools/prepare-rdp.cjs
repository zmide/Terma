"use strict";

// Native build prerequisite. Downloads/builds stay outside the source tree.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {spawnSync} = require("node:child_process");
const {pipeline} = require("node:stream/promises");
const {Readable} = require("node:stream");
const {run, hash} = require("./native-build-tools.cjs");
const sources = require("./rdp-sources.cjs");
const cache = path.resolve(process.env.TERMA_RDP_CACHE || "F:/tmp/cache/terma-rdp");
const build = path.resolve(process.env.TERMA_RDP_BUILD || "F:/tmp/build/terma-rdp");
const tools = path.resolve(process.env.TERMA_ANDROID_TOOLS_DIR || "F:/TermaAndroid");
const ndk = path.join(tools, "toolchains/android-ndk-r27d");
const bash = process.env.TERMA_GIT_BASH || "C:/Program Files/Git/bin/bash.exe";
const archiveTar = path.join(process.env.SystemRoot || "C:/Windows", "System32/tar.exe");
const tar = fs.existsSync(archiveTar) ? archiveTar : "tar";

function quote(value) { return "'" + value.replaceAll("'", "'\\''") + "'"; }
function posix(value) {
  const normalized = path.resolve(value).replaceAll("\\", "/");
  if (!/^[A-Za-z]:\//.test(normalized)) throw Error("Expected an absolute Windows path");
  return "/" + normalized[0].toLowerCase() + normalized.slice(2);
}
async function source(item) {
  const archive = path.join(cache, item.archive);
  if (!fs.existsSync(archive)) {
    const response = await fetch(item.url, {signal:AbortSignal.timeout(120_000)});
    if (!response.ok || new URL(response.url).protocol !== "https:") throw Error("Source download failed");
    const pending = archive + ".part-" + crypto.randomUUID();
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(pending, {flags:"wx"}));
    if (hash(pending) !== item.sha256) throw Error("Downloaded source digest mismatch: " + pending);
    fs.renameSync(pending, archive);
  }
  if (hash(archive) !== item.sha256) throw Error("Cached source digest mismatch: " + item.archive);
  const directory = path.join(cache, item.directory);
  if (!fs.existsSync(directory)) {
    const list = spawnSync(tar, ["-tf", archive], {encoding:"utf8", maxBuffer:8 * 1024 * 1024});
    if (list.status !== 0) throw Error("Cannot inspect source archive");
    for (const name of list.stdout.trim().split(/\r?\n/)) {
      if (!name.startsWith(item.directory + "/") || name.includes("\\") || name.split("/").includes(".."))
        throw Error("Source archive escapes its pinned directory");
    }
    run(tar, ["-xf", archive, "-C", cache]);
  }
  if (!fs.statSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink())
    throw Error("Invalid source directory");
  return directory;
}
function openssl(abi) {
  const output = path.join(build, "prefix", abi);
  const directory = path.join(build, "openssl-" + abi);
  const stamp = path.join(output, "terma-openssl-build.json");
  const expected = JSON.stringify({sha256:sources.openssl.sha256, ndk:"27.3.13750724", api:26, abi, static:true});
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === expected
      && ["lib/libcrypto.a", "lib/libssl.a", "include/openssl/ssl.h"].every(file =>
        fs.existsSync(path.join(output, file)) && fs.statSync(path.join(output, file)).size > 0)) return;
  fs.mkdirSync(directory, {recursive:true});
  const make = posix(path.join(ndk, "prebuilt/windows-x86_64/bin/make.exe"));
  const shell = path.resolve(bash, "../sh.exe").replaceAll("\\", "/");
  const prefix = output.replaceAll("\\", "/");
  const environment = [
    "export MSYS2_ENV_CONV_EXCL='PERL5LIB;ANDROID_NDK_ROOT'",
    `export ANDROID_NDK_ROOT=${quote(posix(ndk))}`,
    'export PATH="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/windows-x86_64/bin:$PATH"',
    `export PERL5LIB=${quote(sources.perl.map(item => posix(path.join(cache, item.directory, "lib"))).join(":"))}`
  ].join("\n");
  const commands = [
    environment, `cd ${quote(posix(directory))}`,
    `perl ${quote(path.join(cache, sources.openssl.directory, "Configure").replaceAll("\\", "/"))} ` +
      `android-${abi === "arm64-v8a" ? "arm64" : "x86_64"} no-shared no-tests no-apps no-docs no-module ` +
      `-fPIC -U__ANDROID_API__ -D__ANDROID_API__=26 --prefix=${quote(prefix)} --libdir=lib`,
    // Always regenerate mandatory headers: a failed earlier recipe can leave an empty target.
    `${quote(make)} -o configdata.pm -o Makefile -B -j8 SHELL=${quote(shell)} build_generated`,
    `${quote(make)} -j8 SHELL=${quote(shell)} build_libs`,
    `${quote(make)} SHELL=${quote(shell)} install_sw`
  ].join("\n");
  run(bash, ["-e", "-c", commands]);
  fs.writeFileSync(stamp, expected);
}
async function main() {
  if (process.platform !== "win32") throw Error("This build entry currently supports the verified Windows/Git Bash/NDK toolchain");
  for (const directory of [cache, build]) fs.mkdirSync(directory, {recursive:true});
  for (const command of [bash, path.join(ndk, "prebuilt/windows-x86_64/bin/make.exe")])
    if (!fs.existsSync(command)) throw Error("Missing build tool: " + command);
  for (const item of [sources.freerdp, sources.openssl, ...sources.perl]) await source(item);
  for (const abi of ["arm64-v8a"]) openssl(abi);
  console.log("Prepared pinned FreeRDP sources and static Android OpenSSL (API 26, arm64-v8a)");
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {quote, posix, sources};
