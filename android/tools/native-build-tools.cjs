"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {spawnSync} = require("node:child_process");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {stdio:"inherit", windowsHide:true, ...options});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${path.basename(command)} exited ${result.status}`);
  return result;
}
function capture(command, args, options = {}) {
  return run(command, args, {stdio:"pipe", encoding:"utf8", maxBuffer:8 * 1024 * 1024, ...options}).stdout;
}
function hash(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

module.exports = {run, capture, hash};
