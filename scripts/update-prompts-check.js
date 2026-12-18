"use strict";
const assert = require("node:assert/strict");
const {loadFrontendService} = require("./frontend-service-test-helper");
const {createUpdatePrompts} = loadFrontendService("frontend/src/features/settings/update-prompts.ts");
const {selectUpdateAsset} = require("../dist/update-installer");
const {hasAvailableUpdate} = loadFrontendService("frontend/src/features/settings/update-status-model.ts");

async function main() {
  let current = {latest_version:"1.9.0", update_available:true,
    download_status:{platform:"android",package_type:"apk",selected_asset_name:"Terma.apk"}};
  let action = "later", choices = 0, downloads = 0, installs = 0, ignores = 0, managed = 0;
  const port = {
    current: () => current,
    async choose() { choices++; return action; },
    async download() { downloads++; },
    async install() { installs++; },
    async ignore() { ignores++; current = {...current, update_ignored:true}; },
    managed() { managed++; },
    failed(error) { throw error; }
  };
  const compatible = current;
  current = {...current, download_status:undefined};
  assert.equal(hasAvailableUpdate(current), false, "Wait for platform asset selection before notifying");
  await createUpdatePrompts(port).show(true);
  current = {...current, download_status:{platform:"android",arch:"arm64",state:"idle"}};
  const noApk = createUpdatePrompts(port);
  await noApk.show(); await noApk.show(true);
  assert.equal(choices, 0, "A desktop-only release must not offer an Android update");
  current = {...compatible,assets:[]};
  await noApk.show(true);
  assert.equal(choices, 0, "A cached APK removed from the current release must not enable an update");
  current = compatible;
  await noApk.show();
  assert.equal(choices, 1, "Adding a compatible APK to the same release must enable its reminder");
  choices = 0;
  let prompts = createUpdatePrompts(port);
  await prompts.show(); await prompts.show();
  assert.equal(choices, 1, "Later must not nag again in the same app session");
  prompts = createUpdatePrompts(port);
  await prompts.show();
  assert.equal(choices, 2, "A new app session must remind again");
  action = "skip";
  await prompts.show(true); await createUpdatePrompts(port).show();
  assert.equal(ignores, 1);
  assert.equal(choices, 3, "Skipping persists across app sessions");
  current = {...current, latest_version:"1.9.1", update_ignored:false};
  action = "update";
  await prompts.show();
  assert.equal(downloads, 1, "A newer version resets the reminder");
  assert.equal(installs, 0, "Downloading never installs silently");
  current = {...current, download_status:{platform:"android",package_type:"apk",state:"downloaded", version:"1.9.1",
    asset_name:"Terma.apk", selected_asset_name:"Terma.apk"}};
  await prompts.show();
  assert.equal(installs, 1, "Download completion asks again before installing");
  await prompts.show();
  assert.equal(installs, 1);
  await prompts.show(true);
  assert.equal(installs, 2, "About can reopen the ready prompt");
  current = {...current, latest_version:"1.9.2", download_status:{managed_by:"fnos"}};
  await prompts.show();
  assert.equal(managed, 1, "fnOS must continue through the app center");
  const assets = [
    {name:"Terma-1.9.2-android.apk"}, {name:"Terma-1.9.2-android-arm64.apk"},
    {name:"Terma-1.9.2-windows-x64-installer.exe"}
  ];
  assert.equal(selectUpdateAsset(assets, "android", "arm64").name, assets[1].name);
  assert.equal(selectUpdateAsset(assets, "android", "x64").name, assets[0].name);
  assert.throws(() => selectUpdateAsset([assets[2]], "android", "arm64"), /安装产物/);
  assert.throws(() => selectUpdateAsset([assets[1]], "android", "x64"), /安装产物/,
    "An APK for another architecture must not enable an update");
  console.log("PASS update reminders: later, next open, skip, new release, verified completion, manual About and fnOS; Android asset selection");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
