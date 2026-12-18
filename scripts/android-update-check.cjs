"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const {UpdateInstaller} = require("../dist/update-installer");
const {handleUpdateRoutes} = require("../dist/routes/update-routes");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "terma-android-update-"));
  const previous = process.env.TERMA_DISTRIBUTION;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {value:"android", configurable:true});
  process.env.TERMA_DISTRIBUTION = "android";
  const body = Buffer.from("Synthetic APK bytes: verifier and authenticated route");
  const asset = {name:"Terma-1.9.0-android.apk", url:"https://github.com/zmide/Terma/releases/download/v1.9.0/Terma-1.9.0-android.apk",
    size:body.length, digest:"sha256:"+crypto.createHash("sha256").update(body).digest("hex")};
  const release = {current_version:"1.8.5",latest_version:"1.9.0",update_available:true,assets:[asset]};
  const installer = new UpdateInstaller(root, {platform:"android", arch:"arm64"});
  fs.mkdirSync(installer.directory);
  const file = path.join(installer.directory, asset.name);
  fs.writeFileSync(file, body);
  const state = {schema_version:1,state:"downloaded",version:"1.9.0",asset_name:asset.name,
    file,size:body.length,digest:asset.digest,platform:"android",arch:"arm64",package_type:"apk"};
  const writeState = value => fs.writeFileSync(path.join(installer.directory, "state.json"), JSON.stringify(value));
  writeState(state);
  const server = http.createServer(async (request, response) => {
    // Mirrors the server's authentication gate before dispatching update routes.
    const sendJson = (response, value, status = 200) => {response.writeHead(status, {"Content-Type":"application/json"}); response.end(JSON.stringify(value));};
    if (request.headers.cookie !== "authenticated-fixture") return sendJson(response, {error:"Unauthenticated"}, 401);
    const handled = await handleUpdateRoutes(request, response, new URL(request.url, "http://local.invalid").pathname, {
      checker:{status:()=>release}, installer, sendJson, isLocalRequest:()=>true,
      canOpenPackage:()=>false, canOpenDirectory:()=>false,
      openPackage:()=>{throw Error("Android must not execute a host opener");},
      openDirectory:()=>{throw Error("Android must not open arbitrary directories");}
    });
    if (!handled) sendJson(response, {error:"Not found"}, 404);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (route, headers = {}) => fetch(origin+route, {headers:{Origin:origin,Cookie:"authenticated-fixture",...headers},signal:AbortSignal.timeout(5000)});
  try {
    assert.equal((await request("/api/updates/android-package", {Cookie:""})).status, 401);
    for (const source of ["https://untrusted.invalid",origin.replace("127.0.0.1","localhost"),origin+"/"]) {
      assert.equal((await request("/api/updates/android-package", {Origin:source})).status, 403);
    }
    const accepted = await request("/api/updates/android-package");
    assert.equal(accepted.status, 200);
    assert.deepEqual(Buffer.from(await accepted.arrayBuffer()), body);
    for (const route of ["/api/updates/open","/api/updates/open-directory"])
      assert.equal((await request(route)).status, 409);
    writeState({...state,package_type:"installer"});
    assert.equal((await request("/api/updates/android-package")).status, 422);
    writeState({...state,file:path.join(root,"outside.apk")});
    fs.writeFileSync(path.join(root,"outside.apk"),body);
    assert.equal((await request("/api/updates/android-package")).status, 422);
    writeState(state);
    fs.writeFileSync(file, "modified");
    assert.equal((await request("/api/updates/android-package")).status, 422);
    console.log("PASS Android update route: auth, exact origin/host, APK streaming, no host opener, package type, path and digest rejection");
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (previous === undefined) delete process.env.TERMA_DISTRIBUTION; else process.env.TERMA_DISTRIBUTION = previous;
    Object.defineProperty(process, "platform", platform);
    // Retain artifacts under the caller-owned task directory for reviewed cleanup.
  }
}
main().catch(error => {console.error(error); process.exitCode=1;});
