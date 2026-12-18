"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");

function parsePort(value) {
  const text = String(value ?? "").trim();
  if (!/^[1-9]\d{3,4}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1024 && port <= 65535 ? port : null;
}

function readPort(file) {
  const entry = fs.lstatSync(file);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > 6) {
    throw new Error("Invalid Android runtime port file");
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.ino !== entry.ino || opened.dev !== entry.dev || opened.nlink !== 1 || opened.size > 6) {
      throw new Error("Android runtime port file changed");
    }
    const bytes = Buffer.alloc(7);
    const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
    const port = count <= 6 ? parsePort(bytes.subarray(0, count).toString("utf8")) : null;
    if (port === null) throw new Error("Invalid Android runtime port");
    return port;
  } finally { fs.closeSync(descriptor); }
}

async function selectRuntimePort(privateRoot, previousPort) {
  const file = path.join(privateRoot, "runtime-listen-port");
  try { return readPort(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // Preserve the last preview's WebView origin during the first upgrade.
  let port = parsePort(previousPort);
  if (port === null) {
    const probe = net.createServer();
    await new Promise((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
    port = probe.address().port;
    await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  }
  let descriptor;
  try {
    descriptor = fs.openSync(file, "wx", 0o600);
    fs.writeFileSync(descriptor, String(port));
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (error.code === "EEXIST") return readPort(file);
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  return port;
}

module.exports = {selectRuntimePort};
