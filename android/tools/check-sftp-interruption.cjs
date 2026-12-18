"use strict";

// Real process deaths, sharing the authenticated runtime, SAF tree and SSH peer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {openDevTools, openRuntimeApi, createRuntimeFixture, device, delay} = require("./check-runtime.cjs");
const {tap, waitNode} = require("./check-native.cjs");
const adb = process.env.ADB || "F:/Android/sdk/platform-tools/adb.exe";
const serial = process.env.ANDROID_SERIAL;
const find = expression => waitNode(node => node.package === "com.zmide.terma" && expression.test(node.label), 30);
const body = Buffer.from("Directory interruption 中文\n");
const original = Buffer.from("Original update 中文\n");

async function checkSftpInterruption(fixture, interrupt, kind = "directory") {
  assert.match(fixture, /^Terma-folder-check-[a-f0-9]{8}$/);
  assert.match(serial || "", /^emulator-\d+$/);
  assert.ok(["directory", "update", "restore"].includes(kind));
  assert.ok(process.env.TERMA_ANDROID_CHECK_DIR, "Choose a task-specific verification directory");
  const directory = path.join(process.env.TERMA_ANDROID_CHECK_DIR, kind + "-interruption");
  const updating = kind === "update";
  const restoring = kind === "restore";
  const originalFont = device("shell", "settings", "get", "system", "font_scale");
  fs.mkdirSync(directory, {recursive:true});
  let direction, checkpoint, renamed, installed, replacement, cdp, runtime, connectionId, trustId, failure;
  let restorationStarted = false;
  const peer = await createRuntimeFixture({
    execute(command, channel) {
      if (!/^terma_directory='[./]';/.test(command) || !command.includes("__TERMA_DIRECTORY_V1__")) return false;
      channel.write("__TERMA_DIRECTORY_V1__\n/\n"); channel.exit(0); channel.end(); return true;
    },
    sftpHooks:{
      stat({file}) {
        if (!restoring || !restorationStarted || direction !== "device" || file !== "/tree/zero.txt") return false;
        const destination = `/sdcard/Download/${fixture}/restore-interruption/tree/body.txt`;
        try {
          return execFileSync(adb, ["-s", serial, "exec-out", "cat", destination],
            {windowsHide:true, stdio:["ignore", "pipe", "ignore"]}).equals(body);
        } catch (error) { if (error.status === 1) return false; throw error; }
      },
      renamed({from, to}) {
      assert.equal(direction, "remote");
      if (restoring) {
        assert.match(from, /^\/tree\/\.terma-upload-[a-f0-9-]{36}\.part$/);
        assert.equal(to, "/tree/body.txt");
        installed = true;
        return true;
      }
      if (/^\/\.terma-upload-[a-f0-9-]{36}\.part$/.test(from)) {
        assert.ok(updating);
        assert.match(to, /^\/\.terma-update-[a-f0-9-]{36}\.tmp$/);
        return false; // Publish the fully uploaded staging file before preserving the original.
      }
      if (from === (updating ? "/body.txt" : "/tree")) {
        assert.match(to, /^\/Terma-original-[a-f0-9-]{36}$/);
        renamed = to;
        return checkpoint === "backup";
      }
      assert.ok(updating);
      assert.match(from, /^\/\.terma-update-[a-f0-9-]{36}\.tmp$/);
      assert.equal(to, "/body.txt");
      installed = true;
      return true; // The replacement exists, but Android never receives its acknowledgment.
    }}
  });
  const open = async () => {
    cdp?.close(); runtime?.close();
    device("shell", "am", "start", "-f", "0x14000000", "-n", "com.zmide.terma/.MainActivity");
    tap(await find(/^(App settings|应用设置)$/));
    tap(await find(/^(Workspace|工作区)$/));
    cdp = await openDevTools(); runtime = await openRuntimeApi(cdp);
  };
  const api = (...args) => runtime.api(...args);
  const capture = name => fs.writeFileSync(path.join(directory, name + ".png"),
    execFileSync(adb, ["-s", serial, "exec-out", "screencap", "-p"], {windowsHide:true, maxBuffer:12*1024*1024}));
  try {
    await open();
    const created = await api("/api/connections", "POST", {name:"SFTP interruption " + fixture,
      ssh_host:"10.0.2.2", ssh_port:peer.sshPort, ssh_user:"tester", auth_type:"password",
      ssh_password:"android-fixture-password", x11_mode:"off"});
    assert.equal(created.status, 201); connectionId = created.data.id;
    const preflight = await api("/api/ssh/preflight", "POST", {connection_id:connectionId}, [409]);
    assert.equal(preflight.status, 409); assert.equal(preflight.data.challenge.fingerprint, peer.fingerprint);
    assert.equal((await api("/api/ssh/host-trust", "POST",
      {token:preflight.data.challenge.token, mode:"persist"})).status, 200);
    trustId = (await api("/api/ssh/trusted-hosts?page_size=100")).data.hosts
      .find(item => item.host === "10.0.2.2" && item.port === peer.sshPort)?.id;
    assert.ok(trustId);
    capture("authorized");
    cdp.close(); runtime.close();
    const cases = ["device", "remote"].flatMap(side =>
      (restoring ? ["copied"] : updating ? ["backup", "installed"] : ["backup"]).map(point => ({side, point})));
    for (const scenario of cases) {
      direction = scenario.side; checkpoint = scenario.point;
      device("shell", "wm", "size", updating && checkpoint === "installed" ? "2100x1600" : "840x1600");
      device("shell", "settings", "put", "system", "font_scale", updating && checkpoint === "installed" ? "2.0" : "1.0");
      device("shell", "cmd", "uimode", "night", direction === "remote" ? "yes" : "no");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0",
        "--locales", direction === "remote" ? "zh-CN" : "en-US");
      renamed = null; installed = false; restorationStarted = false;
      replacement = checkpoint === "installed" ? Buffer.alloc(0) : Buffer.from("Replacement update 中文\n");
      peer.files.clear(); peer.directories.clear();
      peer.directories.add("/");
      if (updating) {
        peer.files.set("/body.txt", original); peer.files.set("/queued.txt", original);
      } else {
        ["/tree", "/tree/empty"].forEach(p => peer.directories.add(p));
        peer.files.set("/tree/body.txt", body); peer.files.set("/tree/zero.txt", Buffer.alloc(0));
      }
      for (let i = 0; i < 9; i++) peer.files.set(`/kept-${i}.txt`, Buffer.alloc(0));
      for (let i = 0; i < 8; i++) peer.directories.add(`/kept-directory-${i}`);
      await interrupt(fixture, {
        test:"com.zmide.terma.NativeSftpInterruptionTest#renameInterruptionKeepsBackupAndRequiresOriginalScopeReview",
        arguments:["-e", "interruptionDirection", direction, "-e", "interruptionKind", kind,
          "-e", "renameCheckpoint", checkpoint, "-e", "fixtureConnectionId", String(connectionId)],
        prepareTimeout:180000,
        afterBaseline() {
          if (direction === (restoring ? "remote" : "device")) {
            if (updating) {
              peer.files.set("/body.txt", replacement); peer.files.set("/queued.txt", replacement);
            } else {
              peer.files.delete("/tree/body.txt"); peer.files.delete("/tree/zero.txt");
              peer.directories.delete("/tree/empty"); peer.directories.delete("/tree");
            }
          }
          restorationStarted = restoring;
          execFileSync(adb, ["-s", serial, "shell", "run-as", "com.zmide.terma", "tee",
            `no_backup/${fixture}-kill.release`], {input:"go", windowsHide:true});
        },
        ready:current => current.phase === "ready" && current.upload === (direction === "remote") &&
          current.kind === kind && current.checkpoint === checkpoint &&
          (direction === "device" || (restoring ? installed : renamed !== null && (checkpoint === "backup" || installed))),
        beforeKill(current) {
          if (restoring) {
            assert.equal(current.backup, "");
            const local = current.directory.replace(/^primary:/, "/sdcard/");
            assert.equal(local, `/sdcard/Download/${fixture}/restore-interruption`);
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
              `${local}/tree/body.txt`], {windowsHide:true}), body);
            assert.deepEqual(peer.files.get("/tree/body.txt"), body);
            if (direction === "device") device("shell", "test", "!", "-e", `${local}/tree/zero.txt`);
            else assert.ok(!peer.directories.has("/tree/empty"));
            return;
          }
          assert.match(current.backup, /^Terma-original-[a-f0-9-]{36}$/);
          if (direction === "remote") {
            assert.equal(renamed, "/" + current.backup);
            if (updating) {
              assert.deepEqual(peer.files.get(renamed), original);
              assert.deepEqual(peer.files.get("/queued.txt"), original);
              if (checkpoint === "installed") assert.deepEqual(peer.files.get("/body.txt"), replacement);
              else assert.ok(!peer.files.has("/body.txt"));
            } else {
              assert.deepEqual(peer.files.get(renamed + "/body.txt"), body);
              assert.ok(peer.directories.has(renamed + "/empty"));
              assert.ok(!peer.directories.has("/tree"));
            }
          } else {
            const parent = current.directory.replace(/^primary:/, "/sdcard/");
            assert.equal(parent, `/sdcard/Download/${fixture}/${kind}-interruption`);
            assert.deepEqual(execFileSync(adb, ["-s", serial, "exec-out", "cat",
              `${parent}/${current.backup}${updating ? "" : "/body.txt"}`], {windowsHide:true}), updating ? original : body);
            if (!updating) {
              device("shell", "test", "-d", `${parent}/${current.backup}/empty`);
              device("shell", "test", "!", "-e", `${parent}/tree`);
            } else if (checkpoint === "installed") {
              assert.equal(execFileSync(adb, ["-s", serial, "exec-out", "cat", `${parent}/body.txt`],
                {windowsHide:true}).length, 0);
            } else device("shell", "test", "!", "-e", `${parent}/body.txt`);
          }
        },
        beforeVerify() {
          restorationStarted = false;
          peer.files.set("/later.txt", Buffer.from("must not be copied\n"));
        },
        afterVerify() {
          for (const stage of ["blocked", "review"]) {
            const name = `${fixture}-${kind}-${direction}-${checkpoint}-${stage}.png`;
            const image = execFileSync(adb, ["-s", serial, "exec-out", "run-as", "com.zmide.terma",
              "cat", "cache/" + name], {windowsHide:true, maxBuffer:12*1024*1024});
            assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
            fs.writeFileSync(path.join(directory, `${direction}-${checkpoint}-${stage}.png`), image);
            device("shell", "run-as", "com.zmide.terma", "rm", "-f", "cache/" + name);
          }
        },
        success:`PASS ${kind} ${direction} ${checkpoint} process interruption: preserved bytes, paused task, blocked manual/scheduled writes, native review/cancel/confirm`
      });
      if (!updating && !restoring) assert.ok(!peer.files.has("/tree/body.txt") && !peer.directories.has("/tree"));
      if (restoring) assert.deepEqual(peer.files.get("/tree/body.txt"), body);
      else if (direction === "remote") assert.deepEqual(peer.files.get(renamed + (updating ? "" : "/body.txt")),
        updating ? original : body);
      for (const suffix of ["-kill.ready", "-kill.release"])
        device("shell", "run-as", "com.zmide.terma", "rm", "-f", `no_backup/${fixture}${suffix}`);
      await delay(100);
    }
    await open();
    capture("restarted");
  } catch (error) { failure = error; throw error; }
  finally {
    try {
      await open();
      if (connectionId) {
        assert.equal((await api(`/api/connections/${connectionId}/sftp/session`, "DELETE")).status, 200);
        const jobs = (await api("/api/sftp/jobs")).data.filter(job => job.connection_id === connectionId);
        for (const job of jobs) {
          await api(`/api/sftp/jobs/${job.id}/cancel`, "POST");
          assert.equal((await api(`/api/sftp/jobs/${job.id}`, "DELETE")).status, 200);
        }
        const paths = (await api("/api/logs")).data.connections.filter(item => item.id === connectionId)
          .flatMap(item => item.logs.map(log => log.path));
        if (paths.length) assert.deepEqual((await api("/api/logs/delete", "POST", {paths})).data.errors, []);
        assert.equal((await api(`/api/connections/${connectionId}`, "DELETE")).status, 200);
      }
      if (trustId) assert.equal((await api("/api/ssh/trusted-hosts", "DELETE", {id:trustId})).status, 200);
    } catch (error) {
      if (failure) throw new AggregateError([failure, error], "SFTP process verification and cleanup failed");
      throw error;
    } finally {
      cdp?.close(); runtime?.close(); peer.close();
      device("shell", "wm", "size", "reset");
      if (originalFont === "null") device("shell", "settings", "delete", "system", "font_scale");
      else device("shell", "settings", "put", "system", "font_scale", originalFont);
      device("shell", "cmd", "uimode", "night", "no");
      device("shell", "cmd", "locale", "set-app-locales", "com.zmide.terma", "--user", "0", "--locales", "");
      const port = "tcp:" + (process.env.TERMA_ANDROID_DEBUG_PORT || 18125);
      if (device("forward", "--list").includes(port)) device("forward", "--remove", port);
    }
  }
}

module.exports = {checkSftpInterruption};
