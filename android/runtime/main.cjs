"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {selectRuntimePort} = require("./runtime-listen-port.cjs");
const root = __dirname;
const requestedPrivateRoot = process.argv[2];
if (!requestedPrivateRoot || !path.isAbsolute(requestedPrivateRoot)) throw new Error("Missing Android private directory");
// Android exposes /data/user/0 to Context while Node resolves it to /data/data.
// Use the same canonical root for all private paths, including SSH identities.
const privateRoot = fs.realpathSync(requestedPrivateRoot);
const credentials = JSON.parse(fs.readFileSync(path.join(privateRoot, "runtime-auth.json"), "utf8"));
fs.unlinkSync(path.join(privateRoot, "runtime-auth.json"));
if (!/^[a-f0-9]{64}$/.test(credentials.token)) throw new Error("Invalid Android runtime credential");
if (typeof credentials.configurationSecret !== "string" || credentials.configurationSecret.length < 32) {
  throw new Error("Missing protected configuration key");
}
process.env.HOME = privateRoot;
process.env.TERMA_DISTRIBUTION = "android";
process.env.TERMA_DATA_DIR = path.join(privateRoot, "data");
process.env.TERMA_SSH_DIR = path.join(privateRoot, ".ssh");
process.env.TERMA_AUTH_TOKEN = credentials.token;
process.env.TMPDIR = path.join(privateRoot, "tmp");
process.env.TERMA_ANDROID_TERMINAL_HOME = path.join(privateRoot, "terminal-home");
for (const directory of [process.env.TERMA_DATA_DIR, process.env.TERMA_SSH_DIR, process.env.TMPDIR]) {
  fs.mkdirSync(directory, {recursive:true, mode:0o700});
}
fs.mkdirSync(path.join(process.env.TERMA_ANDROID_TERMINAL_HOME, ".tmp"), {recursive:true, mode:0o700});
// Android's system mksh prompt includes the full private application path.
// Keep only the current directory name so narrow terminal panes remain usable.
fs.writeFileSync(path.join(process.env.TERMA_ANDROID_TERMINAL_HOME, ".terma-init"),
  "PS1='${PWD##*/} $ '\n", {mode:0o600});
process.chdir(root);
const securityFile = path.join(process.env.TERMA_DATA_DIR, "security.json");
if (!fs.existsSync(securityFile)) {
  fs.writeFileSync(securityFile, JSON.stringify({auth_mode:"always", allowed_hosts:["127.0.0.1"]}), {mode:0o600});
}
async function main() {
  const {DatabaseSync} = require("node:sqlite");
  const probe = new DatabaseSync(":memory:");
  if (probe.prepare("SELECT 1 AS ready").get().ready !== 1) throw new Error("SQLite startup check failed");
  probe.close();
  const runtime = require("./dist/server");
  const port = await selectRuntimePort(privateRoot, credentials.previousPort);
  const started = runtime.startServer({listen_hosts:["127.0.0.1"], listen_port:port}, {exitOnShutdown:false});
  // startServer synchronously locks the existing vault. Unlock before its
  // asynchronous startup tasks restore sessions or forwarders.
  try {
    const vault = require("./dist/crypto-store");
    const security = require("./dist/security");
    if (security.readSecuritySettings().encryption_enabled) vault.unlockEncryption(credentials.configurationSecret);
    else vault.enableEncryption(credentials.configurationSecret);
    require("./dist/db").encryptStoredConnectionSecrets();
    vault.completeEncryptionEnable();
    const ready = await started.ready;
    fs.writeFileSync(path.join(privateRoot, "terma-node-port"), String(ready.port), {mode:0o600});
    console.log("TERMA_ANDROID_READY");
  } catch (error) {
    await started.shutdown();
    throw error;
  } finally {
    delete credentials.configurationSecret;
  }
}
main().catch(error => {
  console.error(error);
  fs.writeFileSync(path.join(privateRoot, "runtime-error"), "Terma local runtime failed to start", {mode:0o600});
  process.exitCode = 1;
});
