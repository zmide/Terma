import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { publicError } from "../public-error";

const { allowedIdentityPath } = require("../identity-path");
const { utils } = require("ssh2");
const MAX_KEY_BYTES = 1024 * 1024;
let updating = false;

type KeySnapshot = { data: Buffer; stat: fs.Stats };
type ConvertedKey = { data: Buffer; publicKey: string };
type ConversionResult = { ok: true; data: Uint8Array; publicKey: string } |
  { ok: false; error: "incorrect" | "mismatch" | "failed" };

function readSnapshot(target: string): KeySnapshot {
  if (allowedIdentityPath(target) !== target) {
    throw publicError("SSH_KEY_PATH_INVALID", "所选文件不是可管理的普通私钥文件");
  }
  const descriptor = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    const current = fs.lstatSync(target);
    if (!stat.isFile() || current.isSymbolicLink() || stat.nlink !== 1 ||
        current.nlink !== 1 || stat.size > MAX_KEY_BYTES ||
        stat.ino !== current.ino || stat.dev !== current.dev) {
      throw publicError("SSH_KEY_PATH_INVALID", "所选文件不是可管理的普通私钥文件");
    }
    return { data: fs.readFileSync(descriptor), stat };
  } finally { fs.closeSync(descriptor); }
}

// Expensive decryption stays off the server event loop. Secrets never enter a
// process argument, environment variable, log, or temporary plaintext file.
function convert(data: Buffer, currentPassphrase: string, nextPassphrase: string,
  expectedPublicKey?: Buffer): Promise<ConvertedKey> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {
      workerData: { kind: "terma-key-passphrase", data, currentPassphrase, nextPassphrase, expectedPublicKey },
      resourceLimits: { maxOldGenerationSizeMb: 64, stackSizeMb: 4 }
    });
    let settled = false;
    const finish = (error?: Error, result?: ConvertedKey) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(result!);
    };
    const failed = () => publicError("SSH_KEY_UPDATE_FAILED", "修改私钥口令失败，原文件保持不变");
    const timer = setTimeout(() => finish(failed()), 20000);
    worker.once("message", (result: ConversionResult) => {
      if (result?.ok === true) {
        const encoded = Buffer.from(result.data);
        if (!encoded.length || encoded.length > MAX_KEY_BYTES || typeof result.publicKey !== "string") return finish(failed());
        return finish(undefined, { data: encoded, publicKey: result.publicKey });
      }
      const failure = result && "error" in result ? result.error : "failed";
      if (failure === "incorrect") return finish(publicError("SSH_KEY_PASSPHRASE_INCORRECT", "原私钥口令不正确"));
      if (failure === "mismatch") return finish(publicError("SSH_KEY_PUBLIC_MISMATCH", "公钥与私钥不匹配，请重新导入正确的密钥"));
      finish(failed());
    });
    worker.once("error", () => finish(failed()));
    worker.once("exit", () => { if (!settled) finish(failed()); });
  });
}

export async function updateAndroidKeyPassphrase(
  target: string, currentPassphrase: string, nextPassphrase: string, expectedPublicKey?: Buffer
): Promise<string> {
  if (currentPassphrase.length > 256 || nextPassphrase.length > 256 ||
      /[\0\r\n]/.test(currentPassphrase + nextPassphrase)) {
    throw publicError("SSH_KEY_PASSPHRASE_INVALID", "私钥口令不能超过 256 个字符，且不能包含换行或空字符");
  }
  if (updating) throw publicError("SSH_KEY_UPDATE_BUSY", "正在修改私钥口令，请稍后重试", {}, 409);
  updating = true;
  let temporary = "";
  let original: KeySnapshot | undefined;
  let encoded: Buffer | undefined;
  try {
    original = readSnapshot(target);
    const converted = await convert(original.data, currentPassphrase, nextPassphrase, expectedPublicKey);
    encoded = converted.data;
    temporary = path.join(path.dirname(target), `.terma-key-${crypto.randomBytes(16).toString("hex")}`);
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(descriptor, encoded);
      fs.fchmodSync(descriptor, 0o600);
      fs.fsyncSync(descriptor);
    } finally { fs.closeSync(descriptor); }
    const current = readSnapshot(target);
    try {
      if (current.stat.ino !== original.stat.ino || current.stat.dev !== original.stat.dev ||
          current.stat.mtimeMs !== original.stat.mtimeMs || !current.data.equals(original.data)) {
        throw publicError("SSH_KEY_UPDATE_FAILED", "私钥在修改期间发生变化，请刷新后重试");
      }
    } finally { current.data.fill(0); }
    fs.renameSync(temporary, target);
    temporary = "";
    return converted.publicKey;
  } finally {
    original?.data.fill(0);
    encoded?.fill(0);
    try { if (temporary) fs.rmSync(temporary, { force: true }); }
    finally { updating = false; }
  }
}

function convertInWorker(): void {
  const { data, currentPassphrase, nextPassphrase, expectedPublicKey } = workerData as {
    data: Uint8Array; currentPassphrase: string; nextPassphrase: string; expectedPublicKey?: Uint8Array;
  };
  const source = Buffer.from(data);
  let encoded: Buffer | undefined;
  try {
    const original = utils.parseKey(source, currentPassphrase || undefined);
    if (original instanceof Error) {
      parentPort!.postMessage({ ok: false, error: "incorrect" });
      return;
    }
    if (expectedPublicKey && !original.getPublicSSH().equals(Buffer.from(expectedPublicKey))) {
      parentPort!.postMessage({ ok: false, error: "mismatch" });
      return;
    }
    const sshpk = require("sshpk");
    const key = sshpk.parsePrivateKey(source, "auto", { passphrase: currentPassphrase || undefined });
    encoded = key.toBuffer("openssh", nextPassphrase ? { passphrase: nextPassphrase, cipher: "aes256-ctr" } : {});
    const verified = utils.parseKey(encoded, nextPassphrase || undefined);
    if (verified instanceof Error || !verified.getPublicSSH().equals(original.getPublicSSH())) {
      throw new Error("Key conversion failed validation");
    }
    parentPort!.postMessage({ ok: true, data: encoded,
      publicKey: `${original.type} ${original.getPublicSSH().toString("base64")}` });
  } catch {
    parentPort!.postMessage({ ok: false, error: "failed" });
  } finally {
    source.fill(0);
    data.fill(0);
    encoded?.fill(0);
  }
}

if (!isMainThread && workerData?.kind === "terma-key-passphrase") convertInWorker();
