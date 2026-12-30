const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ensurePrivateDirectory,
  ensurePrivateFile,
  storagePermissionFailureKind,
  windowsUserSidFromOutput,
  windowsAclSidsFromSddl
} = require("../dist/storage-permissions");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "terma-storage-permissions-"));
const directory = path.join(root, "data");
const file = path.join(directory, "security.json");
const storagePermissionSource = fs.readFileSync(path.join(__dirname, "..", "src", "storage-permissions.ts"), "utf8");

assert.match(storagePermissionSource, /SetAccessRuleProtection\(\$true,\$false\)/, "Windows storage hardening must protect the DACL and drop inherited rules atomically");
assert.match(storagePermissionSource, /Set-Acl -LiteralPath \$target -AclObject \$acl/, "Windows storage hardening must commit ACLs through native .NET Set-Acl");
assert.match(storagePermissionSource, /verifyHardenedWindowsSddl\(/, "Windows storage hardening must verify the committed SDDL principals");
assert.equal(
  windowsUserSidFromOutput(Buffer.concat([
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x5c]),
    Buffer.from('huangjin,"S-1-5-21-111-222-333-1001"', "ascii")
  ])),
  "S-1-5-21-111-222-333-1001",
  "Windows account detection must extract the SID without decoding localized account names"
);
assert.doesNotMatch(storagePermissionSource, /spawnSync\("whoami"[^\n]+encoding:\s*"utf8"/);
assert.match(storagePermissionSource, /WindowsIdentity\]\:\:GetCurrent\(\)\.User\.Value/);
assert.doesNotMatch(storagePermissionSource, /icacls\.exe/, "Windows storage hardening must not depend on icacls.exe");
assert.deepEqual(
  windowsAclSidsFromSddl("D:(A;;FA;;;S-1-5-21-111-222-333-1001)(A;;FA;;;SY)(A;;FA;;;BA)(A;;R;;;WD)"),
  ["S-1-5-21-111-222-333-1001", "S-1-5-18", "S-1-5-32-544", "S-1-1-0"],
  "Windows ACL verification must read Unicode SDDL principals instead of localized icacls names"
);

function powershell(command) {
  const failures = [];
  for (const executable of ["pwsh", "powershell"]) {
    const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding:"utf8",
      windowsHide:true
    });
    const output = String(result.stdout || "").trim();
    if (result.status === 0) return output;
    failures.push(String(result.error?.message || result.stderr || `${executable} failed`).trim());
  }
  throw new Error(failures.filter(Boolean).join("\n") || "PowerShell ACL check failed");
}

function grantWindowsRead(target, sid, directory = false) {
  const escaped = String(target).replaceAll("'", "''");
  const inheritance = directory ? "ContainerInherit,ObjectInherit" : "None";
  powershell(`$acl=Get-Acl -LiteralPath '${escaped}'; $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule([System.Security.Principal.SecurityIdentifier]'${sid}','Read','${inheritance}','None','Allow'))); Set-Acl -LiteralPath '${escaped}' -AclObject $acl`);
}

function windowsAclSids(target) {
  const escaped = String(target).replaceAll("'", "''");
  const output = powershell(`$items=@((Get-Acl -LiteralPath '${escaped}').Access | ForEach-Object { try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $_.IdentityReference.Value } }); $items | ConvertTo-Json -Compress`);
  if (!output) return [];
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [parsed];
}

try {
  assert.equal(storagePermissionFailureKind("The file system does not support ACLs.", "win32"), "unsupported-acl");
  assert.equal(storagePermissionFailureKind("Access is denied.", "win32"), "access-denied");
  assert.equal(storagePermissionFailureKind("无法识别当前 Windows 用户", "win32"), "unknown-account");
  fs.mkdirSync(directory, {recursive:true});
  fs.writeFileSync(file, "{}\n", "utf8");
  if (process.platform === "win32") {
    grantWindowsRead(directory, "S-1-1-0", true);
    grantWindowsRead(file, "S-1-1-0", false);
  }
  ensurePrivateDirectory(directory);
  ensurePrivateFile(file);
  if (process.platform === "win32") {
    const broad = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545"]);
    const directorySids = windowsAclSids(directory);
    const fileSids = windowsAclSids(file);
    assert.equal(directorySids.some(sid => broad.has(String(sid).toUpperCase())), false);
    assert.equal(fileSids.some(sid => broad.has(String(sid).toUpperCase())), false);
    assert.ok(directorySids.includes("S-1-5-18") && directorySids.includes("S-1-5-32-544"));
    assert.ok(fileSids.includes("S-1-5-18") && fileSids.includes("S-1-5-32-544"));
    // 权限在同进程内被外部放宽后，force: true 必须绕过缓存重新收紧 ACL。
    grantWindowsRead(file, "S-1-5-32-545", false);
    assert.ok(windowsAclSids(file).includes("S-1-5-32-545"));
    ensurePrivateFile(file, { required: true, force: true });
    assert.equal(windowsAclSids(file).some(sid => broad.has(String(sid).toUpperCase())), false);
  } else {
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  console.log("存储权限检查通过：数据目录和敏感文件仅保留当前用户、SYSTEM/管理员或 Unix 私有权限");
} finally {
  fs.rmSync(root, {recursive:true, force:true});
}
