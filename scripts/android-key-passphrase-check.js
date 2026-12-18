"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {utils} = require("ssh2");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "terma-android-keys-"));
process.env.TERMA_DATA_DIR = path.join(root, "data");
process.env.TERMA_SSH_DIR = path.join(root, "ssh");
process.env.TERMA_DISTRIBUTION = "android";
const keys = require("../dist/ssh-key-wizard");
const {updateAndroidKeyPassphrase: update} = require("../dist/services/android-key-passphrase-service");
const digest = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const sameIdentity = (file, passphrase, publicKey) => {
  const parsed = utils.parseKey(fs.readFileSync(file), passphrase || undefined);
  assert.ok(!(parsed instanceof Error), "Converted key must be accepted by the SSH transport");
  assert.ok(parsed.getPublicSSH().equals(publicKey), "Passphrase changes must preserve the key identity");
};

async function main() {
  for (const type of ["ed25519", "rsa", "ecdsa"]) {
    const generated = keys.generateSshKey({name:`key_${type}`, key_type:type, key_bits:type==="rsa"?2048:256});
    const file = generated.private_path;
    const publicKey = utils.parseKey(fs.readFileSync(file)).getPublicSSH();
    const publicBefore = digest(generated.public_path);
    await update(file, "", "Synthetic-first-中文");
    sameIdentity(file, "Synthetic-first-中文", publicKey);
    assert.ok(utils.parseKey(fs.readFileSync(file)) instanceof Error);
    const encryptedBefore = digest(file);
    await assert.rejects(update(file, "wrong", "Synthetic-second"),
      error => error.publicCode === "ssh_key_passphrase_incorrect");
    assert.equal(digest(file), encryptedBefore, "Wrong passphrase changed private data");
    await assert.rejects(update(file, "x\n", ""), error => error.publicCode === "ssh_key_passphrase_invalid");
    await update(file, "Synthetic-first-中文", "Synthetic-second");
    sameIdentity(file, "Synthetic-second", publicKey);
    await update(file, "Synthetic-second", "");
    sameIdentity(file, "", publicKey);
    assert.equal(digest(generated.public_path), publicBefore, "Passphrase change rewrote the companion file");
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    keys.deleteManagedKey(file, "project");
  }

  const generated = keys.generateSshKey({name:"boundary"});
  const pem = crypto.generateKeyPairSync("rsa", {modulusLength:2048});
  const encryptedPem = Buffer.from(pem.privateKey.export({
    type:"pkcs1",format:"pem",cipher:"aes-256-cbc",passphrase:"Synthetic-PEM"
  }));
  const imported = keys.importManagedKey("encrypted_pem", encryptedPem).item;
  await keys.updateManagedKey(imported.path, "project", false, {
    current_passphrase:"Synthetic-PEM",new_passphrase:"Synthetic-OpenSSH",comment:"Converted PEM"
  });
  assert.equal(keys.managedKeyProperties(imported.path,"project").has_passphrase,true);
  const parsedPem = utils.parseKey(encryptedPem,"Synthetic-PEM");
  sameIdentity(imported.path,"Synthetic-OpenSSH",parsedPem.getPublicSSH());
  const mismatch = keys.importManagedKey("mismatch_pem",encryptedPem).item;
  fs.copyFileSync(generated.public_path, `${mismatch.path}.pub`);
  const mismatchBefore = digest(mismatch.path);
  await assert.rejects(keys.updateManagedKey(mismatch.path,"project",false,{
    current_passphrase:"Synthetic-PEM",new_passphrase:"changed"
  }),error=>error.publicCode==="ssh_key_public_mismatch");
  assert.equal(digest(mismatch.path),mismatchBefore);
  encryptedPem.fill(0);
  const outside = path.join(root, "outside");
  fs.copyFileSync(generated.private_path, outside);
  const outsideBefore = digest(outside);
  await assert.rejects(update(outside, "", "next"), error => error.publicCode === "ssh_key_path_invalid");
  assert.equal(digest(outside), outsideBefore);
  for (const link of ["symlinkSync", "linkSync"]) {
    const target = path.join(process.env.TERMA_SSH_DIR, link);
    try { fs[link](outside, target); }
    catch (error) { if (["EPERM","EACCES","ENOSYS","ENOTSUP"].includes(error.code)) continue; throw error; }
    await assert.rejects(update(target, "", "next"), error => error.publicCode === "ssh_key_path_invalid");
    assert.equal(digest(outside), outsideBefore);
    fs.unlinkSync(target);
  }

  let beats = 0;
  const heartbeat = setInterval(() => beats++, 10);
  try {
    const active = update(generated.private_path, "", "Synthetic-lock");
    await assert.rejects(update(generated.private_path, "", "parallel"),
      error => error.publicCode === "ssh_key_update_busy");
    await active;
    assert.ok(beats > 3, "Key conversion blocked the server event loop");
  } finally { clearInterval(heartbeat); }

  const replacement = keys.generateSshKey({name:"replacement"});
  const replacementBytes = fs.readFileSync(replacement.private_path);
  const pending = update(generated.private_path, "Synthetic-lock", "Synthetic-race");
  fs.writeFileSync(generated.private_path, replacementBytes);
  await assert.rejects(pending, error => error.publicCode === "ssh_key_update_failed");
  assert.ok(fs.readFileSync(generated.private_path).equals(replacementBytes), "A concurrent edit was replaced");
  assert.ok(fs.readdirSync(process.env.TERMA_SSH_DIR).every(name => !name.startsWith(".terma-key-")));
  console.log("Android key passphrases passed: three algorithms, add/rotate/remove, wrong-password preservation, identity, bounds, concurrent edits and responsive server");
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  require("../dist/db").closeDatabase();
  fs.rmSync(root, {recursive:true, force:true});
});
