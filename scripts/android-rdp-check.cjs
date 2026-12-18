"use strict";
const assert = require("node:assert/strict");
const policy = require("../dist/infrastructure/distribution-policy");
const service = require("../dist/services/android-rdp-service");
const {handleRemoteProfileRoutes} = require("../dist/routes/remote-profile-routes");
const {handleDesktopIntegrationRoutes} = require("../dist/routes/desktop-integration-routes");
const {isAndroidLocalRequest} = require("../dist/infrastructure/android-local-request");
const {loadFrontendService} = require("./frontend-service-test-helper");
const original = policy.isAndroidDistribution;

async function main() {
  policy.isAndroidDistribution = () => true;
  try {
    const pageRead = {method:"GET", headers:{host:"127.0.0.1:8099"}};
    assert.equal(isAndroidLocalRequest(pageRead), false, "Read-only discovery cannot authorize native actions");
    for (const [loopback, authenticated] of [[true,true],[false,true],[true,false]]) {
      let diagnostics;
      await handleDesktopIntegrationRoutes(pageRead, {}, "/api/remote-clients/diagnostics", {
        getDesktopIntegration:() => null, isDesktopRequest:() => false,
        desktopBrowserGrantStatus:() => ({}), localDirectDesktopIntegrationStatus:() => ({}),
        isDirectLoopbackRequest:() => loopback, hasAuthenticatedWebSession:() => authenticated,
        isDesktopCapabilityRequest:() => false, x11RuntimeDiagnostics:() => ({}),
        sendJson:(response, body) => { diagnostics = body; }
      });
      assert.equal(diagnostics.rdp.native_android === true, loopback && authenticated);
      assert.equal(diagnostics.desktop, false, "Discovery must never grant desktop capabilities");
    }
    const profile = {protocol:"rdp", host:"[::1]", port:3389, username:"fixture",
      password:"synthetic-password", options:{domain:"demo", width:1280, height:720}};
    let captured, bytes;
    const validDimensions = (width, height) => Number.isInteger(width) && Number.isInteger(height)
      && width >= 320 && width <= 3840 && height >= 200 && height <= 3840 && width * height <= 8294400;
    const native = {validDimensions, request(metadata, secret) {
      captured = JSON.parse(metadata); bytes = secret;
      assert.ok(!metadata.includes(profile.password));
      assert.equal(secret.length, 0, "No saved password without explicit consent");
      return 0;
    }};
    assert.equal(service.launchAndroidRdp(profile, native).queued, true);
    assert.equal(captured.host, "::1");
    assert.equal(captured.adminSession, false);
    assert.equal(captured.clipboard, true);
    assert.equal(captured.audio, "local");
    assert.equal(captured.fullscreen, false);
    assert.equal(captured.dynamicDisplay, false);
    for (const display_mode of ["dynamic", "fixed", "fullscreen"]) {
      service.launchAndroidRdp({...profile, options:{display_mode, fullscreen:display_mode === "fullscreen"}}, native);
      assert.equal(captured.dynamicDisplay, display_mode === "dynamic");
    }
    for (const fullscreen of [true, false]) {
      service.launchAndroidRdp({...profile, options:{fullscreen}}, native);
      assert.equal(captured.fullscreen, fullscreen);
    }
    for (const audio of ["local", "remote", "off"]) {
      service.launchAndroidRdp({...profile, options:{audio}}, native);
      assert.equal(captured.audio, audio);
    }
    service.launchAndroidRdp({...profile, options:{...profile.options, admin_session:true, clipboard:false}}, native);
    assert.equal(captured.adminSession, true);
    assert.equal(captured.clipboard, false);
    const consenting = {...profile, options:{...profile.options, allow_password_transfer:true}};
    service.launchAndroidRdp(consenting, {validDimensions, request(metadata, secret) {
      bytes = secret; assert.equal(secret.toString(), profile.password); return 0;
    }});
    assert.ok(bytes.every(byte => byte === 0), "Consumed Node secret must be wiped");
    assert.throws(() => service.launchAndroidRdp(consenting, {validDimensions, request(metadata, secret) {
      bytes = secret; throw Error(profile.password);
    }}), error => error.publicCode === "android_rdp_unavailable" && !error.message.includes(profile.password));
    assert.ok(bytes.every(byte => byte === 0), "Wipe on failure");
    for (const [outcome, code] of [[1,"android_rdp_busy"], [2,"android_rdp_foreground"], [3,"android_rdp_invalid"], [9,"android_rdp_unavailable"]])
      assert.throws(() => service.launchAndroidRdp(profile, {validDimensions, request:() => outcome}), error => error.publicCode === code);
    for (const [width, height] of [[2560,1440], [3840,2160], [2160,3840]]) {
      service.launchAndroidRdp({...profile, options:{width, height}}, native);
      assert.deepEqual([captured.width, captured.height], [width, height]);
    }
    assert.throws(() => service.launchAndroidRdp(profile, {...native, validDimensions:() => false}),
      error => error.publicCode === "android_rdp_invalid", "The native geometry gate owns the size policy");
    assert.throws(() => service.launchAndroidRdp(profile, {request:() => 0}),
      error => error.publicCode === "android_rdp_unavailable");
    for (const modified of [{protocol:"vnc"}, {host:"https://bad"}, {host:"x?y"}, {port:0},
      {username:"a\nb"}, {password:"a\0b", options:{allow_password_transfer:true}},
      {options:{width:8192}}, {options:{height:3841}}, {options:{width:3840,height:2161}},
      {options:{width:2147483647,height:2147483647}}, {options:{domain:"a\0b"}}, {options:{width:"1280"}},
      {options:{admin_session:"false"}}, {options:{clipboard:0}}, {options:{clipboard:{}}},
      {options:{audio:"auto"}}, {options:{audio:0}}, {options:{audio:{}}},
      {options:{fullscreen:"false"}}, {options:{fullscreen:1}}, {options:{fullscreen:{}}},
      {options:{display_mode:"auto"}}, {options:{display_mode:{}}}, {options:{display_mode:0}},
      {options:{display_mode:"dynamic", fullscreen:true}}])
      assert.throws(() => service.launchAndroidRdp({...profile, ...modified}, {
        validDimensions, request() {throw Error("must not enter native");}
      }), error => error.publicCode === "android_rdp_invalid");
    let reads = 0, usage = 0, desktop = 0;
    for (const origin of [undefined, "null", "https://127.0.0.1:8099", "http://localhost:8099",
      "http://127.0.0.1:8098", "http://127.0.0.1:8099/", "https://relay.invalid"]) {
      await assert.rejects(handleRemoteProfileRoutes({method:"POST", headers:{origin,host:"127.0.0.1:8099"}},
        {}, "/api/remote-profiles/1/launch", {getRemoteProfile:() => profile,
          readJson:() => {reads++;return {};},updateRemoteProfileUsage:() => usage++,
          isDesktopCapabilityRequest:() => {desktop++;return true;}}),
      error => error.statusCode === 403);
    }
    assert.equal(reads + usage + desktop, 0);
    await assert.rejects(handleRemoteProfileRoutes({method:"POST", headers:{origin:"http://127.0.0.1:8099",host:"127.0.0.1:8099"}},
      {}, "/api/remote-profiles/1/launch", {getRemoteProfile:() => profile, readJson:async () => ({host:"other"})}),
    error => error.publicCode === "android_rdp_invalid");

    const {createRemoteLaunchService} = loadFrontendService("frontend/src/features/remote/launch-service.ts");
    for (const android of [true, false]) {
      let authorized = 0, launches = 0;
      const port = {profile:() => profile, nativeAndroid:() => android,
        ensureAuthorized:async scopes => {authorized++;assert.deepEqual(Array.from(scopes), ["remote-client"]);return true;},
        api:async (url, options) => {launches++;assert.equal(options.body, "{}");return {protocol:"rdp", native_android:android};},
        tr:key => key, setBusy() {}, setStatus() {}, notify() {}};
      const launcher = createRemoteLaunchService(port, {diagnostics:async () => ({rdp:{available:true}})});
      assert.ok(await launcher.launch(1)); launcher.dispose();
      assert.equal(authorized, android ? 0 : 1); assert.equal(launches, 1);
    }
    policy.isAndroidDistribution = () => false;
    assert.throws(() => service.launchAndroidRdp(profile, native), error => error.statusCode === 503);
  } finally {policy.isAndroidDistribution = original;}
  console.log("PASS Android RDP: consent, secret wiping, input bounds, local-only route and desktop authorization isolation");
}
main().catch(error => {console.error(error);process.exitCode = 1;});
